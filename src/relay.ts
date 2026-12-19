import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import type { WebSocket } from "ws";
import type { BetaTextBlockParam } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { runTurn } from "./agent.js";
import { callContextNote, outboundContextNote } from "./prompt.js";
import { getOutboundCall } from "./store.js";
import type { Transcript } from "./providers/types.js";
import { BOOKING_REMINDER_TURNS, type ToolContext } from "./tools.js";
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

interface ActiveTurn {
  id: number;
  controller: AbortController;
  /** Set once the turn was cut off, so a barge-in is only recorded once. */
  interrupted: boolean;
  /** What the caller heard before cutting in. */
  heard?: string;
}

/**
 * One phone call. Owns the transcript and the in-flight turn.
 *
 * Barge-in: when the caller talks over the agent, Conversation Relay stops TTS and sends
 * `interrupt` with the part of our reply the caller actually heard. We abort the model stream
 * immediately and tell the model on the next turn what was heard. A tool that is already running
 * (such as a booking) finishes, and its result is recorded.
 *
 * Caller utterances are processed one at a time: a new one waits until the previous turn has
 * finished writing to the transcript, which keeps every tool_use paired with its tool_result.
 *
 * The transcript is append-only: completed model output is stored exactly as returned (thinking
 * blocks included) and interruption notes go into the *next* user message instead of editing
 * history. That keeps prompt caching warm and satisfies the API's history-editing check.
 */
