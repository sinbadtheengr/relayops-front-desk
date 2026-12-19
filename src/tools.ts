import { z } from "zod";
import { calendar, pickSpread, type TimeOfDay } from "./calendar.js";
import { clinic } from "./clinic.js";
import { escapeHtml, sendEmail } from "./email.js";
import { addDoNotCall, insertLead, setLeadStatus, updateOutboundCall, type OutboundCall } from "./store.js";
import { localStampToUtc, spokenDateTime, zonedDate, zonedStamp } from "./time.js";

/** Per-call state the tools can read and update. */
export interface ToolContext {
  callSid: string;
  callerPhone?: string;
  /** Lead row created during this call, so a later booking links to it. */
  leadId?: number;
  /** What the caller said in the current turn. */
  lastCallerSaid?: string;
  /** What the caller heard from the agent in the previous turn (cut short on barge-in). */
  lastAgentSaid?: string;
  /** Set on outbound reactivation calls: the record the call was placed for. */
  outbound?: OutboundCall;
  /** Set once book_consult succeeds on this call. */
  bookedThisCall?: boolean;
  /** A booking was started but not completed: how many more turns to remind the model about it. */
  bookingReminders?: number;
  /** Hang up once the agent's current reply has been spoken. */
  endCallAfterReply?: () => void;
  log: (obj: object, msg: string) => void;
}

interface ToolDef<S extends z.ZodType> {
  name: string;
  description: string;
  schema: S;
  /** Spoken while the tool runs, if the model said nothing first. Omit for instant tools. */
  filler?: string;
  run: (input: z.infer<S>, ctx: ToolContext) => Promise<unknown>;
}

function defineTool<S extends z.ZodType>(def: ToolDef<S>): ToolDef<S> {
  return def;
}

/** Added to every failed result: small models otherwise tend to announce success anyway. */
const NOT_DONE = "This did not happen. Do not tell the caller it did; fix the problem or explain it to them.";

const AFFIRMATIVE = /\b(yes|yeah|yep|yup|correct|right|sure|absolutely|definitely|go ahead|book it|please do|sounds good|perfect|ok|okay)\b/i;
const NEGATIVE = /\b(no|nope|not|wrong|wait|actually|change|hold on)\b/i;
const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/** How many caller turns an unfinished booking is brought up again, so the agent doesn't nag. */
export const BOOKING_REMINDER_TURNS = 3;

const SPOKEN_SYMBOLS: Record<string, string> = { ".": "dot", "_": "underscore", "-": "dash", "+": "plus" };
const DIGITS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];

/** "jlee@example.com" -> "j, l, e, e at example dot com" */
export function spellEmail(address: string): string {
  const [local, domain = ""] = address.toLowerCase().split("@");
  return `${[...local].map((c) => SPOKEN_SYMBOLS[c] ?? c).join(", ")} at ${domain.replace(/\./g, " dot ")}`;
}

/** Did this speech spell the part before the @ one character at a time, and say the domain? */
export function spelledOut(address: string, speech: string): boolean {
  const [local, domain = ""] = address.toLowerCase().split("@");
  const said = speech.toLowerCase();
  const chars = [...local].map((c) => {
    if (/[0-9]/.test(c)) return `(?:${c}|${DIGITS[Number(c)]})`;
    if (c === ".") return "(?:dot|period|point)";
    if (c === "-") return "(?:dash|hyphen)";
    return SPOKEN_SYMBOLS[c] ?? c.replace(/[^a-z0-9]/g, "\\$&");
  });
  const spelled = new RegExp(`(?<![a-z0-9])(?<!(?<![a-z0-9'’])[a-z0-9][^a-z0-9]+)${chars.join("[^a-z0-9]+")}(?![a-z0-9])`);
  const flat = squash(said);
  return spelled.test(said) && (flat.includes(squash(domain)) || flat.includes(squash(domain.replace(/\./g, "dot"))));
}

