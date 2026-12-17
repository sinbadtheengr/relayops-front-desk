import type { FastifyInstance } from "fastify";
import { config } from "./config.js";
import { clinic } from "./clinic.js";
import { escapeHtml as e } from "./email.js";

const REPO_URL = "https://github.com/sinbadtheengr/relayops-front-desk";

/** "+13652993195" -> "+1 (365) 299-3195"; other formats are shown as given. */
function displayPhone(phone: string): string {
  const m = phone.match(/^\+1(\d{3})(\d{3})(\d{4})$/);
  return m ? `+1 (${m[1]}) ${m[2]}-${m[3]}` : phone;
}

function landingPage(): string {
  const number = config.twilioNumber;
  const callBlock = number
    ? `<a class="number" href="tel:${e(number)}">${e(displayPhone(number))}</a>`
    : `<p class="muted">No phone number is configured on this server (set TWILIO_NUMBER).</p>`;
  const adminItem = config.adminPassword
    ? `<li><strong>Get a call back.</strong> The <a href="/admin">reactivation call page</a> places an outbound call to a past client. It's password-protected.</li>`
    : "";

  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>RelayOps Front Desk</title>
<style>
  :root { color-scheme: light dark; --fg: #1d1d1f; --muted: #6e6e73; --bg: #fbfbfd; --card: #fff; --line: #e3e3e8; --accent: #0b6e4f; }
  @media (prefers-color-scheme: dark) { :root { --fg: #f2f2f4; --muted: #a1a1a6; --bg: #121214; --card: #1c1c1f; --line: #2e2e33; --accent: #4cc79a; } }
  * { box-sizing: border-box; }
  body { margin: 0; font: 16px/1.55 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: var(--fg); background: var(--bg); }
  main { max-width: 680px; margin: 0 auto; padding: 48px 20px 64px; }
  h1 { font-size: 2rem; line-height: 1.2; margin: 0 0 8px; }
  h2 { font-size: 1.1rem; margin: 32px 0 8px; }
  .lede { color: var(--muted); margin: 0 0 28px; font-size: 1.05rem; }
  .card { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 20px 22px; }
  .number { display: inline-block; font-size: 1.9rem; font-weight: 650; color: var(--accent); text-decoration: none; letter-spacing: .01em; margin: 4px 0 6px; }
  .muted { color: var(--muted); }
  ul { padding-left: 1.2em; margin: 8px 0 0; }
  li { margin: 6px 0; }
  a { color: var(--accent); }
  footer { margin-top: 40px; padding-top: 16px; border-top: 1px solid var(--line); font-size: .9rem; }
</style></head>
<body><main>
  <h1>RelayOps Front Desk</h1>
  <p class="lede">An AI phone receptionist for a med spa. It answers calls, quotes prices, books consultations and calls past clients back to rebook, built on Twilio Conversation Relay and Claude.</p>

  <div class="card">
    <div class="muted">Call the demo line</div>
    ${callBlock}
    <div class="muted">You'll reach the virtual front desk of ${e(clinic.name)}, a fictional Toronto clinic. Standard calling rates apply.</div>
  </div>

  <h2>Things to try</h2>
  <ul>
    <li><strong>Ask about prices.</strong> "How much is lip filler?" or "What does Botox cost?" Prices come from the clinic's service menu.</li>
    <li><strong>Ask about the clinic.</strong> Opening hours, the cancellation policy, or what a consultation involves.</li>
    <li><strong>Book a free consultation.</strong> It offers open times, reads the details back, and books only after you say yes.</li>
    <li><strong>Interrupt it.</strong> Start talking while it's speaking and it stops to listen.</li>
    ${adminItem}
  </ul>

  <h2>How it works</h2>
  <p>Twilio Conversation Relay handles the phone call, speech recognition and voice. The server streams each reply from Claude over a WebSocket as it's written, so the caller hears it right away. Claude uses tools to look up services, check the calendar, book consultations and save leads, and the server double-checks bookings before they go through.</p>

  <p class="muted">This is a demo: bookings go into a demo calendar that resets from time to time, and confirmation emails aren't sent.</p>

  <footer class="muted">Open source under the MIT license. <a href="${REPO_URL}">Source code on GitHub</a></footer>
</main></body></html>`;
}

export function registerLandingRoute(app: FastifyInstance): void {
  app.get("/", async (_req, reply) => reply.type("text/html; charset=utf-8").send(landingPage()));
}