class CallSession {
  private messages: Transcript = [];
  private active: ActiveTurn | null = null;
  private nextTurnId = 1;
  private pendingNotes: string[] = [];
  private queue: Promise<void> = Promise.resolve();
  private ctx: ToolContext | null = null;
  private callSid = "";
  private closed = false;
  /** Set by record_outreach_outcome: hang up once the current reply has been spoken. */
  private endRequested = false;
  private hangupTimer: NodeJS.Timeout | null = null;
  /** What the caller said in turns we never got to answer: they are still replying to our last line. */
  private unanswered = "";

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
    const outboundId = msg.customParameters?.outboundId ?? "";
    if (!verifyRelayToken(msg.callSid, msg.customParameters?.relayToken, outboundId)) {
      this.log.warn({ callSid: msg.callSid }, "Relay setup with invalid token; closing");
      this.ws.close(1008, "unauthorized");
      return;
    }
    const outbound = outboundId ? getOutboundCall(Number(outboundId)) : undefined;
    if (outboundId && !outbound) {
      this.log.warn({ callSid: msg.callSid, outboundId }, "Relay setup for unknown outbound call; closing");
      this.ws.close(1008, "unknown outbound call");
      return;
    }
    this.log.info(
      { callSid: msg.callSid, from: msg.from, direction: msg.direction, outboundId: outbound?.id },
      "Relay session started",
    );
    this.ctx = {
      callSid: msg.callSid,
      // On an outbound call `from` is our own Twilio number; the client's number is the record's.
      callerPhone: outbound ? outbound.phone : msg.from,
      outbound,
      endCallAfterReply: () => {
        this.endRequested = true;
      },
      log: (obj, text) => this.log.info({ callSid: msg.callSid, ...obj }, text),
    };
    this.pendingNotes.push(outbound ? outboundContextNote(outbound) : callContextNote(msg.from));
  }

  /**
   * Hang up after the goodbye. Relay doesn't report when TTS finishes playing, so wait roughly as
   * long as the text takes to say. If the caller speaks first, the hang-up is cancelled.
   */
  private scheduleHangup(spokenText: string) {
    const ms = Math.min(15000, 1500 + spokenText.length * 65);
    this.hangupTimer = setTimeout(() => {
      this.log.info({ callSid: this.callSid }, "Ending call after goodbye");
      this.send({ type: "end", handoffData: JSON.stringify({ reason: "agent_ended" }) });
    }, ms);
  }

  private cancelHangup() {
    if (this.hangupTimer) clearTimeout(this.hangupTimer);
    this.hangupTimer = null;
  }

  private onPrompt(msg: Extract<RelayInbound, { type: "prompt" }>) {
    if (msg.last === false) return; // partial transcript; wait for the final one
    const utterance = msg.voicePrompt?.trim();
    if (!utterance || !this.ctx) return;
    this.log.info({ callSid: this.callSid, caller: utterance }, "Caller said");
    this.cancelHangup();

    // Caller spoke while we were still working, without an interrupt event (TTS hadn't started).
    // Treat it as a barge-in where nothing was heard.
    if (this.active && !this.active.interrupted) this.interruptActive("");

    this.queue = this.queue.then(() => this.respond(utterance)).catch((err) => {
      this.log.error({ err, callSid: this.callSid }, "Turn queue error");
    });
  }

  private onInterrupt(msg: Extract<RelayInbound, { type: "interrupt" }>) {
    const heard = (msg.utteranceUntilInterrupt ?? "").trim();
    this.log.info({ callSid: this.callSid, heard, ms: msg.durationUntilInterruptMs }, "Barge-in");
    if (this.active && !this.active.interrupted) {
      this.interruptActive(heard);
    } else if (!this.active) {
      // Generation had finished but TTS was still playing: the full reply is in the transcript,
      // so tell the model how much of it the caller heard.
      this.pendingNotes.push(interruptNote(heard));
      if (this.ctx) this.ctx.lastAgentSaid = heard;
    }
  }

  private interruptActive(heard: string) {
    if (!this.active) return;
    this.active.interrupted = true;
    this.active.heard = heard;
    this.active.controller.abort();
    this.pendingNotes.push(interruptNote(heard));
  }

  private appendUser(content: BetaTextBlockParam[]) {
    const last = this.messages.at(-1);
    // The previous turn ended on a user message (tool results after a barge-in, or a failed reply):
    // extend it. No assistant reply follows it yet, so nothing depends on its exact contents.
    if (last?.role === "user") {
      const existing = typeof last.content === "string" ? [{ type: "text" as const, text: last.content }] : last.content ?? [];
      last.content = [...existing, ...content] as typeof last.content;
    } else {
      this.messages.push({ role: "user", content });
    }
  }

  private async respond(utterance: string) {
    if (this.closed || !this.ctx) return;
    this.appendUser([
      ...this.pendingNotes.map((text) => ({ type: "text" as const, text })),
      { type: "text", text: utterance },
      ...(this.ctx.bookingReminders ? [{ type: "text" as const, text: BOOKING_REMINDER }] : []),
    ]);
    this.pendingNotes = [];
    // "Yes, that's correct." + (pause) + "I have another question." is one answer to our read-back.
    this.ctx.lastCallerSaid = [this.unanswered, utterance].filter(Boolean).join(" ");
    const reminded = !!this.ctx.bookingReminders;

    const turn: ActiveTurn = { id: this.nextTurnId++, controller: new AbortController(), interrupted: false };
    this.active = turn;
    const started = Date.now();
    let firstTokenAt = 0;

    try {
      const outcome = await runTurn(
        this.messages,
        this.ctx,
        (text) => {
          if (turn.interrupted) return;
          if (!firstTokenAt) firstTokenAt = Date.now();
          this.send({ type: "text", token: text, last: false });
        },
        turn.controller.signal,
      );
      if (!turn.interrupted) this.send({ type: "text", token: "", last: true });
      if (outcome.correctedFalseBooking) {
        this.pendingNotes.push(
          "[Note from the system: your last reply told the caller the appointment was booked, but book_consult has not succeeded on this call. The caller then heard a correction saying it isn't booked yet.]",
        );
        this.ctx.bookingReminders = BOOKING_REMINDER_TURNS;
        this.endRequested = false; // don't hang up on a caller who was just told something wrong
      }
      if (this.endRequested) {
        this.endRequested = false;
        if (!turn.interrupted) this.scheduleHangup(outcome.text);
      }
      if (turn.interrupted && !turn.heard) {
        // Nothing reached the caller, so what they heard last is still our previous line.
        this.unanswered = this.ctx.lastCallerSaid ?? "";
      } else {
        this.unanswered = "";
        this.ctx.lastAgentSaid = turn.interrupted ? turn.heard : outcome.text;
        // Count a reminder only when the caller heard the reply, and not on the turn that set it.
        if (reminded && !outcome.correctedFalseBooking && this.ctx.bookingReminders) this.ctx.bookingReminders--;
      }
      this.log.info(
        {
          callSid: this.callSid,
          outcome: outcome.kind,
          agent: outcome.text,
          steps: outcome.steps,
          ttftMs: firstTokenAt ? firstTokenAt - started : null,
          totalMs: Date.now() - started,
        },
        "Agent said",
      );
    } catch (err) {
      this.log.error({ err, callSid: this.callSid }, "Turn failed");
      // The transcript ends on a user message here; record the apology so it matches the call.
      this.messages.push({ role: "assistant", content: [{ type: "text", text: APOLOGY }] });
      if (!turn.interrupted) this.send({ type: "text", token: (firstTokenAt ? " " : "") + APOLOGY, last: true });
    } finally {
      if (this.active?.id === turn.id) this.active = null;
    }
  }

  private send(payload: Record<string, unknown>) {
    if (this.closed || this.ws.readyState !== this.ws.OPEN) return;
    this.ws.send(JSON.stringify(payload));
  }

  close() {
    this.closed = true;
    this.cancelHangup();
    this.active?.controller.abort();
    this.log.info({ callSid: this.callSid, messages: this.messages.length }, "Relay session closed");
  }
}

/** Sent with the caller's words while a booking is unfinished. */
const BOOKING_REMINDER =
  "[Note from the system: the consultation is NOT booked yet. First answer what the caller just said. Then, in the same reply, return to the booking: read back the day, time, name, and the email letter by letter, and ask them to confirm. If they have just said yes to exactly that, call book_consult now. If they no longer want it, or are saying goodbye, tell them nothing has been booked.]";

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