const HOURS = ["twelve", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven"];
const MINUTES: Record<number, string> = { 15: "fifteen", 30: "thirty", 45: "forty[\\s-]?five" };

/** Did this speech say the appointment's clock time? Accepts "3:30 PM", "three thirty", "3 PM", "noon". */
export function saidTime(stamp: string, speech: string): boolean {
  const [h, m] = stamp.slice(11, 16).split(":").map(Number);
  const hour = `(?:${h % 12 || 12}|${HOURS[h % 12]}${h === 12 && m === 0 ? "|noon" : ""})`;
  const mm = String(m).padStart(2, "0");
  const rest = m === 0
    ? "(?::00)?(?![:\\d])(?!\\s*(?:thirty|fifteen|forty))"
    : `(?::|\\s)?(?:${mm}${MINUTES[m] ? `|${MINUTES[m]}` : ""})\\b`;
  // A bare "3" could be a date or a letter in an email, so a whole hour needs am/pm or similar.
  const suffix = m === 0 && h !== 12 ? "\\s*(?:[ap]\\.?\\s?m\\b|o'?clock|in the (?:morning|afternoon|evening))" : "";
  return new RegExp(`(?<![:\\w])${hour}${rest}${suffix}`, "i").test(speech.replace(/’/g, "'"));
}

/** Does this reply agree, with no sign of a correction? */
export function isPlainYes(reply: string): boolean {
  return AFFIRMATIVE.test(reply) && !NEGATIVE.test(reply);
}

/**
 * The server, not the model, decides whether the caller confirmed a booking: the agent's previous
 * turn must have read back the day, the caller's name and the email letter by letter, and the caller's
 * reply to it must be a plain yes. Models (small local ones especially) set `caller_confirmed` on their own.
 */
export function confirmationProblem(
  input: { start: string; name: string; email?: string },
  ctx: Pick<ToolContext, "lastCallerSaid" | "lastAgentSaid">,
): string | null {
  const start = new Date(input.start);
  if (Number.isNaN(start.getTime())) return null; // the calendar rejects it with a clearer message
  const heard = squash(ctx.lastAgentSaid ?? "");
  const when = spokenDateTime(start, clinic.timeZone);
  const weekday = when.split(",")[0];
  const firstName = input.name.trim().split(/\s+/)[0];
  const missing = [
    !(heard.includes(squash(weekday)) && saidTime(zonedStamp(start, clinic.timeZone), ctx.lastAgentSaid ?? "")) &&
      `the day and time (${when})`,
    !heard.includes(squash(firstName)) && "the caller's name",
    input.email && !spelledOut(input.email, ctx.lastAgentSaid ?? "") && "the email address, letter by letter",
  ].filter(Boolean);
  const reply = ctx.lastCallerSaid ?? "";
  if (missing.length || !isPlainYes(reply)) {
    return (
      `Not confirmed yet. In one short turn, read back ${missing.length ? missing.join(", ") : "the details"}` +
      ", so the caller hears the day, time, name and email together, and ask them to confirm." +
      (input.email ? ` Say the email exactly like this: "${spellEmail(input.email)}".` : "") +
      " Call book_consult again only after they say yes."
    );
  }
  return null;
}

/** "550" -> "five hundred fifty": models misread bare numbers aloud ("fifty-five hundred"). */
export function dollarsInWords(n: number): string {
  const ones = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven",
    "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
  const tens = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
  const under100 = (x: number) => (x < 20 ? ones[x] : tens[Math.floor(x / 10)] + (x % 10 ? `-${ones[x % 10]}` : ""));
  const under1000 = (x: number) =>
    x < 100 ? under100(x) : `${ones[Math.floor(x / 100)]} hundred${x % 100 ? ` ${under100(x % 100)}` : ""}`;
  const whole = Math.round(n);
  if (whole < 1000) return `${under1000(whole)} dollars`;
  const rest = whole % 1000;
  return `${under1000(Math.floor(whole / 1000))} thousand${rest ? ` ${under1000(rest)}` : ""} dollars`;
}

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");
const phone = z.string().min(7).max(20);

/** "J, L, E, E at example dot com" -> "jlee@example.com": models often pass the email as it was spoken. */
export function normalizeSpokenEmail(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  let s = raw.trim().toLowerCase();
  if (s.includes("@") && !/\s/.test(s)) return s;
  s = s
    .replace(/\s+(at)\s+/g, "@")
    .replace(/\s+(dot)\s+/g, ".")
    .replace(/\s+(underscore)\s+/g, "_")
    .replace(/\s+(dash|hyphen)\s+/g, "-")
    .replace(/[\s,]+/g, "");
  return s;
}
const email = z.preprocess(normalizeSpokenEmail, z.email());

const getServices = defineTool({
  name: "get_services",
  description:
    "Look up the clinic's services with starting prices, typical duration and notes. Call this before quoting any price or describing a treatment. Leave query empty to list everything.",
  schema: z.object({
    query: z.string().max(100).optional().describe("Optional keyword, e.g. 'lips', 'laser', 'botox'"),
  }),
  async run({ query }) {
    // Loose keyword match: singularize ("lips" -> "lip") and ignore filler words.
    const stop = new Set(["the", "and", "for", "what", "how", "much", "your", "you", "price", "cost", "about"]);
    const words = (query ?? "")
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length > 2 && !stop.has(w))
      .map((w) => (w.length > 3 && w.endsWith("s") ? w.slice(0, -1) : w));
    const matches = clinic.services.filter((s) => {
      if (!words.length) return true;
      const hay = `${s.id} ${s.name} ${s.category} ${s.notes}`.toLowerCase();
      return words.some((w) => hay.includes(w));
    });
    return {
      consultation: clinic.consult,
      services: (matches.length ? matches : clinic.services).map(({ id, ...rest }) => ({
        ...rest,
        // Say this, not the bare number.
        priceSpoken: `from ${dollarsInWords(rest.priceFrom)} ${rest.priceUnit}`.trim(),
      })),
      matched: matches.length > 0,
      pricingNote: "Prices are starting prices in Canadian dollars before tax; the clinician confirms the exact plan at the consultation.",
    };
  },
});

