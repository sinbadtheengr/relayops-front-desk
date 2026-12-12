import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import twilio from "twilio";
import { z } from "zod";
import { clinic } from "./clinic.js";
import { config } from "./config.js";
import { escapeHtml } from "./email.js";
import { outboundGreeting, voicemailText } from "./prompt.js";
import {
  addDoNotCall,
  doNotCallList,
  getOutboundCall,
  insertOutboundCall,
  isDoNotCall,
  outboundCallsSince,
  recentOutboundCalls,
  removeDoNotCall,
  updateOutboundCall,
  type OutboundCall,
} from "./store.js";
import { isSignedByTwilio, relayTwiml } from "./twiml.js";

/**
 * M3: outbound reactivation calls.
 *
 * Staff type in a past client (name, number, last service) on a password-protected page and press
 * "Call now". The target comes only from what is typed: there is no segmentation or scoring here.
 * Twilio dials with answering-machine detection; a machine gets a short voicemail, a person gets
 * the agent in outbound mode (see the prompt), which records the outcome before hanging up.
 */

const { VoiceResponse } = twilio.twiml;
let client: ReturnType<typeof twilio> | null = null;
const twilioClient = () => (client ??= twilio(config.twilioAccountSid, config.twilioAuthToken));

// ---- Guards ----------------------------------------------------------------------------------

/** "416 555 0123" / "(416) 555-0123" / "14165550123" -> "+14165550123". Null if not a phone number. */
export function normalizePhone(raw: string): string | null {
  const trimmed = raw.trim();
  const digits = trimmed.replace(/\D/g, "");
  let e164: string;
  if (trimmed.startsWith("+")) e164 = `+${digits}`;
  else if (digits.length === 10) e164 = `+1${digits}`;
  else if (digits.length === 11 && digits.startsWith("1")) e164 = `+${digits}`;
  else return null;
  return /^\+\d{8,15}$/.test(e164) ? e164 : null;
}

/**
 * Calling window in the clinic's time zone, modelled on Canada's telemarketing rules
 * (weekdays 9:00 to 21:30, weekends 10:00 to 18:00). Check the rules that apply to you.
 */
export function withinCallingHours(now = new Date()): boolean {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: clinic.timeZone,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const minutes = Number(get("hour")) * 60 + Number(get("minute"));
  const weekend = get("weekday") === "Sat" || get("weekday") === "Sun";
  return weekend ? minutes >= 10 * 60 && minutes < 18 * 60 : minutes >= 9 * 60 && minutes < 21 * 60 + 30;
}

/** Why a call may not be placed right now, or null if it may. */
export function blockReason(phone: string, now = new Date()): string | null {
  if (!config.twilioNumber) return "TWILIO_NUMBER is not set, so there is no number to call from.";
  if (!config.publicUrl) return "The server has no public URL yet, so Twilio could not reach it.";
  if (!config.outboundAllowedPrefixes.some((p) => phone.startsWith(p))) {
    return `Calls are limited to numbers starting with ${config.outboundAllowedPrefixes.join(" or ")} (OUTBOUND_ALLOWED_PREFIXES).`;
  }
  if (isDoNotCall(phone)) return "This number is on the do-not-call list.";
  if (!config.outboundIgnoreCallingHours && !withinCallingHours(now)) {
    return "Outside calling hours (weekdays 9:00 to 21:30, weekends 10:00 to 18:00, clinic time).";
  }
  const hourAgo = new Date(now.getTime() - 3600_000).toISOString();
  if (outboundCallsSince(hourAgo) >= config.outboundMaxPerHour) {
    return `Hourly limit of ${config.outboundMaxPerHour} calls reached (OUTBOUND_MAX_PER_HOUR).`;
  }
  return null;
}

// ---- Admin auth ------------------------------------------------------------------------------

const digest = (s: string) => createHash("sha256").update(s).digest();

/** HTTP Basic auth against ADMIN_PASSWORD (any user name). Sends the 401/404 itself on failure. */
function requireAdmin(req: FastifyRequest, reply: FastifyReply): boolean {
  if (!config.adminPassword) {
    reply.code(404).send("Not found. Set ADMIN_PASSWORD to enable the call page.");
    return false;
  }
  const header = req.headers.authorization ?? "";
  const decoded = header.startsWith("Basic ") ? Buffer.from(header.slice(6), "base64").toString() : "";
  const password = decoded.includes(":") ? decoded.slice(decoded.indexOf(":") + 1) : "";
  if (password && timingSafeEqual(digest(password), digest(config.adminPassword))) return true;
  reply.code(401).header("www-authenticate", 'Basic realm="RelayOps Front Desk", charset="UTF-8"').send("Sign in required");
  return false;
}

