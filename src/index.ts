import Fastify from "fastify";
import formbody from "@fastify/formbody";
import websocket from "@fastify/websocket";
import { config, setPublicUrl, wsUrl } from "./config.js";
import { registerTwimlRoutes } from "./twiml.js";
import { registerRelayRoute } from "./relay.js";
import { registerOutboundRoutes } from "./outbound.js";
import { registerLandingRoute } from "./landing.js";
import { warmOllama } from "./providers/ollama.js";
import { calendar } from "./calendar.js";

const app = Fastify({
  logger: {
    level: process.env.LOG_LEVEL ?? "info",
    transport: undefined,
  },
});

await app.register(formbody);
await app.register(websocket);

app.get("/health", async () => ({ ok: true, publicUrl: config.publicUrl || null }));
registerTwimlRoutes(app);
registerRelayRoute(app);
registerOutboundRoutes(app);
registerLandingRoute(app);

await app.listen({ port: config.port, host: "0.0.0.0" });

if (!config.publicUrl) {
  if (!config.ngrokAuthtoken) {
    app.log.error(
      "No PUBLIC_URL and no NGROK_AUTHTOKEN set. Add NGROK_AUTHTOKEN to .env (free at https://dashboard.ngrok.com/get-started/your-authtoken) so Twilio can reach this server.",
    );
  } else {
    const ngrok = await import("@ngrok/ngrok");
    const listener = await ngrok.forward({
      addr: config.port,
      authtoken: config.ngrokAuthtoken,
      ...(config.ngrokDomain ? { domain: config.ngrokDomain } : {}),
    });
    setPublicUrl(listener.url() ?? "");
  }
}

const modelLine =
  config.llmProvider === "ollama"
    ? `Ollama ${config.ollamaModel} at ${config.ollamaUrl}`
    : `Claude ${config.claudeModel} (effort ${config.claudeEffort})`;

if (config.publicUrl) {
  const line = "=".repeat(72);
  console.log(
    `\n${line}\n  RelayOps Front Desk is live\n\n  Twilio "A call comes in" webhook (HTTP POST):\n    ${config.publicUrl}/incoming-call\n\n  Conversation Relay socket: ${wsUrl()}\n  LLM: ${modelLine}\n  Calendar: ${calendar.kind === "calcom" ? "Cal.com" : "local demo calendar (set CALCOM_API_KEY + CALCOM_EVENT_TYPE_ID for Cal.com)"}\n  Reactivation calls page: ${config.adminPassword ? `${config.publicUrl}/admin` : "off (set ADMIN_PASSWORD)"}\n  Email: ${process.env.SENDGRID_API_KEY && process.env.EMAIL_FROM ? `SendGrid from ${process.env.EMAIL_FROM}` : "dry run to data/outbox (set SENDGRID_API_KEY + EMAIL_FROM to send)"}\n${line}\n`,
  );
}

// Load the model after the banner: a cold load of an 8B model can take most of a minute.
if (config.llmProvider === "ollama") {
  app.log.info({ model: config.ollamaModel }, "Loading Ollama model (first load after a restart can take up to a minute)");
  try {
    const t0 = Date.now();
    await warmOllama();
    app.log.info({ model: config.ollamaModel, ms: Date.now() - t0 }, "Ollama model loaded");
  } catch (err) {
    app.log.error({ err }, `Could not load Ollama model "${config.ollamaModel}". Is Ollama running and the model pulled (ollama pull ${config.ollamaModel})?`);
  }
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    await app.close();
    process.exit(0);
  });
}
