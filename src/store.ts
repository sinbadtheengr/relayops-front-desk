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
