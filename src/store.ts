import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** Local SQLite store for leads and bookings. Path override: DB_PATH. */
const dbPath = resolve(process.env.DB_PATH || "data/frontdesk.db");
mkdirSync(dirname(dbPath), { recursive: true });
const db = new DatabaseSync(dbPath);

db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS leads (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    call_sid    TEXT,
    name        TEXT NOT NULL,
    phone       TEXT,
    email       TEXT,
    interest    TEXT,
    notes       TEXT,
    status      TEXT NOT NULL DEFAULT 'new'   -- new | booked
  );
  CREATE TABLE IF NOT EXISTS bookings (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    call_sid    TEXT,
    provider    TEXT NOT NULL,                -- calcom | demo
    external_id TEXT,
    start_utc   TEXT NOT NULL,
    end_utc     TEXT NOT NULL,
    name        TEXT NOT NULL,
    phone       TEXT,
    email       TEXT,
    service     TEXT,
    status      TEXT NOT NULL DEFAULT 'confirmed',
    lead_id     INTEGER REFERENCES leads(id)
  );
  CREATE INDEX IF NOT EXISTS bookings_start ON bookings(provider, start_utc);
`);

export interface LeadInput {
  callSid?: string;
  name: string;
  phone?: string;
  email?: string;
  interest?: string;
  notes?: string;
  status?: "new" | "booked";
}

export function insertLead(lead: LeadInput): number {
  const result = db
    .prepare(
      `INSERT INTO leads (call_sid, name, phone, email, interest, notes, status) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      lead.callSid ?? null,
      lead.name,
      lead.phone ?? null,
      lead.email ?? null,
      lead.interest ?? null,
      lead.notes ?? null,
      lead.status ?? "new",
    );
  return Number(result.lastInsertRowid);
}

export function setLeadStatus(id: number, status: "new" | "booked"): void {
  db.prepare(`UPDATE leads SET status = ? WHERE id = ?`).run(status, id);
}

export interface BookingRecord {
  callSid?: string;
  provider: "calcom" | "demo";
  externalId?: string;
  startUtc: string;
  endUtc: string;
  name: string;
  phone?: string;
  email?: string;
  service?: string;
  status?: string;
  leadId?: number;
}

export function insertBooking(b: BookingRecord): number {
  const result = db
    .prepare(
      `INSERT INTO bookings (call_sid, provider, external_id, start_utc, end_utc, name, phone, email, service, status, lead_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      b.callSid ?? null,
      b.provider,
      b.externalId ?? null,
      b.startUtc,
      b.endUtc,
      b.name,
      b.phone ?? null,
      b.email ?? null,
      b.service ?? null,
      b.status ?? "confirmed",
      b.leadId ?? null,
    );
  return Number(result.lastInsertRowid);
}

/** Start times (UTC ISO) of demo-calendar bookings overlapping a window. */
export function demoBookedStarts(fromUtc: string, toUtc: string): Set<string> {
  const rows = db
    .prepare(
      `SELECT start_utc FROM bookings WHERE provider = 'demo' AND status = 'confirmed' AND start_utc >= ? AND start_utc < ?`,
    )
    .all(fromUtc, toUtc) as { start_utc: string }[];
  return new Set(rows.map((r) => r.start_utc));
}

// ---- Outbound reactivation calls (M3) -------------------------------------------------------

db.exec(`
  CREATE TABLE IF NOT EXISTS outbound_calls (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    call_sid      TEXT,
    first_name    TEXT NOT NULL,
    last_name     TEXT,
    phone         TEXT NOT NULL,
    last_service  TEXT,
    last_visit    TEXT,
    notes         TEXT,
    status        TEXT NOT NULL DEFAULT 'queued', -- queued | blocked | failed | Twilio CallStatus values
    answered_by   TEXT,                           -- human | machine_* | fax | unknown
    outcome       TEXT,                           -- set by the agent: rebooked | not_interested | ...
    outcome_notes TEXT,
    error         TEXT,
    duration_sec  INTEGER
  );
  CREATE INDEX IF NOT EXISTS outbound_created ON outbound_calls(created_at);
  CREATE TABLE IF NOT EXISTS do_not_call (
    phone       TEXT PRIMARY KEY,
    created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    source      TEXT
  );
`);

export interface OutboundCall {
  id: number;
  created_at: string;
  call_sid: string | null;
  first_name: string;
  last_name: string | null;
  phone: string;
  last_service: string | null;
  last_visit: string | null;
  notes: string | null;
  status: string;
  answered_by: string | null;
  outcome: string | null;
  outcome_notes: string | null;
  error: string | null;
  duration_sec: number | null;
}

export function insertOutboundCall(c: {
  firstName: string;
  lastName?: string;
  phone: string;
  lastService?: string;
  lastVisit?: string;
  notes?: string;
  status?: string;
  error?: string;
}): number {
  const result = db
    .prepare(
      `INSERT INTO outbound_calls (first_name, last_name, phone, last_service, last_visit, notes, status, error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      c.firstName,
      c.lastName ?? null,
      c.phone,
      c.lastService ?? null,
      c.lastVisit ?? null,
      c.notes ?? null,
      c.status ?? "queued",
      c.error ?? null,
    );
  return Number(result.lastInsertRowid);
}

const OUTBOUND_COLUMNS = new Set(["call_sid", "status", "answered_by", "outcome", "outcome_notes", "error", "duration_sec"]);

export function updateOutboundCall(id: number, fields: Partial<Record<string, string | number | null>>): void {
  const entries = Object.entries(fields).filter(([k, v]) => OUTBOUND_COLUMNS.has(k) && v !== undefined);
  if (!entries.length) return;
  db.prepare(`UPDATE outbound_calls SET ${entries.map(([k]) => `${k} = ?`).join(", ")} WHERE id = ?`).run(
    ...entries.map(([, v]) => v ?? null),
    id,
  );
}

export function getOutboundCall(id: number): OutboundCall | undefined {
  return db.prepare(`SELECT * FROM outbound_calls WHERE id = ?`).get(id) as OutboundCall | undefined;
}

export function recentOutboundCalls(limit = 25): OutboundCall[] {
  return db.prepare(`SELECT * FROM outbound_calls ORDER BY id DESC LIMIT ?`).all(limit) as unknown as OutboundCall[];
}

/** Calls actually handed to Twilio since a UTC ISO time (for the hourly limit). */
export function outboundCallsSince(sinceUtc: string): number {
  const row = db
    .prepare(`SELECT COUNT(*) AS n FROM outbound_calls WHERE created_at >= ? AND call_sid IS NOT NULL`)
    .get(sinceUtc) as { n: number };
  return Number(row.n);
}

export function isDoNotCall(phone: string): boolean {
  return !!db.prepare(`SELECT 1 FROM do_not_call WHERE phone = ?`).get(phone);
}

export function addDoNotCall(phone: string, source: string): void {
  db.prepare(`INSERT OR IGNORE INTO do_not_call (phone, source) VALUES (?, ?)`).run(phone, source);
}

export function removeDoNotCall(phone: string): void {
  db.prepare(`DELETE FROM do_not_call WHERE phone = ?`).run(phone);
}

export function doNotCallList(): { phone: string; created_at: string; source: string | null }[] {
  return db.prepare(`SELECT phone, created_at, source FROM do_not_call ORDER BY created_at DESC`).all() as never;
}
