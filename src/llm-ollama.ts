import type { BetaMessageParam } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { config } from "./config.js";
import { systemPrompt } from "./prompt.js";
import type { TurnResult } from "./llm.js";

/**
 * Local LLM backend over Ollama's native /api/chat (NDJSON streaming).
 * Free to run and good for development; quality and tool use are weaker than Claude.
 */

type OllamaMessage = { role: "system" | "user" | "assistant"; content: string };

/** The session keeps an Anthropic-shaped transcript; flatten it to plain text for Ollama. */
function toOllamaMessages(messages: BetaMessageParam[]): OllamaMessage[] {
  const out: OllamaMessage[] = [{ role: "system", content: systemPrompt() }];
  for (const m of messages) {
    const content = m.content ?? "";
    const text =
      typeof content === "string"
        ? content
        : content
            .map((b) => ("type" in b && b.type === "text" ? b.text : ""))
            .filter(Boolean)
            .join("\n");
    if (text) out.push({ role: m.role, content: text });
  }
  return out;
}

export async function streamOllamaTurn(
  messages: BetaMessageParam[],
  onText: (delta: string) => void,
  signal: AbortSignal,
): Promise<TurnResult> {
  let text = "";
  try {
    const res = await fetch(`${config.ollamaUrl}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      signal,
      body: JSON.stringify({
        model: config.ollamaModel,
        messages: toOllamaMessages(messages),
        stream: true,
        keep_alive: "30m",
        // Phone replies should be a few sentences; cap runaway generations from small models.
        options: { num_predict: 300, temperature: 0.6 },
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
        const event = JSON.parse(line) as { message?: { content?: string }; done?: boolean; error?: string };
        if (event.error) throw new Error(`Ollama: ${event.error}`);
        const delta = event.message?.content ?? "";
        if (delta) {
          text += delta;
          onText(delta);
        }
      }
    }
    return { kind: "complete", content: [{ type: "text", text: text || "Sorry, could you repeat that?" }], text, refused: false };
  } catch (err) {
    if (signal.aborted) return { kind: "aborted", text };
    throw err;
  }
}

/** Load the model into GPU memory at startup so the first caller doesn't wait for it. */
export async function warmOllama(): Promise<void> {
  // A real one-token chat, not just a load: the first generation after loading is several seconds
  // slower (GPU setup), and this also caches the system prompt for the first caller.
  const res = await fetch(`${config.ollamaUrl}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: config.ollamaModel,
      messages: [
        { role: "system", content: systemPrompt() },
        { role: "user", content: "Hello" },
      ],
      stream: false,
      keep_alive: "30m",
      options: { num_predict: 1 },
    }),
  });
  if (!res.ok) throw new Error(`Ollama warm-up failed (${res.status}): ${await res.text().catch(() => "")}`);
}
