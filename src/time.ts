/** Time-zone helpers built on Intl, so there's no date library dependency. */

function partsIn(date: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    weekday: "long",
  }).formatToParts(date);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return {
    year: Number(get("year")),
    month: Number(get("month")),
    day: Number(get("day")),
    hour: Number(get("hour")),
    minute: Number(get("minute")),
    second: Number(get("second")),
    weekday: get("weekday").toLowerCase(),
  };
}

function offsetMs(date: Date, timeZone: string): number {
  const p = partsIn(date, timeZone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(date.getTime() / 1000) * 1000;
}

/** Wall-clock date ("YYYY-MM-DD") and time ("HH:MM") in a zone, as a UTC Date. DST-safe. */
export function zonedToUtc(date: string, time: string, timeZone: string): Date {
  const [y, mo, d] = date.split("-").map(Number);
  const [h, mi] = time.split(":").map(Number);
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  let utc = guess - offsetMs(new Date(guess), timeZone);
  utc = guess - offsetMs(new Date(utc), timeZone); // second pass settles DST transitions
  return new Date(utc);
}

/** Calendar date in a zone, as "YYYY-MM-DD". */
export function zonedDate(date: Date, timeZone: string): string {
  const p = partsIn(date, timeZone);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

export function zonedWeekday(date: string, timeZone: string): string {
  return partsIn(zonedToUtc(date, "12:00", timeZone), timeZone).weekday;
}

/** Local wall-clock stamp in a zone, "YYYY-MM-DDTHH:MM" (no offset). */
export function zonedStamp(date: Date, timeZone: string): string {
  const p = partsIn(date, timeZone);
  return `${zonedDate(date, timeZone)}T${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`;
}

/** "2026-12-15T13:00" in the zone -> UTC ISO. Strings with Z or an offset are returned as they are. */
export function localStampToUtc(stamp: string, timeZone: string): string {
  const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::00)?$/.exec(stamp.trim());
  return m ? zonedToUtc(m[1], m[2], timeZone).toISOString() : stamp;
}

export function zonedHour(date: Date, timeZone: string): number {
  return partsIn(date, timeZone).hour;
}

export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return t.toISOString().slice(0, 10);
}

/** "Tuesday, December 15 at 2:30 PM" — how a receptionist would say it. */
export function spokenDateTime(date: Date, timeZone: string): string {
  const day = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "long", month: "long", day: "numeric" }).format(date);
  const time = new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "2-digit" })
    .format(date)
    .replace(":00", "");
  return `${day} at ${time}`;
}
