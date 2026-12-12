import Anthropic from "@anthropic-ai/sdk";
import type {
  BetaContentBlock,
  BetaContentBlockParam,
  BetaMessageParam,
} from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { config } from "./config.js";
import { systemPrompt } from "./prompt.js";
import { streamOllamaTurn } from "./llm-ollama.js";

let client: Anthropic | null = null;

// Created on first use so the Ollama provider runs without any Anthropic credentials.
// With no ANTHROPIC_API_KEY the SDK falls back to an `ant auth login` profile.
// The base URL is pinned (override with AGENT_API_BASE_URL) so an ANTHROPIC_BASE_URL inherited
// from a developer tool's environment can't silently reroute production calls.
function anthropic(): Anthropic {
  client ??= new Anthropic({
    baseURL: process.env.AGENT_API_BASE_URL || "https://api.anthropic.com",
    ...(config.anthropicApiKey ? { apiKey: config.anthropicApiKey } : {}),
  });
  return client;
}

// Models that accept the server-side refusal fallback (`fallbacks: "default"`).
const FALLBACK_MODELS = new Set([
  "claude-opus-5-5",
  "claude-opus-5",
  "claude-sonnet-5-5",
  "claude-fable-5-1",
  "claude-fable-5-2",
]);

export type TurnResult =
  | {
      kind: "complete";
      /** Assistant content to append to the transcript, exactly as the provider returned it. */
      content: BetaContentBlock[] | BetaContentBlockParam[];
      text: string;
      refused: boolean;
    }
  | { kind: "aborted"; text: string };

/**
 * Streams one assistant turn from the configured provider (LLM_PROVIDER). `onText` is called for
 * every text delta as soon as it arrives, so the caller can forward tokens to Conversation Relay
 * for immediate TTS. Abort via the signal on barge-in; the partial text generated so far is returned.
 */
export function streamTurn(
  messages: BetaMessageParam[],
  onText: (delta: string) => void,
  signal: AbortSignal,
): Promise<TurnResult> {
  return config.llmProvider === "ollama"
    ? streamOllamaTurn(messages, onText, signal)
    : streamClaudeTurn(messages, onText, signal);
}

async function streamClaudeTurn(
  messages: BetaMessageParam[],
  onText: (delta: string) => void,
  signal: AbortSignal,
): Promise<TurnResult> {
  const useFallbacks = FALLBACK_MODELS.has(config.claudeModel);
  let text = "";

  const stream = anthropic().beta.messages.stream(
    {
      model: config.claudeModel,
      max_tokens: 8000,
      system: systemPrompt(),
      messages,
      // Voice needs low latency: thinking stays adaptive (always on for Opus 5.5) and effort
      // keeps it brief. Raise AGENT_EFFORT if replies need more reasoning.
      output_config: { effort: config.claudeEffort },
      // Auto-caching: the growing, append-only transcript is cached turn over turn.
      cache_control: { type: "ephemeral" },
      ...(useFallbacks ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const } : {}),
    },
    { signal },
  );

  stream.on("text", (delta) => {
    text += delta;
    onText(delta);
  });

  try {
    const final = await stream.finalMessage();
    const refused = final.stop_reason === "refusal";
    return { kind: "complete", content: final.content, text, refused };
  } catch (err) {
    if (signal.aborted || err instanceof Anthropic.APIUserAbortError) {
      return { kind: "aborted", text };
    }
    throw err;
  }
}