const checkAvailability = defineTool({
  name: "check_availability",
  description:
    "Find open consultation times. Returns a few options spread across the window, each with a `start` (clinic local time, e.g. 2026-12-15T13:00) to pass to book_consult unchanged and a `spoken` form to say to the caller.",
  filler: "Let me check the calendar.",
  schema: z.object({
    date: isoDate.describe("First day to search, YYYY-MM-DD, in the clinic's local time zone"),
    days: z.number().int().min(1).max(14).default(3).describe("How many days to search, starting at date"),
    time_of_day: z.enum(["morning", "afternoon", "evening", "any"]).default("any"),
  }),
  async run({ date, days, time_of_day }) {
    const today = zonedDate(new Date(), clinic.timeZone);
    const from = date < today ? today : date;
    const slots = await calendar.findSlots({ date: from, days, timeOfDay: time_of_day as TimeOfDay });
    const offered = pickSpread(slots, 5);
    return {
      timeZone: clinic.timeZone,
      searched: { from, days, timeOfDay: time_of_day },
      totalOpen: slots.length,
      // Local wall-clock stamps: models copy these far more reliably than UTC timestamps.
      slots: offered.map((s) => ({ start: zonedStamp(new Date(s.start), clinic.timeZone), spoken: s.spoken })),
      ...(slots.length === 0 ? { hint: "Nothing open in that window. Offer to search later days or another time of day." } : {}),
    };
  },
});

