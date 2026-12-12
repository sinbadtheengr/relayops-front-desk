import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import type { WebSocket } from "ws";
import type { BetaMessageParam, BetaTextBlockParam } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { streamTurn } from "./llm.js";
import { callContextNote } from "./prompt.js";
import { verifyRelayToken } from "./twiml.js";

/** Messages Conversation Relay sends us. https://www.twilio.com/docs/voice/conversationrelay/websocket-messages */
type RelayInbound =
  | {
      type: "setup";
      sessionId: string;
      callSid: string;
      from?: string;
      to?: string;
      direction?: string;
      customParameters?: Record<string, string>;
    }
  | { type: "prompt"; voicePrompt: string; lang?: string; last?: boolean }
  | { type: "interrupt"; utteranceUntilInterrupt?: string; durationUntilInterruptMs?: number }
  | { type: "dtmf"; digit: string }
  | { type: "error"; description?: string }
  | { type: string; [k: string]: unknown };

const APOLOGY = "Sorry, I'm having a little trouble on my end. Could you say that again?";
const REFUSAL_LINE = "I'm not able to help with that over the phone, but I'd be happy to have someone from our team follow up with you.";

interface ActiveTurn {
  id: number;
  controller: AbortController;
  /** Text generated so far (sent to TTS). */
  text: string;
}

/**
 * One phone call. Owns the Claude transcript and the in-flight turn.
 *
 * Barge-in: when the caller talks over the agent, Conversation Relay stops TTS and sends
 * `interrupt` with the part of our reply the caller actually heard. We abort the Claude stream
 * (if it is still generating) and tell the model on the next turn what was heard.
 *
 * The transcript is kept append-only: completed assistant turns are stored exactly as returned
 * (thinking blocks included, never trimmed afterwards), and the "you were interrupted" note goes
 * into the *next* user message rather than editing history. That keeps prompt caching warm and
 * satisfies the API's history-editing check for replayed thinking blocks.
 */
class CallSession {
  private messages: BetaMessageParam[] = [];
  private active: ActiveTurn | null = null;
  private nextTurnId = 1;
  private pendingNotes: string[] = [];
  private callSid = "";
  private closed = false;

  constructor(
    private ws: WebSocket,
    private log: FastifyBaseLogger,
  ) {}

  handle(raw: string) {
    let msg: RelayInbound;
    try {
      msg = JSON.parse(raw);
    } catch {
      this.log.warn({ raw }, "Non-JSON relay message");
      return;
    }

    switch (msg.type) {
      case "setup":
        return this.onSetup(msg as Extract<RelayInbound, { type: "setup" }>);
      case "prompt":
        return this.onPrompt(msg as Extract<RelayInbound, { type: "prompt" }>);
      case "interrupt":
        return this.onInterrupt(msg as Extract<RelayInbound, { type: "interrupt" }>);
      case "dtmf":
        this.log.info({ callSid: this.callSid, digit: msg.digit }, "DTMF");
        return;
      case "error":
        this.log.error({ callSid: this.callSid, description: msg.description }, "Relay error");
        return;
      default:
        this.log.debug({ msg }, "Unhandled relay message");
    }
  }

  private onSetup(msg: Extract<RelayInbound, { type: "setup" }>) {
    this.callSid = msg.callSid;
    if (!verifyRelayToken(msg.callSid, msg.customParameters?.relayToken)) {
      this.log.warn({ callSid: msg.callSid }, "Relay setup with invalid token; closing");
      this.ws.close(1008, "unauthorized");
      return;
    }
    this.log.info({ callSid: msg.callSid, from: msg.from, direction: msg.direction }, "Relay session started");
    this.pendingNotes.push(callContextNote(msg.from));
  }

  private onPrompt(msg: Extract<RelayInbound, { type: "prompt" }>) {
    if (msg.last === false) return; // partial transcript; wait for the final one
    const utterance = msg.voicePrompt?.trim();
    if (!utterance || !this.callSid) return;
    this.log.info({ callSid: this.callSid, caller: utterance }, "Caller said");

    // Caller spoke while we were still generating (no interrupt event, e.g. silence-gap
    // speech before TTS started). Treat it as a barge-in with nothing heard.
    if (this.active) this.cancelActive("");

    const content: BetaTextBlockParam[] = [
      ...this.pendingNotes.map((text) => ({ type: "text" as const, text })),
      { type: "text", text: utterance },
    ];
    this.pendingNotes = [];
    this.appendUser(content);
    void this.runTurn();
  }

