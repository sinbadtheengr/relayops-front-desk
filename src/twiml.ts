import { createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import twilio from "twilio";
import { config, wsUrl } from "./config.js";
import { welcomeGreeting } from "./prompt.js";

const { VoiceResponse } = twilio.twiml;

/**
 * Per-call token passed to Conversation Relay as a <Parameter> and checked in the WebSocket
 * "setup" message, so only sessions started by our own signed webhook can open a relay socket.
 */
export function relayToken(callSid: string): string {
  return createHmac("sha256", config.twilioAuthToken).update(`relay:${callSid}`).digest("hex");
}

export function verifyRelayToken(callSid: string, token: unknown): boolean {
  if (typeof token !== "string") return false;
  const expected = Buffer.from(relayToken(callSid));
  const given = Buffer.from(token);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

function isSignedByTwilio(req: FastifyRequest): boolean {
  if (!config.validateTwilioSignature) return true;
  const signature = req.headers["x-twilio-signature"];
  if (typeof signature !== "string") return false;
  // Twilio signs the exact public URL it called, which is the tunnel/deployed URL, not localhost.
  const url = config.publicUrl + req.url;
  return twilio.validateRequest(
    config.twilioAuthToken,
    signature,
    url,
    (req.body as Record<string, string>) ?? {},
  );
}

export function registerTwimlRoutes(app: FastifyInstance) {
  app.post("/incoming-call", async (req, reply) => {
    if (!isSignedByTwilio(req)) {
      req.log.warn("Rejected /incoming-call: invalid X-Twilio-Signature");
      return reply.code(403).send("Forbidden");
    }
    const body = (req.body ?? {}) as Record<string, string>;
    const callSid = body.CallSid ?? "";
    req.log.info({ callSid, from: body.From, to: body.To }, "Incoming call");

    const response = new VoiceResponse();
    const connect = response.connect({ action: `${config.publicUrl}/call-ended` });
    const relay = connect.conversationRelay({
      url: wsUrl(),
      welcomeGreeting: welcomeGreeting(),
      welcomeGreetingInterruptible: "any",
      interruptible: "any",
      language: "en-US",
      ...(config.ttsProvider ? { ttsProvider: config.ttsProvider } : {}),
      ...(config.ttsVoice ? { voice: config.ttsVoice } : {}),
    });
    relay.parameter({ name: "relayToken", value: relayToken(callSid) });

    return reply.type("text/xml").send(response.toString());
  });

  // <Connect action> fires when the relay session ends; hang up cleanly.
  app.post("/call-ended", async (req, reply) => {
    if (!isSignedByTwilio(req)) return reply.code(403).send("Forbidden");
    const body = (req.body ?? {}) as Record<string, string>;
    req.log.info({ callSid: body.CallSid, status: body.SessionStatus, handoff: body.HandoffData }, "Relay session ended");
    const response = new VoiceResponse();
    response.hangup();
    return reply.type("text/xml").send(response.toString());
  });
}
