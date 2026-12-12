import type { BetaToolResultBlockParam } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { config } from "./config.js";
import { claudeStep, isRetryableStepError } from "./providers/anthropic.js";
import { ollamaStep } from "./providers/ollama.js";
import type { StepFn, StepResult, Transcript } from "./providers/types.js";
import { executeTool, toolFiller, type ToolContext } from "./tools.js";

const MAX_STEPS = 6;
export const REFUSAL_LINE =
  "I'm not able to help with that over the phone, but I'd be happy to have someone from our team follow up with you.";
const STEP_LIMIT_LINE = "Let me have someone from our team follow up with you on that.";

export type TurnOutcome = {
  kind: "complete" | "aborted" | "refused";
  text: string;
  steps: number;
  /** The reply claimed a booking that was never made, and a spoken correction followed it. */
  correctedFalseBooking?: boolean;
};

export const FALSE_BOOKING_CORRECTION =
  "Sorry, I need to correct myself: that appointment isn't booked yet. Let's finish confirming the details first.";

/** Phrases that tell the caller a booking exists. */
const BOOKING_CLAIM =
  /\b(you'?re (all )?(set|booked|confirmed)|you are (all )?(set|booked|confirmed)|i'?ve booked|i have booked|(is|has been|have been|is now) (booked|confirmed|scheduled)|confirmation email (has been|was|is being) sent|(email|confirmation) is on its way)\b/i;

export function claimsBooking(text: string): boolean {
  return BOOKING_CLAIM.test(text.replace(/[’‘]/g, "'"));
}

const step: StepFn = (...args) => (config.llmProvider === "ollama" ? ollamaStep(...args) : claudeStep(...args));

/**
 * One caller turn: model call, tools, model call... until the model answers in text.
 *
 * Appends to `messages` as it goes and keeps it append-only and well-formed:
 * - every completed model step is stored exactly as returned (thinking blocks included);
 * - a tool_use is always followed by its tool_result, even after a barge-in, because tools with
 *   side effects (a booking) are never abandoned halfway;
 * - an aborted step is stored as the partial text that was generated.
 *
 * `say` receives everything that should be spoken; the caller sends it to TTS.
 */
export async function runTurn(
  messages: Transcript,
  ctx: ToolContext,
  say: (text: string) => void,
  signal: AbortSignal,
): Promise<TurnOutcome> {
  let spoken = "";
  // True at the start of each new chunk of speech (a model step or a filler line). Only there do
  // we insert a space, so "Let me check." + "Tuesday at…" don't run together; tokens within a
  // step are passed through untouched.
  let atBoundary = true;
  const speak = (raw: string) => {
    // Markdown means nothing on a phone line and TTS may read it out: drop emphasis/heading marks
    // and list dashes at the start of a line.
    let s = raw.replace(/[*#`]/g, "").replace(/\p{Extended_Pictographic}\uFE0F?/gu, "");
    if (!spoken || /\n\s*$/.test(spoken)) s = s.replace(/^\s*[-•]\s?/, "");
    s = s.replace(/\n\s*[-•]\s?/g, "\n");
    if (!s) return;
    const out = atBoundary && spoken && !/\s$/.test(spoken) && !/^\s/.test(s) ? ` ${s}` : s;
    atBoundary = false;
    spoken += out;
    say(out);
  };
  const speakLine = (s: string) => {
    atBoundary = true;
    speak(s);
    atBoundary = true;
  };

  for (let i = 1; i <= MAX_STEPS; i++) {
    let stepText = "";
    let result: StepResult;
    atBoundary = true;
    try {
      result = await step(messages, (d) => {
        stepText += d;
        speak(d);
      }, signal);
    } catch (err) {
      if (stepText || !isRetryableStepError(err) || signal.aborted) throw err;
      ctx.log({ err: String(err) }, "Model step failed before output; retrying once");
      atBoundary = true;
      result = await step(messages, (d) => speak(d), signal);
    }

    if (result.kind === "aborted") {
      messages.push({
        role: "assistant",
        content: [{ type: "text", text: result.text.trim() || "(I started to respond but was interrupted.)" }],
      });
      return { kind: "aborted", text: spoken, steps: i };
    }

    if (result.stop === "refusal") {
      if (!result.text) speakLine(REFUSAL_LINE);
      messages.push({ role: "assistant", content: [{ type: "text", text: result.text || REFUSAL_LINE }] });
      return { kind: "refused", text: spoken, steps: i };
    }

    if (result.toolUses.length === 0 || result.stop !== "tool_use") {
      messages.push({ role: "assistant", content: result.content });
      // Truth check: never let a caller hang up believing they're booked when they aren't.
      if (!ctx.bookedThisCall && claimsBooking(stepText)) {
        ctx.log({ said: stepText }, "Reply claimed a booking that was not made; correcting");
        speakLine(FALSE_BOOKING_CORRECTION);
        return { kind: "complete", text: spoken, steps: i, correctedFalseBooking: true };
      }
      return { kind: "complete", text: spoken, steps: i };
    }

    // Tool round. Fill the silence if the model said nothing before calling a slow tool.
    messages.push({ role: "assistant", content: result.content });
    if (!result.text.trim()) {
      const filler = result.toolUses.map((t) => toolFiller(t.name)).find(Boolean);
      if (filler) speakLine(filler);
    }
    const toolResults: BetaToolResultBlockParam[] = [];
    for (const call of result.toolUses) {
      const r = await executeTool(call.name, call.input, ctx);
      toolResults.push({ type: "tool_result", tool_use_id: call.id, content: r.content, is_error: r.isError });
    }
    messages.push({ role: "user", content: toolResults });

    // Caller barged in while tools ran. The transcript ends on the tool results; the session
    // adds the caller's next words to that same user turn.
    if (signal.aborted) return { kind: "aborted", text: spoken, steps: i };
  }

  speakLine(STEP_LIMIT_LINE);
  messages.push({ role: "assistant", content: [{ type: "text", text: STEP_LIMIT_LINE }] });
  return { kind: "complete", text: spoken, steps: MAX_STEPS };
}
