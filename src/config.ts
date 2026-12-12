import "dotenv/config";

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required env var ${name} (see .env.example)`);
  return value;
}

function optional(name: string, fallback = ""): string {
  return process.env[name]?.trim() || fallback;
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

  anthropicApiKey: optional("ANTHROPIC_API_KEY"),
  claudeModel: optional("AGENT_MODEL", "claude-opus-5-5"),
  claudeEffort: optional("AGENT_EFFORT", "low") as "low" | "medium" | "high" | "xhigh" | "max",

  businessName: optional("BUSINESS_NAME", "Lumière Aesthetics"),
  ttsProvider: optional("TTS_PROVIDER"),
  ttsVoice: optional("TTS_VOICE"),
};

export function setPublicUrl(url: string) {
  config.publicUrl = url.replace(/\/+$/, "");
}

export function wsUrl(): string {
  return config.publicUrl.replace(/^http/, "ws") + "/relay";
}
