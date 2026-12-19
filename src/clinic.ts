import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";

const HoursSchema = z.tuple([z.string().regex(/^\d{2}:\d{2}$/), z.string().regex(/^\d{2}:\d{2}$/)]).nullable();

const ClinicSchema = z.object({
  name: z.string(),
  timeZone: z.string().default("America/Toronto"),
  address: z.string(),
  phone: z.string().optional(),
  email: z.string().optional(),
  hours: z.object({
    monday: HoursSchema,
    tuesday: HoursSchema,
    wednesday: HoursSchema,
    thursday: HoursSchema,
    friday: HoursSchema,
    saturday: HoursSchema,
    sunday: HoursSchema,
  }),
  consult: z.object({
    name: z.string(),
    durationMinutes: z.number().int().positive(),
    price: z.number().nonnegative(),
    description: z.string(),
  }),
  policies: z.array(z.string()).default([]),
  /** Words callers are likely to say, passed to speech recognition (brand and treatment names). */
  speechHints: z.array(z.string()).default([]),
  services: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      category: z.string(),
      priceFrom: z.number().nonnegative(),
      priceUnit: z.string(),
      typicalTotal: z.string().optional(),
      durationMinutes: z.number().int().positive(),
      notes: z.string(),
    }),
  ),
});

export type Clinic = z.infer<typeof ClinicSchema>;
export type Weekday = keyof Clinic["hours"];
export const WEEKDAYS: Weekday[] = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

/** Clinic facts and service menu. Path override: CLINIC_CONFIG. */
export const clinic: Clinic = ClinicSchema.parse(
  JSON.parse(readFileSync(resolve(process.env.CLINIC_CONFIG || "config/clinic.json"), "utf8")),
);

/** Comma-separated `hints` for Conversation Relay's speech recognition. */
export function speechHints(): string {
  const phrases = [clinic.name, ...(clinic.speechHints.length ? clinic.speechHints : clinic.services.map((s) => s.name))];
  return [...new Set(phrases.map((p) => p.replace(/,/g, " ").replace(/\s+/g, " ").trim()).filter(Boolean))].join(", ");
}

function to12h(hhmm: string): string {
  const [h, m] = hhmm.split(":").map(Number);
  const suffix = h >= 12 ? "PM" : "AM";
  const h12 = h % 12 || 12;
  return m ? `${h12}:${String(m).padStart(2, "0")} ${suffix}` : `${h12} ${suffix}`;
}

/** Opening hours as one line per day, for the system prompt. */
export function hoursText(): string {
  const order: Weekday[] = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
  return order
    .map((d) => {
      const h = clinic.hours[d];
      const day = d[0].toUpperCase() + d.slice(1);
      return h ? `${day}: ${to12h(h[0])} to ${to12h(h[1])}` : `${day}: closed`;
    })
    .join("; ");
}
