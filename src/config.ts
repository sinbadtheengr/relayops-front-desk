import "dotenv/config";

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required env var ${name} (see .env.example)`);
  return value;
}

function optional(name: string, fallback = ""): string {
  return process.env[name]?.trim() || fallback;
}

function parseThink(value: string): boolean | undefined {
  const v = value.trim().toLowerCase();
  if (!v) return undefined;
  if (v === "true" || v === "false") return v === "true";
  throw new Error(`OLLAMA_THINK must be "true", "false" or empty (got "${value}")`);
}

function parseProvider(value: string): "anthropic" | "ollama" {
  const v = value.toLowerCase();
  if (v !== "anthropic" && v !== "ollama") {
    throw new Error(`LLM_PROVIDER must be "anthropic" or "ollama" (got "${value}")`);
  }
  return v;
}

export const config = {
  port: Number(optional("PORT", "8080")),
  /** Public https origin Twilio reaches us at. Filled in at startup by ngrok when not set. */
  publicUrl: optional("PUBLIC_URL").replace(/\/+$/, ""),
  ngrokAuthtoken: optional("NGROK_AUTHTOKEN"),
  ngrokDomain: optional("NGROK_DOMAIN"),

  twilioAccountSid: required("TWILIO_ACCOUNT_SID"),
  twilioAuthToken: required("TWILIO_AUTH_TOKEN"),
  twilioNumber: optional("TWILIO_NUMBER"),
  validateTwilioSignature: optional("VALIDATE_TWILIO_SIGNATURE", "true") !== "false",

  /** "anthropic" (Claude, default) or "ollama" (free local model). */
  llmProvider: parseProvider(optional("LLM_PROVIDER", "anthropic")),
  ollamaUrl: optional("OLLAMA_URL", "http://127.0.0.1:11434").replace(/\/+$/, ""),
  ollamaModel: optional("OLLAMA_MODEL", "qwen2.5:7b"),
  /** "true"/"false" sends Ollama's `think` flag (thinking models such as qwen3); empty leaves it out. */
  ollamaThink: parseThink(optional("OLLAMA_THINK", "")),

  anthropicApiKey: optional("ANTHROPIC_API_KEY"),
  claudeModel: optional("AGENT_MODEL", "claude-opus-5-5"),
  claudeEffort: optional("AGENT_EFFORT", "low") as "low" | "medium" | "high" | "xhigh" | "max",

  /** Password for the /admin call page (HTTP Basic auth, any user name). Empty disables the page. */
  adminPassword: optional("ADMIN_PASSWORD"),
  /** Outbound calls may only go to numbers starting with one of these (comma-separated E.164 prefixes). */
  outboundAllowedPrefixes: optional("OUTBOUND_ALLOWED_PREFIXES", "+1")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean),
  outboundMaxPerHour: Number(optional("OUTBOUND_MAX_PER_HOUR", "20")),
  /** Skip the calling-hours window. For testing only. */
  outboundIgnoreCallingHours: optional("OUTBOUND_IGNORE_CALLING_HOURS", "false") === "true",

  ttsProvider: optional("TTS_PROVIDER"),
  ttsVoice: optional("TTS_VOICE"),
};

export function setPublicUrl(url: string) {
  config.publicUrl = url.replace(/\/+$/, "");
}

export function wsUrl(): string {
  return config.publicUrl.replace(/^http/, "ws") + "/relay";
}