  private onInterrupt(msg: Extract<RelayInbound, { type: "interrupt" }>) {
    const heard = (msg.utteranceUntilInterrupt ?? "").trim();
    this.log.info({ callSid: this.callSid, heard, ms: msg.durationUntilInterruptMs }, "Barge-in");
    if (this.active) {
      this.cancelActive(heard);
    } else {
      // Generation had finished but TTS was still playing. The full reply is already in the
      // transcript; tell the model how much of it the caller heard.
      this.pendingNotes.push(interruptNote(heard));
    }
  }

  /** Abort the in-flight Claude stream and record what exists of the reply. */
  private cancelActive(heard: string) {
    const turn = this.active;
    if (!turn) return;
    this.active = null;
    turn.controller.abort();
    // The aborted reply never completed, so we store its text (no thinking blocks) as a new
    // assistant message. Nothing earlier in the transcript changes.
    const partial = turn.text.trim();
    this.messages.push({
      role: "assistant",
      content: [{ type: "text", text: partial || "(I started to respond but was interrupted.)" }],
    });
    this.pendingNotes.push(interruptNote(heard));
  }

  private appendUser(content: BetaTextBlockParam[]) {
    const last = this.messages.at(-1);
    // Two user turns in a row (e.g. the previous reply failed): extend the pending user turn.
    // No assistant reply follows it yet, so nothing depends on its exact contents.
    if (last?.role === "user" && Array.isArray(last.content)) {
      last.content.push(...content);
    } else {
      this.messages.push({ role: "user", content });
    }
  }

  private async runTurn() {
    const turn: ActiveTurn = { id: this.nextTurnId++, controller: new AbortController(), text: "" };
    this.active = turn;
    const started = Date.now();
    let firstTokenAt = 0;

    try {
      const result = await streamTurn(
        this.messages,
        (delta) => {
          if (this.active?.id !== turn.id) return;
          if (!firstTokenAt) firstTokenAt = Date.now();
          turn.text += delta;
          this.send({ type: "text", token: delta, last: false });
        },
        turn.controller.signal,
      );

      // A barge-in already recorded this turn and moved on.
      if (this.active?.id !== turn.id || result.kind === "aborted") return;
      this.active = null;

      if (result.refused) {
        this.log.warn({ callSid: this.callSid }, "Model refused");
        if (!result.text) this.send({ type: "text", token: REFUSAL_LINE, last: false });
        this.messages.push({ role: "assistant", content: [{ type: "text", text: result.text || REFUSAL_LINE }] });
      } else {
        this.messages.push({ role: "assistant", content: result.content });
      }
      this.send({ type: "text", token: "", last: true });
      this.log.info(
        { callSid: this.callSid, agent: result.text, ttftMs: firstTokenAt ? firstTokenAt - started : null, totalMs: Date.now() - started },
        "Agent said",
      );
    } catch (err) {
      if (this.active?.id !== turn.id) return;
      this.active = null;
      this.log.error({ err, callSid: this.callSid }, "Claude turn failed");
      // Keep whatever was already spoken; append the apology so the transcript matches the call.
      const spoken = turn.text.trim();
      this.messages.push({ role: "assistant", content: [{ type: "text", text: `${spoken} ${APOLOGY}`.trim() }] });
      this.send({ type: "text", token: (spoken ? " " : "") + APOLOGY, last: true });
    }
  }

  private send(payload: Record<string, unknown>) {
    if (this.closed || this.ws.readyState !== this.ws.OPEN) return;
    this.ws.send(JSON.stringify(payload));
  }

  close() {
    this.closed = true;
    this.active?.controller.abort();
    this.active = null;
    this.log.info({ callSid: this.callSid, turns: this.messages.length }, "Relay session closed");
  }
}

function interruptNote(heard: string): string {
  return heard
    ? `[The caller interrupted your last reply. They heard only: "${heard}"]`
    : "[The caller interrupted before hearing your last reply.]";
}

export function registerRelayRoute(app: FastifyInstance) {
  app.get("/relay", { websocket: true }, (socket, req) => {
    const session = new CallSession(socket, req.log);
    socket.on("message", (data) => session.handle(data.toString()));
    socket.on("close", () => session.close());
    socket.on("error", (err) => req.log.error({ err }, "Relay socket error"));
  });
}
