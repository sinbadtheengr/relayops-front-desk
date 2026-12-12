import { randomUUID } from "node:crypto";
import type { BetaContentBlockParam } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { config } from "../config.js";
import { systemPrompt } from "../prompt.js";
import { TOOL_SPECS } from "../tools.js";
import type { StepFn, StepResult, ToolUse, Transcript } from "./types.js";

/**
 * Local LLM backend over Ollama's native /api/chat (NDJSON streaming, function tools).
 * Free to run and good for development; quality and tool use are weaker than Claude.
 */

type OllamaToolCall = { id?: string; function: { name: string; arguments: unknown } };
type OllamaMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string; tool_calls?: OllamaToolCall[] }
  | { role: "tool"; content: string; tool_name: string };

/** Ollama's `think` flag, only when configured: models without thinking support reject it. */
const thinkOption = config.ollamaThink === undefined ? {} : { think: config.ollamaThink };

const tools = TOOL_SPECS.map((t) => ({
  type: "function",
  function: { name: t.name, description: t.description, parameters: t.parameters },
}));

/** Convert the Anthropic-shaped transcript to Ollama chat messages. */
function toOllamaMessages(messages: Transcript): OllamaMessage[] {
  const out: OllamaMessage[] = [{ role: "system", content: systemPrompt() }];
  const toolNames = new Map<string, string>();

  for (const m of messages) {
    const blocks: BetaContentBlockParam[] =
      typeof m.content === "string" ? [{ type: "text", text: m.content }] : ((m.content ?? []) as BetaContentBlockParam[]);
    const texts = blocks.filter((b) => b.type === "text").map((b) => (b as { text: string }).text);

    if (m.role === "assistant") {
      const calls = blocks.filter((b) => b.type === "tool_use") as { id: string; name: string; input: unknown }[];
      for (const c of calls) toolNames.set(c.id, c.name);
      out.push({
        role: "assistant",
        content: texts.join(" "),
        ...(calls.length ? { tool_calls: calls.map((c) => ({ function: { name: c.name, arguments: c.input } })) } : {}),
      });
      continue;
    }

    // User turn: tool results become `tool` messages, then any text the caller said.
    for (const b of blocks) {
      if (b.type !== "tool_result") continue;
      const content =
        typeof b.content === "string"
          ? b.content
          : (b.content ?? []).map((c) => (c.type === "text" ? c.text : "")).join("");
      out.push({ role: "tool", tool_name: toolNames.get(b.tool_use_id) ?? "unknown", content });
    }
    if (texts.length) out.push({ role: "user", content: texts.join("\n") });
  }
  return out;
}

export const ollamaStep: StepFn = async (messages, onText, signal): Promise<StepResult> => {
  let text = "";
  const toolUses: ToolUse[] = [];
  let doneReason = "";
  try {
    const res = await fetch(`${config.ollamaUrl}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      signal,
      body: JSON.stringify({
        model: config.ollamaModel,
        messages: toOllamaMessages(messages),
        tools,
        ...thinkOption,
        stream: true,
        keep_alive: "30m",
        // Phone replies should be a few sentences; cap runaway generations from small models.
        // Thinking tokens count toward the cap, so allow more when thinking is on.
        options: { num_predict: config.ollamaThink ? 2000 : 400, temperature: 0.4 },
      }),
    });
    if (!res.ok || !res.body) {
      throw new Error(`Ollama /api/chat ${res.status}: ${await res.text().catch(() => "")}`);
    }

    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of res.body) {
      buffer += decoder.decode(chunk as Uint8Array, { stream: true });
      let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        const event = JSON.parse(line) as {
          message?: { content?: string; tool_calls?: OllamaToolCall[] };
          done?: boolean;
          done_reason?: string;
          error?: string;
        };
        if (event.error) throw new Error(`Ollama: ${event.error}`);
        const delta = event.message?.content ?? "";
        if (delta) {
          text += delta;
          onText(delta);
        }
        for (const call of event.message?.tool_calls ?? []) {
          toolUses.push({
            id: call.id || `toolu_ollama_${randomUUID().replace(/-/g, "").slice(0, 20)}`,
            name: call.function.name,
            input: typeof call.function.arguments === "string" ? safeJson(call.function.arguments) : call.function.arguments,
          });
        }
        if (event.done) doneReason = event.done_reason ?? "";
      }
    }
  } catch (err) {
    if (signal.aborted) return { kind: "aborted", text };
    throw err;
  }

  const content: BetaContentBlockParam[] = [
    ...(text.trim() ? [{ type: "text" as const, text }] : []),
    ...toolUses.map((t) => ({ type: "tool_use" as const, id: t.id, name: t.name, input: t.input as Record<string, unknown> })),
  ];
  if (!content.length) content.push({ type: "text", text: "Sorry, could you repeat that?" });
  const stop = toolUses.length ? "tool_use" : doneReason === "length" ? "max_tokens" : "end";
  return { kind: "complete", content, text, toolUses, stop };
};

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return {};
  }
}

/** Load the model and run one real token at startup so the first caller isn't slowed down. */
export async function warmOllama(): Promise<void> {
  // A load alone leaves the first generation several seconds slower (GPU setup); a one-token chat
  // with the real system prompt and tools also caches that prefix for the first caller.
  const res = await fetch(`${config.ollamaUrl}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: config.ollamaModel,
      messages: [
        { role: "system", content: systemPrompt() },
        { role: "user", content: "Hello" },
      ],
      tools,
      ...thinkOption,
      stream: false,
      keep_alive: "30m",
      options: { num_predict: 1 },
    }),
  });
  if (!res.ok) throw new Error(`Ollama warm-up failed (${res.status}): ${await res.text().catch(() => "")}`);
}
