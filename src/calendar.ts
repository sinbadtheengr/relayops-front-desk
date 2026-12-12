import { clinic, type Weekday } from "./clinic.js";
import { demoBookedStarts, insertBooking } from "./store.js";
import { addDays, spokenDateTime, zonedDate, zonedHour, zonedToUtc, zonedWeekday } from "./time.js";

export interface Slot {
  /** Exact UTC start, ISO 8601. The model passes this back to book_consult unchanged. */
  start: string;
  end: string;
  spoken: string;
}

export type TimeOfDay = "morning" | "afternoon" | "evening" | "any";

export interface SlotQuery {
  /** First day to search, "YYYY-MM-DD" in the clinic's time zone. */
  date: string;
  days: number;
  timeOfDay: TimeOfDay;
}

export interface BookingRequest {
  start: string;
  name: string;
  email?: string;
  phone?: string;
  service: string;
  notes?: string;
  callSid?: string;
  leadId?: number;
}

export type BookingResult =
  | { ok: true; bookingId: number; externalId?: string; slot: Slot }
  | { ok: false; error: string };

export interface Calendar {
  readonly kind: "calcom" | "demo";
  findSlots(q: SlotQuery): Promise<Slot[]>;
  book(req: BookingRequest): Promise<BookingResult>;
}

const tz = clinic.timeZone;
const consultMs = clinic.consult.durationMinutes * 60_000;
/** Don't offer anything sooner than this, so staff can prepare. */
const MIN_LEAD_MS = 2 * 60 * 60_000;

function matchesTimeOfDay(start: Date, tod: TimeOfDay): boolean {
  if (tod === "any") return true;
  const h = zonedHour(start, tz);
  if (tod === "morning") return h < 12;
  if (tod === "afternoon") return h >= 12 && h < 17;
  return h >= 17;
}

function toSlot(start: Date): Slot {
  return {
    start: start.toISOString(),
    end: new Date(start.getTime() + consultMs).toISOString(),
    spoken: spokenDateTime(start, tz),
  };
}

/** A caller can only take in a few options; offer up to `max`, spread across the window. */
export function pickSpread<T>(items: T[], max = 5): T[] {
  if (items.length <= max) return items;
  const step = (items.length - 1) / (max - 1);
  return Array.from({ length: max }, (_, i) => items[Math.round(i * step)]);
}

/** Local calendar from the clinic's opening hours, with bookings stored in SQLite. */
class DemoCalendar implements Calendar {
  readonly kind = "demo" as const;

  private allSlots(q: SlotQuery): Date[] {
    const out: Date[] = [];
    const earliest = Date.now() + MIN_LEAD_MS;
    for (let i = 0; i < q.days; i++) {
      const day = addDays(q.date, i);
      const hours = clinic.hours[zonedWeekday(day, tz) as Weekday];
      if (!hours) continue;
      const open = zonedToUtc(day, hours[0], tz).getTime();
      const close = zonedToUtc(day, hours[1], tz).getTime();
      for (let t = open; t + consultMs <= close; t += consultMs) {
        if (t >= earliest) out.push(new Date(t));
      }
    }
    return out;
  }

  async findSlots(q: SlotQuery): Promise<Slot[]> {
    const candidates = this.allSlots(q).filter((d) => matchesTimeOfDay(d, q.timeOfDay));
    if (!candidates.length) return [];
    const booked = demoBookedStarts(
      candidates[0].toISOString(),
      new Date(candidates.at(-1)!.getTime() + 1).toISOString(),
    );
    return candidates.filter((d) => !booked.has(d.toISOString())).map(toSlot);
  }

  async book(req: BookingRequest): Promise<BookingResult> {
    const start = new Date(req.start);
    if (Number.isNaN(start.getTime())) return { ok: false, error: "Invalid start time." };
    const day = zonedDate(start, tz);
    const open = await this.findSlots({ date: day, days: 1, timeOfDay: "any" });
    const slot = open.find((s) => s.start === start.toISOString());
    if (!slot) {
      return {
        ok: false,
        error:
          "That start isn't one of the open slots. Pass a `start` exactly as check_availability returned it, or check availability again. Don't tell the caller the time was taken.",
      };
    }
    const bookingId = insertBooking({
      callSid: req.callSid,
      provider: "demo",
      startUtc: slot.start,
      endUtc: slot.end,
      name: req.name,
      phone: req.phone,
      email: req.email,
      service: req.service,
      leadId: req.leadId,
    });
    return { ok: true, bookingId, slot };
  }
}