/** Form token: browsers send Basic credentials on cross-site posts too, so forms must prove they came from our page. */
const csrfToken = () => createHmac("sha256", config.adminPassword).update("relayops-admin-form").digest("hex");

function validCsrf(body: Record<string, string>): boolean {
  const given = Buffer.from(body.csrf ?? "");
  const expected = Buffer.from(csrfToken());
  return given.length === expected.length && timingSafeEqual(given, expected);
}

// ---- Placing the call ------------------------------------------------------------------------

const CallForm = z.object({
  firstName: z.string().trim().min(1).max(50),
  lastName: z.string().trim().max(50).optional(),
  phone: z.string().trim().min(1).max(25),
  lastService: z.string().trim().max(100).optional(),
  lastVisit: z.string().trim().max(30).optional(),
  notes: z.string().trim().max(300).optional(),
});

const blank = (v?: string) => (v ? v : undefined);

/** Validate, check the guards, record the attempt and hand it to Twilio. Returns the record id. */
export async function placeReactivationCall(input: z.input<typeof CallForm>, log: FastifyRequest["log"]): Promise<number> {
  const form = CallForm.parse(input);
  const phone = normalizePhone(form.phone);
  const base = {
    firstName: form.firstName,
    lastName: blank(form.lastName),
    phone: phone ?? form.phone,
    lastService: blank(form.lastService),
    lastVisit: blank(form.lastVisit),
    notes: blank(form.notes),
  };
  const blocked = phone ? blockReason(phone) : "That doesn't look like a phone number.";
  if (blocked) {
    const id = insertOutboundCall({ ...base, status: "blocked", error: blocked });
    log.warn({ outboundId: id, reason: blocked }, "Outbound call blocked");
    return id;
  }

  const id = insertOutboundCall(base);
  try {
    const call = await twilioClient().calls.create({
      to: phone!,
      from: config.twilioNumber,
      url: `${config.publicUrl}/outbound-call?oc=${id}`,
      method: "POST",
      statusCallback: `${config.publicUrl}/outbound-status?oc=${id}`,
      statusCallbackMethod: "POST",
      statusCallbackEvent: ["initiated", "ringing", "answered", "completed"],
      // Wait for the end of a voicemail greeting so our message lands after the beep.
      machineDetection: "DetectMessageEnd",
      machineDetectionTimeout: 30,
    });
    updateOutboundCall(id, { call_sid: call.sid, status: call.status ?? "queued" });
    log.info({ outboundId: id, callSid: call.sid }, "Outbound call placed");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    updateOutboundCall(id, { status: "failed", error: message.slice(0, 300) });
    log.error({ outboundId: id, err: message }, "Outbound call failed to start");
  }
  return id;
}

// ---- Page ------------------------------------------------------------------------------------

const FINAL = new Set(["completed", "busy", "no-answer", "failed", "canceled", "blocked"]);

function statusText(c: OutboundCall): string {
  if (c.status === "blocked") return "Not placed";
  if (c.status === "failed") return "Failed";
  if (c.answered_by?.startsWith("machine") || c.answered_by === "fax") return c.status === "completed" ? "Voicemail left" : "Voicemail";
  return c.status.replace("-", " ");
}

