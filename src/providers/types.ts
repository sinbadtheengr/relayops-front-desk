import type {
  BetaContentBlock,
  BetaContentBlockParam,
  BetaMessageParam,
} from "@anthropic-ai/sdk/resources/beta/messages/messages";

/**
 * The call transcript is kept in Anthropic Messages shape (it is the richer format: thinking,
 * tool_use and tool_result blocks); other providers convert from it.
 */
export type Transcript = BetaMessageParam[];

export interface ToolUse {
  id: string;
  name: string;
  input: unknown;
}

export type StepResult =
  | {
      kind: "complete";
      /** Assistant content exactly as the provider returned it; appended to the transcript as-is. */
      content: BetaContentBlock[] | BetaContentBlockParam[];
      text: string;
      toolUses: ToolUse[];
      stop: "end" | "tool_use" | "refusal" | "max_tokens" | "other";
    }
  | { kind: "aborted"; text: string };

/** One model call: stream text deltas to `onText`, return the finished assistant message. */
export type StepFn = (messages: Transcript, onText: (delta: string) => void, signal: AbortSignal) => Promise<StepResult>;
