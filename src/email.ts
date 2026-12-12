import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Transactional email. Sends through Twilio SendGrid when SENDGRID_API_KEY and EMAIL_FROM are
 * set; otherwise writes the message to data/outbox/ (dry run) so development needs no account.
 */

export interface Email {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export interface EmailResult {
  sent: boolean;
  mode: "sendgrid" | "dry-run";
  detail?: string;
}

const outbox = resolve(process.env.EMAIL_OUTBOX_DIR || "data/outbox");

export async function sendEmail(email: Email): Promise<EmailResult> {
  const apiKey = process.env.SENDGRID_API_KEY?.trim();
  const from = process.env.EMAIL_FROM?.trim();

  if (!apiKey || !from) {
    mkdirSync(outbox, { recursive: true });
    const file = resolve(outbox, `${new Date().toISOString().replace(/[:.]/g, "-")}.html`);
    writeFileSync(
      file,
      `<!-- To: ${escapeHtml(email.to)} | Subject: ${escapeHtml(email.subject)} -->\n${email.html}`,
      "utf8",
    );
    return { sent: true, mode: "dry-run", detail: file };
  }

  const res = await fetch("https://api.sendgrid.com/v3/mail/send", {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({
      personalizations: [{ to: [{ email: email.to }] }],
      from: { email: from, name: process.env.EMAIL_FROM_NAME || undefined },
      subject: email.subject,
      content: [
        { type: "text/plain", value: email.text },
        { type: "text/html", value: email.html },
      ],
    }),
  });
  if (res.status === 202) return { sent: true, mode: "sendgrid" };
  return { sent: false, mode: "sendgrid", detail: `SendGrid ${res.status}: ${(await res.text()).slice(0, 300)}` };
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}
