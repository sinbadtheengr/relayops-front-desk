import Anthropic from "@anthropic-ai/sdk";
import type { BetaToolUnion } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { config } from "../config.js";
import { systemPrompt } from "../prompt.js";
import { TOOL_SPECS } from "../tools.js";
import type { StepFn, StepResult } from "./types.js";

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
const FALLBACK_MODELS = new Set(["claude-opus-5-5", "claude-opus-5", "claude-sonnet-5-5", "claude-fable-5-1", "claude-fable-5-2"]);

// Stable across calls (tools render before system), so the cached prefix is shared.
const tools: BetaToolUnion[] = TOOL_SPECS.map((t) => ({
  name: t.name,
  description: t.description,
  input_schema: t.parameters as Anthropic.Beta.BetaTool.InputSchema,
  // Inputs stream as generated; executeTool validates every input against its zod schema.
  eager_input_streaming: true,
}));

export const claudeStep: StepFn = async (messages, onText, signal): Promise<StepResult> => {
  let text = "";
  const stream = anthropic().beta.messages.stream(
    {
      model: config.claudeModel,
      max_tokens: 8000,
      system: systemPrompt(),
      tools,
      messages,
      // Voice needs low latency: thinking stays adaptive (always on for Opus 5.5) and effort
      // keeps it brief. Raise AGENT_EFFORT if replies need more reasoning.
      output_config: { effort: config.claudeEffort },
      // Auto-caching: the growing, append-only transcript is cached turn over turn.
      cache_control: { type: "ephemeral" },
      ...(FALLBACK_MODELS.has(config.claudeModel)
        ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const }
        : {}),
    },
    { signal },
  );

  stream.on("text", (delta) => {
    text += delta;
    onText(delta);
  });

  try {
    const final = await stream.finalMessage();
    const toolUses = final.content
      .filter((b) => b.type === "tool_use")
      .map((b) => ({ id: b.id, name: b.name, input: b.input }));
    const stop =
      final.stop_reason === "end_turn"
        ? "end"
        : final.stop_reason === "tool_use"
          ? "tool_use"
          : final.stop_reason === "refusal"
            ? "refusal"
            : final.stop_reason === "max_tokens"
              ? "max_tokens"
              : "other";
    return { kind: "complete", content: final.content, text, toolUses, stop };
  } catch (err) {
    if (signal.aborted || err instanceof Anthropic.APIUserAbortError) return { kind: "aborted", text };
    throw err;
  }
};

export function isRetryableStepError(err: unknown): boolean {
  // API errors are final (the SDK already retried what it could); anything else, such as an
  // unparseable streamed tool input or a dropped connection, is worth one more attempt.
  return !(err instanceof Anthropic.APIError);
}
