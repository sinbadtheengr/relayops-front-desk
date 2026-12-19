import { createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import twilio from "twilio";
import { speechHints } from "./clinic.js";
import { config, wsUrl } from "./config.js";
import { welcomeGreeting } from "./prompt.js";

const { VoiceResponse } = twilio.twiml;

/**
 * Per-call token passed to Conversation Relay as a <Parameter> and checked in the WebSocket
 * "setup" message, so only sessions started by our own signed webhook can open a relay socket.
 */
export function relayToken(callSid: string, outboundId = ""): string {
  // The outbound call id is bound into the token so a session can't be pointed at another record.
  return createHmac("sha256", config.twilioAuthToken).update(`relay:${callSid}:${outboundId}`).digest("hex");
}

export function verifyRelayToken(callSid: string, token: unknown, outboundId = ""): boolean {
  if (typeof token !== "string") return false;
  const expected = Buffer.from(relayToken(callSid, outboundId));
  const given = Buffer.from(token);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

export function isSignedByTwilio(req: FastifyRequest): boolean {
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

/** TwiML that hands the call to Conversation Relay. */
export function relayTwiml(callSid: string, greeting: string, outboundId?: number): string {
  const response = new VoiceResponse();
  const connect = response.connect({ action: `${config.publicUrl}/call-ended` });
  const relay = connect.conversationRelay({
    url: wsUrl(),
    welcomeGreeting: greeting,
    welcomeGreetingInterruptible: "any",
    interruptible: "any",
    language: "en-US",
    hints: speechHints(),
    ...(config.ttsProvider ? { ttsProvider: config.ttsProvider } : {}),
    ...(config.ttsVoice ? { voice: config.ttsVoice } : {}),
  });
  const id = outboundId ? String(outboundId) : "";
  relay.parameter({ name: "relayToken", value: relayToken(callSid, id) });
  if (id) relay.parameter({ name: "outboundId", value: id });
  return response.toString();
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

    return reply.type("text/xml").send(relayTwiml(callSid, welcomeGreeting()));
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