/** Cal.com API v2. https://cal.com/docs/api-reference/v2 */
class CalcomCalendar implements Calendar {
  readonly kind = "calcom" as const;
  private base = (process.env.CALCOM_API_URL || "https://api.cal.com").replace(/\/+$/, "");
  private apiKey = process.env.CALCOM_API_KEY!.trim();
  private eventTypeId = Number(process.env.CALCOM_EVENT_TYPE_ID);
  private bookingsVersion = process.env.CALCOM_BOOKINGS_API_VERSION || "2026-02-25";

  async findSlots(q: SlotQuery): Promise<Slot[]> {
    const start = zonedToUtc(q.date, "00:00", tz);
    const end = zonedToUtc(addDays(q.date, q.days), "00:00", tz);
    const url = new URL(`${this.base}/v2/slots`);
    url.searchParams.set("eventTypeId", String(this.eventTypeId));
    url.searchParams.set("start", start.toISOString());
    url.searchParams.set("end", end.toISOString());
    url.searchParams.set("timeZone", tz);

    const res = await fetch(url, {
      headers: { authorization: `Bearer ${this.apiKey}`, "cal-api-version": "2024-09-04" },
    });
    const body = (await res.json().catch(() => null)) as { status?: string; data?: Record<string, unknown[]> } | null;
    if (!res.ok || body?.status !== "success" || !body.data) {
      throw new Error(`Cal.com slots ${res.status}: ${JSON.stringify(body)?.slice(0, 300)}`);
    }
    const earliest = Date.now() + MIN_LEAD_MS;
    return Object.values(body.data)
      .flat()
      .map((s) => new Date(typeof s === "string" ? s : (s as { start: string }).start))
      .filter((d) => !Number.isNaN(d.getTime()) && d.getTime() >= earliest && matchesTimeOfDay(d, q.timeOfDay))
      .sort((a, b) => a.getTime() - b.getTime())
      .map(toSlot);
  }

  async book(req: BookingRequest): Promise<BookingResult> {
    const start = new Date(req.start);
    if (Number.isNaN(start.getTime())) return { ok: false, error: "Invalid start time." };
    const res = await fetch(`${this.base}/v2/bookings`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.apiKey}`,
        "cal-api-version": this.bookingsVersion,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        start: start.toISOString(),
        eventTypeId: this.eventTypeId,
        attendee: {
          name: req.name,
          timeZone: tz,
          language: "en",
          ...(req.email ? { email: req.email } : {}),
          ...(req.phone ? { phoneNumber: req.phone } : {}),
        },
        metadata: {
          source: "relayops-front-desk",
          service: req.service.slice(0, 500),
          ...(req.callSid ? { callSid: req.callSid } : {}),
          ...(req.notes ? { notes: req.notes.slice(0, 500) } : {}),
        },
      }),
    });
    const body = (await res.json().catch(() => null)) as
      | { status?: string; data?: { id?: number; uid?: string; status?: string }; error?: { message?: string } }
      | null;
    if (!res.ok || body?.status !== "success" || !body.data) {
      const reason = body?.error?.message ?? JSON.stringify(body)?.slice(0, 300);
      return { ok: false, error: `The calendar rejected the booking: ${reason}` };
    }
    const slot = toSlot(start);
    const bookingId = insertBooking({
      callSid: req.callSid,
      provider: "calcom",
      externalId: body.data.uid ?? String(body.data.id ?? ""),
      startUtc: slot.start,
      endUtc: slot.end,
      name: req.name,
      phone: req.phone,
      email: req.email,
      service: req.service,
      status: body.data.status === "accepted" ? "confirmed" : (body.data.status ?? "confirmed"),
      leadId: req.leadId,
    });
    return { ok: true, bookingId, externalId: body.data.uid, slot };
  }
}

export const calendar: Calendar =
  process.env.CALCOM_API_KEY?.trim() && process.env.CALCOM_EVENT_TYPE_ID?.trim()
    ? new CalcomCalendar()
    : new DemoCalendar();