const bookConsult = defineTool({
  name: "book_consult",
  description:
    "Book a consultation at a time returned by check_availability. Only call this after reading the date, time, name and email back to the caller and hearing a clear yes. Sends the confirmation email automatically when an email is given.",
  filler: "One moment while I book that for you.",
  schema: z.object({
    start: z.string().describe("The `start` of the chosen slot from check_availability, unchanged, e.g. 2026-12-15T13:00"),
    service: z.string().min(2).max(200).describe("What the consultation is about, e.g. 'lip filler'"),
    name: z.string().min(2).max(100).describe("Caller's full name"),
    email: email.optional().describe("Caller's email as an address, e.g. jlee@example.com"),
    phone: phone.optional().describe("Best phone number; defaults to the caller ID"),
    notes: z.string().max(500).optional(),
    caller_confirmed: z.literal(true).describe("Must be true: the caller explicitly confirmed these details"),
  }),
  async run(rawInput, ctx) {
    const input = { ...rawInput, start: localStampToUtc(rawInput.start, clinic.timeZone) };
    const unconfirmed = confirmationProblem(input, ctx);
    if (unconfirmed) {
      ctx.log({ tool: "book_consult", caller: ctx.lastCallerSaid }, "Booking held for confirmation");
      ctx.bookingReminders = BOOKING_REMINDER_TURNS;
      return { booked: false, error: unconfirmed, note: NOT_DONE };
    }
    const phoneNumber = input.phone ?? ctx.callerPhone;
    if (!ctx.leadId) {
      ctx.leadId = insertLead({
        callSid: ctx.callSid,
        name: input.name,
        phone: phoneNumber,
        email: input.email,
        interest: input.service,
        notes: input.notes,
        status: "new",
      });
    }
    const result = await calendar.book({
      start: input.start,
      name: input.name,
      email: input.email,
      phone: phoneNumber,
      service: input.service,
      notes: input.notes,
      callSid: ctx.callSid,
      leadId: ctx.leadId,
    });
    if (!result.ok) return { booked: false, error: result.error, note: NOT_DONE };
    setLeadStatus(ctx.leadId, "booked");
    ctx.bookedThisCall = true;
    ctx.bookingReminders = 0;
    ctx.lastAgentSaid = ""; // this read-back is used up; it can't confirm a second booking
    if (ctx.outbound) updateOutboundCall(ctx.outbound.id, { outcome: "rebooked" });

    let email: { sent: boolean; mode?: string } = { sent: false };
    if (input.email) {
      const r = await sendEmail(confirmationEmail(input.email, input.name, result.slot.spoken, input.service));
      email = { sent: r.sent, mode: r.mode };
      ctx.log({ to: input.email, ...r }, "Confirmation email");
    }
    return {
      booked: true,
      when: result.slot.spoken,
      calendar: calendar.kind,
      confirmationEmail: input.email ? (email.sent ? "sent" : "failed") : "no email given",
    };
  },
});

const captureLead = defineTool({
  name: "capture_lead",
  description:
    "Save the caller's details and what they want so the team can follow up. Use when the caller isn't booking now, wants a call back, or asks something you can't answer.",
  schema: z.object({
    name: z.string().min(2).max(100),
    phone: phone.optional().describe("Defaults to the caller ID"),
    email: email.optional(),
    interest: z.string().min(2).max(200).describe("Service or question they're interested in"),
    notes: z.string().max(1000).optional().describe("Anything the team should know, including best time to call back"),
  }),
  async run(input, ctx) {
    const phoneNumber = input.phone ?? ctx.callerPhone;
    ctx.leadId = insertLead({ callSid: ctx.callSid, ...input, phone: phoneNumber, status: "new" });
    ctx.bookingReminders = 0; // the team takes it from here
    const notify = process.env.CLINIC_NOTIFY_EMAIL?.trim();
    if (notify) {
      const lines = [
        `Name: ${input.name}`,
        `Phone: ${phoneNumber ?? "unknown"}`,
        `Email: ${input.email ?? "not given"}`,
        `Interested in: ${input.interest}`,
        `Notes: ${input.notes ?? ""}`,
      ];
      const r = await sendEmail({
        to: notify,
        subject: `New phone lead: ${input.name} (${input.interest})`,
        text: lines.join("\n"),
        html: `<p>${lines.map(escapeHtml).join("<br>")}</p>`,
      });
      ctx.log({ to: notify, ...r }, "Staff lead notification");
    }
    return { saved: true, leadId: ctx.leadId };
  },
});

const OUTCOMES = ["rebooked", "call_back_later", "not_interested", "do_not_call", "wrong_person", "other"] as const;