function page(calls: OutboundCall[], notice?: OutboundCall): string {
  const e = escapeHtml;
  const live = calls.some((c) => !FINAL.has(c.status));
  const csrf = csrfToken();
  const services = clinic.services.map((s) => `<option value="${e(s.name)}">`).join("");
  const rows = calls
    .map(
      (c) => `<tr>
        <td>${e(new Date(c.created_at).toLocaleString("en-CA", { timeZone: clinic.timeZone, dateStyle: "medium", timeStyle: "short" }))}</td>
        <td>${e(`${c.first_name} ${c.last_name ?? ""}`.trim())}</td>
        <td>${e(c.phone)}</td>
        <td>${e(c.last_service ?? "")}</td>
        <td>${e(statusText(c))}${c.duration_sec ? ` <span class="muted">(${c.duration_sec}s)</span>` : ""}</td>
        <td>${e((c.outcome ?? "").replaceAll("_", " "))}${c.outcome_notes ? `<div class="muted">${e(c.outcome_notes)}</div>` : ""}${c.error ? `<div class="err">${e(c.error)}</div>` : ""}</td>
      </tr>`,
    )
    .join("");
  const dnc = doNotCallList()
    .map(
      (d) => `<li>${e(d.phone)} <span class="muted">${e(d.source ?? "")}</span>
        <form method="post" action="/admin/dnc/remove" class="inline"><input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="phone" value="${e(d.phone)}"><button class="link">remove</button></form></li>`,
    )
    .join("");
  const banner = notice
    ? notice.status === "blocked" || notice.status === "failed"
      ? `<p class="banner bad">Call to ${e(notice.first_name)} not placed: ${e(notice.error ?? "unknown error")}</p>`
      : `<p class="banner good">Calling ${e(notice.first_name)} at ${e(notice.phone)}. This page refreshes while the call is live.</p>`
    : "";
  const hoursNote = config.outboundIgnoreCallingHours
    ? `<p class="banner bad">Calling-hours check is off (OUTBOUND_IGNORE_CALLING_HOURS). Use for testing only.</p>`
    : withinCallingHours()
      ? ""
      : `<p class="banner bad">It's outside calling hours right now, so calls won't be placed.</p>`;

  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
${live ? '<meta http-equiv="refresh" content="5">' : ""}
<title>Reactivation calls · ${e(clinic.name)}</title>
<style>
  :root { color-scheme: light dark; --line: #8884; --muted: #888; }
  body { font: 15px/1.45 system-ui, sans-serif; max-width: 980px; margin: 2rem auto; padding: 0 1rem; }
  h1 { font-size: 1.4rem; margin: 0 0 .25rem; } h2 { font-size: 1.05rem; margin: 2rem 0 .5rem; }
  .muted { color: var(--muted); font-size: .85em; } .err { color: #c0392b; font-size: .85em; }
  form.call { display: grid; grid-template-columns: repeat(auto-fill, minmax(200px, 1fr)); gap: .75rem; padding: 1rem; border: 1px solid var(--line); border-radius: 10px; }
  label { display: flex; flex-direction: column; gap: .25rem; font-size: .85rem; }
  input { font: inherit; padding: .45rem .55rem; border: 1px solid var(--line); border-radius: 6px; background: transparent; color: inherit; }
  button.primary { font: inherit; font-weight: 600; padding: .6rem 1rem; border: 0; border-radius: 8px; background: #1f6feb; color: #fff; cursor: pointer; align-self: end; }
  button.link { font: inherit; font-size: .85em; border: 0; background: none; color: #1f6feb; cursor: pointer; padding: 0; }
  form.inline { display: inline; }
  table { width: 100%; border-collapse: collapse; } th, td { text-align: left; padding: .45rem .5rem; border-bottom: 1px solid var(--line); vertical-align: top; }
  th { font-size: .8rem; color: var(--muted); font-weight: 600; }
  .banner { padding: .6rem .8rem; border-radius: 8px; } .good { background: #2ea04322; } .bad { background: #c0392b22; }
</style></head><body>
<h1>Reactivation calls</h1>
<p class="muted">${e(clinic.name)} · The assistant calls one past client, says it's an automated call, checks it's speaking to the right person, and offers to rebook. Voicemail never names a treatment.</p>
${banner}${hoursNote}
<form class="call" method="post" action="/admin/call">
  <input type="hidden" name="csrf" value="${csrf}">
  <label>First name<input name="firstName" required maxlength="50" autocomplete="off"></label>
  <label>Last name<input name="lastName" maxlength="50" autocomplete="off"></label>
  <label>Phone<input name="phone" required maxlength="25" placeholder="416 555 0123" autocomplete="off"></label>
  <label>Last service<input name="lastService" list="services" maxlength="100" autocomplete="off"></label>
  <label>Last visit<input name="lastVisit" maxlength="30" placeholder="e.g. June 2026" autocomplete="off"></label>
  <label>Note for the assistant<input name="notes" maxlength="300" placeholder="optional" autocomplete="off"></label>
  <button class="primary" type="submit">Call now</button>
  <datalist id="services">${services}</datalist>
</form>
<h2>Recent calls</h2>
${calls.length ? `<table><thead><tr><th>When</th><th>Client</th><th>Phone</th><th>Last service</th><th>Call</th><th>Outcome</th></tr></thead><tbody>${rows}</tbody></table>` : '<p class="muted">No calls yet.</p>'}
<h2>Do-not-call list</h2>
${dnc ? `<ul>${dnc}</ul>` : '<p class="muted">Empty. Numbers are added when a client asks not to be called, or here:</p>'}
<form method="post" action="/admin/dnc/add"><input type="hidden" name="csrf" value="${csrf}"><input name="phone" placeholder="Phone" maxlength="25" required> <button class="link">Add to do-not-call</button></form>
</body></html>`;
}

// ---- Routes ----------------------------------------------------------------------------------

export function registerOutboundRoutes(app: FastifyInstance) {
  app.get("/admin", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const id = Number((req.query as Record<string, string>).id);
    const notice = Number.isInteger(id) && id > 0 ? getOutboundCall(id) : undefined;
    return reply
      .type("text/html")
      .header("cache-control", "no-store")
      .header("x-frame-options", "DENY")
      .send(page(recentOutboundCalls(), notice));
  });

  app.post("/admin/call", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const body = (req.body ?? {}) as Record<string, string>;
    if (!validCsrf(body)) return reply.code(403).send("Form expired. Reload the page and try again.");
    const parsed = CallForm.safeParse(body);
    if (!parsed.success) return reply.code(400).send("First name and phone are required.");
    const id = await placeReactivationCall(parsed.data, req.log);
    return reply.redirect(`/admin?id=${id}`, 303);
  });

  app.post("/admin/dnc/add", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const body = (req.body ?? {}) as Record<string, string>;
    if (!validCsrf(body)) return reply.code(403).send("Form expired. Reload the page and try again.");
    const phone = normalizePhone(body.phone ?? "");
    if (phone) addDoNotCall(phone, "added on the call page");
    return reply.redirect("/admin", 303);
  });

  app.post("/admin/dnc/remove", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const body = (req.body ?? {}) as Record<string, string>;
    if (!validCsrf(body)) return reply.code(403).send("Form expired. Reload the page and try again.");
    if (body.phone) removeDoNotCall(body.phone);
    return reply.redirect("/admin", 303);
  });

  // Twilio fetches this when the callee picks up (after answering-machine detection).
  app.post("/outbound-call", async (req, reply) => {
    if (!isSignedByTwilio(req)) {
      req.log.warn("Rejected /outbound-call: invalid X-Twilio-Signature");
      return reply.code(403).send("Forbidden");
    }
    const body = (req.body ?? {}) as Record<string, string>;
    const record = getOutboundCall(Number((req.query as Record<string, string>).oc));
    const response = new VoiceResponse();
    if (!record) {
      req.log.warn({ callSid: body.CallSid }, "Outbound webhook for unknown record; hanging up");
      response.hangup();
      return reply.type("text/xml").send(response.toString());
    }

    const answeredBy = body.AnsweredBy ?? "";
    updateOutboundCall(record.id, { answered_by: answeredBy || null, call_sid: body.CallSid ?? record.call_sid });
    req.log.info({ outboundId: record.id, callSid: body.CallSid, answeredBy }, "Outbound call answered");

    if (answeredBy.startsWith("machine") || answeredBy === "fax") {
      if (answeredBy !== "fax") response.say({ language: "en-US" }, voicemailText(record));
      response.hangup();
      updateOutboundCall(record.id, { outcome: answeredBy === "fax" ? "other" : "voicemail" });
      return reply.type("text/xml").send(response.toString());
    }
    return reply.type("text/xml").send(relayTwiml(body.CallSid ?? "", outboundGreeting(record), record.id));
  });

  app.post("/outbound-status", async (req, reply) => {
    if (!isSignedByTwilio(req)) return reply.code(403).send("Forbidden");
    const body = (req.body ?? {}) as Record<string, string>;
    const id = Number((req.query as Record<string, string>).oc);
    if (getOutboundCall(id)) {
      updateOutboundCall(id, {
        status: body.CallStatus || undefined,
        duration_sec: body.CallDuration ? Number(body.CallDuration) : undefined,
        answered_by: body.AnsweredBy || undefined,
      });
    }
    req.log.info({ outboundId: id, status: body.CallStatus, duration: body.CallDuration }, "Outbound call status");
    return reply.code(204).send();
  });
}