const recordOutreachOutcome = defineTool({
  name: "record_outreach_outcome",
  description:
    "Outbound reactivation calls only. Record how the call went, once, right before your goodbye. do_not_call adds the number to the do-not-call list. Set end_call to hang up after your goodbye line.",
  schema: z.object({
    outcome: z.enum(OUTCOMES),
    notes: z.string().max(500).optional().describe("Short note for the clinic team, e.g. best time to call back"),
    end_call: z.boolean().default(true),
  }),
  async run({ outcome, notes, end_call }, ctx) {
    if (!ctx.outbound) return { recorded: false, error: "This is an inbound call; there is no outreach to record." };
    if (outcome === "rebooked" && !ctx.bookedThisCall) {
      return {
        recorded: false,
        error: "Nothing has been booked on this call, so the outcome can't be rebooked. Keep helping them, or pick the outcome that fits.",
        note: NOT_DONE,
      };
    }
    updateOutboundCall(ctx.outbound.id, { outcome, outcome_notes: notes ?? null });
    if (outcome === "do_not_call") addDoNotCall(ctx.outbound.phone, `call ${ctx.callSid}`);
    if (end_call) ctx.endCallAfterReply?.();
    return {
      recorded: true,
      ...(end_call ? { next: "Say a short, warm goodbye now. The call hangs up after it." } : {}),
    };
  },
});

export const TOOLS = [getServices, checkAvailability, bookConsult, captureLead, recordOutreachOutcome];
const byName = new Map<string, ToolDef<z.ZodType>>(TOOLS.map((t) => [t.name, t as unknown as ToolDef<z.ZodType>]));

export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

/** Provider-neutral tool specs (JSON Schema generated from the zod schemas). */
export const TOOL_SPECS: ToolSpec[] = TOOLS.map((t) => {
  const { $schema: _ignored, ...parameters } = z.toJSONSchema(t.schema, { io: "input" }) as Record<string, unknown>;
  return { name: t.name, description: t.description, parameters };
});

export function toolFiller(name: string): string | undefined {
  return byName.get(name)?.filler;
}

/** Validate and run one tool call. Never throws: errors become a result the model can act on. */
export async function executeTool(
  name: string,
  rawInput: unknown,
  ctx: ToolContext,
): Promise<{ content: string; isError: boolean }> {
  const tool = byName.get(name);
  if (!tool) return { content: JSON.stringify({ error: `Unknown tool ${name}` }), isError: true };
  const parsed = tool.schema.safeParse(rawInput ?? {});
  if (!parsed.success) {
    const issues = z.prettifyError(parsed.error);
    ctx.log({ tool: name, input: rawInput, issues }, "Tool input rejected");
    return {
      content: JSON.stringify({ error: "Invalid input", issues, note: NOT_DONE }),
      isError: true,
    };
  }
  try {
    const started = Date.now();
    const result = await tool.run(parsed.data, ctx);
    ctx.log({ tool: name, input: parsed.data, ms: Date.now() - started }, "Tool call");
    return { content: JSON.stringify(result), isError: false };
  } catch (err) {
    ctx.log({ tool: name, err: String(err) }, "Tool failed");
    return {
      content: JSON.stringify({
        error: "The system is unavailable right now. Offer to take a message instead.",
        note: NOT_DONE,
      }),
      isError: true,
    };
  }
}

function confirmationEmail(to: string, name: string, when: string, service: string) {
  const first = name.split(/\s+/)[0];
  const policy = clinic.policies.join(" ");
  const text = [
    `Hi ${first},`,
    ``,
    `Your ${clinic.consult.name.toLowerCase()} at ${clinic.name} is booked for ${when} (${clinic.timeZone.replace("_", " ")} time).`,
    `Topic: ${service}`,
    `Where: ${clinic.address}`,
    ``,
    policy,
    ``,
    `To change your appointment, call us${clinic.phone ? ` at ${clinic.phone}` : ""}.`,
    ``,
    `See you soon,`,
    clinic.name,
  ].join("\n");
  const html = `<div style="font-family:system-ui,sans-serif;max-width:520px;line-height:1.5">
<p>Hi ${escapeHtml(first)},</p>
<p>Your <strong>${escapeHtml(clinic.consult.name.toLowerCase())}</strong> at ${escapeHtml(clinic.name)} is booked for
<strong>${escapeHtml(when)}</strong>.</p>
<p>Topic: ${escapeHtml(service)}<br>Where: ${escapeHtml(clinic.address)}</p>
<p style="color:#555">${escapeHtml(policy)}</p>
<p>To change your appointment, call us${clinic.phone ? ` at ${escapeHtml(clinic.phone)}` : ""}.</p>
<p>See you soon,<br>${escapeHtml(clinic.name)}</p></div>`;
  return { to, subject: `Your consultation at ${clinic.name}: ${when}`, text, html };
}
