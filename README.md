# RelayOps Front Desk

An open-source AI phone receptionist for med spas, built on **Twilio Conversation Relay** and **Anthropic Claude**.
Built for the Twilio Voice AI Hackathon (Track 1).

Callers dial a Twilio number, and staff can have it call past clients to invite them back. Twilio handles speech-to-text and text-to-speech, and Claude handles the conversation over a WebSocket, streaming replies token by token. When the caller talks over the agent (barge-in), the agent stops and picks up from what the caller actually heard.

## How it works

```
Caller ──PSTN──► Twilio number ──POST /incoming-call──► TwiML <Connect><ConversationRelay url=wss://…/relay>
                                                                         │
                     Twilio STT/TTS ◄──── WebSocket /relay ────► CallSession ──stream──► Claude (Messages API)
```

- `src/twiml.ts`: the `/incoming-call` webhook. It checks `X-Twilio-Signature` and returns Conversation Relay TwiML with a per-call HMAC token.
- `src/relay.ts`: one `CallSession` per call. Handles `setup`, `prompt` and `interrupt`, keeps the transcript, and forwards tokens.
- `src/agent.ts`: the tool loop for one caller turn: model call, tools, model call, until the model answers.
- `src/providers/`: streaming model calls for Claude (prompt caching, server-side refusal fallback) and Ollama.
- `src/tools.ts`: the agent's tools, with zod schemas that generate the JSON Schema and validate every input.
- `src/calendar.ts`: Cal.com API v2, or a local demo calendar built from the clinic hours.
- `src/store.ts`: SQLite (Node's built-in `node:sqlite`) for leads and bookings. `src/email.ts`: SendGrid, or a dry-run outbox.
- `src/outbound.ts`: the reactivation call page (`/admin`), its safeguards, and the outbound Twilio webhooks.
- `src/prompt.ts` and `config/clinic.json`: the receptionist persona, safety rules, hours and service menu.

### Tools

| Tool | What it does |
|---|---|
| `get_services` | Services, starting prices and durations from `config/clinic.json` |
| `check_availability` | Open consultation times from Cal.com, or the demo calendar |
| `book_consult` | Books a confirmed time, saves the booking and lead, and emails a confirmation |
| `capture_lead` | Saves a call-back request to SQLite and optionally emails staff |
| `record_outreach_outcome` | Outbound calls only: records how the call went, adds the number to the do-not-call list if asked, and hangs up after the goodbye |

Clinic hours and policies are in the system prompt, so the agent never has to guess them.

### Guardrails the server enforces

The model can't be trusted to follow every rule, especially a small local one, so these are checked in code:

- **Booking needs a real yes.** `book_consult` only runs if the agent's previous reply read back the day and time, the caller's name and the email letter by letter, and the caller's answer is a plain yes. Otherwise the tool returns "not confirmed yet" and nothing is booked.
- **No false "you're booked".** If a reply tells the caller they're booked or that a confirmation email was sent, and no booking succeeded on this call, the agent immediately says it misspoke and isn't booked yet. If the caller had just said yes, the model first gets one chance to make the booking for real.
- **Unfinished bookings come back up.** If a booking was started but not completed and the caller changes the subject, the agent is reminded to answer and then return to it, for up to three replies.
- **A split answer is one answer.** If the caller says "yes, that's correct" and speaks again before hearing a reply, both parts count as the answer to the read-back.
- **Failures are explicit.** Every failed or rejected tool result tells the model that nothing happened, and rejected inputs are logged.
- **Inputs are forgiving.** Slots use clinic-local times such as `2026-12-15T13:00`, emails spoken as "j, l, e, e at example dot com" are turned into addresses, and prices come with the words to say.
- **Speech is clean.** Markdown, list dashes and emoji are stripped before text reaches TTS.

### Outbound reactivation calls

Set `ADMIN_PASSWORD`, restart, and open `https://<your-domain>/admin`. Your browser asks for a user name (anything) and the password. Type in one past client: first name, phone, and optionally last service, last visit and a note. Then press **Call now**. Who gets called comes only from what you type here. This repo has no segmentation or scoring logic.

What happens:

1. Before dialing, the server checks the do-not-call list, the allowed number prefixes (`+1` by default), the hourly limit, and the calling window (weekdays 9:00 to 21:30, weekends 10:00 to 18:00, clinic time). These hours follow Canada's telemarketing rules; check which rules apply to you. A blocked attempt is shown on the page with the reason.
2. Twilio dials from `TWILIO_NUMBER` with answering-machine detection.
3. **Voicemail:** a short message asks the client to call back. It names no treatment, since someone else may hear it.
4. **A person answers:** the agent says it's an automated call from the clinic and asks for the client by first name. It mentions their past treatment only after they confirm who they are. Then it offers times and books through the same tools and guardrails as inbound calls.
5. The outcome is recorded: rebooked (set automatically when a booking succeeds), call back later, not interested, wrong person, or do-not-call. A do-not-call answer adds the number to the list. The agent hangs up after its goodbye.

The page refreshes while a call is live and shows each call's status, duration and outcome. The page uses HTTP Basic auth plus a form token, so another website can't make it place calls. Twilio webhooks are signature-checked, and the outbound record id is bound into the relay token.

On a Twilio trial account, outbound calls only reach numbers verified in the Twilio Console, and Twilio plays a trial notice first.

### Barge-in

Conversation Relay stops TTS and sends `interrupt` with `utteranceUntilInterrupt`, which is what the caller heard. The session:

1. Aborts the Claude stream if it is still generating.
2. Leaves earlier history unchanged. An aborted reply is stored as its partial text, and a completed reply is stored exactly as returned.
3. Adds a note to the **next** user turn saying what the caller heard.

Because the transcript is append-only, the prompt cache stays warm and the API's history-editing check on replayed thinking blocks always passes.

A tool that is already running when the caller barges in, such as a booking, still finishes, and its result is recorded. The caller's next words are processed only after that, so every tool call stays paired with its result.

## Run locally

Requirements: Node 22.5 or later (for the built-in SQLite module), a Twilio number, an Anthropic API key, and a free ngrok account.

```powershell
npm install
copy .env.example .env   # then fill in the values
npm run dev
```

The server opens an ngrok tunnel itself (through the `@ngrok/ngrok` package, so no separate install) and prints:

```
Twilio "A call comes in" webhook (HTTP POST):
  https://<your-subdomain>.ngrok-free.app/incoming-call
```

In the Twilio Console, go to **Phone Numbers → your number → Voice Configuration → A call comes in**, choose **Webhook**, paste the URL and select **HTTP POST**. Set `NGROK_DOMAIN` to your free static ngrok domain so the URL never changes between restarts.

### Free local model (Ollama)

To develop without API costs, run [Ollama](https://ollama.com), pull a model and switch providers:

```powershell
ollama pull qwen2.5:7b
```

Then set `LLM_PROVIDER=ollama` in `.env`. The server loads the model into memory at startup, so the first caller doesn't wait for it. Replies from a 7B model are noticeably weaker than Claude's, especially at staying in persona and choosing tools. Use it for development and switch back to Claude for demos.

## Deploy to Cloud Run

The repo includes a [Dockerfile](Dockerfile), so the server runs on Google Cloud Run without ngrok. Cloud Run keeps each call's WebSocket open for up to an hour. Setup scaled to zero, as below, usually stays within Cloud Run's free tier for demo traffic. A Google Cloud billing account is still required, and Claude usage is billed by Anthropic.

Requirements: the [gcloud CLI](https://cloud.google.com/sdk/docs/install), a Google Cloud project with billing linked, and the same Twilio and Anthropic credentials as for running locally.

**1. Set your project and region, and enable the services.** Pick a region close to your callers.

```powershell
$PROJECT = "your-project-id"
$REGION = "northamerica-northeast2"
gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com secretmanager.googleapis.com --project=$PROJECT
```

**2. Store the secrets in Secret Manager.** Create `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `ANTHROPIC_API_KEY` and, for the reactivation call page, `ADMIN_PASSWORD`. Either use **Security → Secret Manager** in the Cloud Console, or run this once per secret and paste the value when prompted (it isn't saved in your shell history):

```powershell
Read-Host "Value" -MaskInput | gcloud secrets create TWILIO_AUTH_TOKEN --project=$PROJECT --replication-policy=automatic --data-file=-
```

`Read-Host -MaskInput` needs PowerShell 7. Then let the Cloud Run service account read the secrets:

```powershell
$NUMBER = gcloud projects describe $PROJECT --format="value(projectNumber)"
gcloud projects add-iam-policy-binding $PROJECT --member="serviceAccount:$NUMBER-compute@developer.gserviceaccount.com" --role=roles/secretmanager.secretAccessor --condition=None
```

**3. Deploy.** Twilio signs each webhook against the public URL, so the server needs its own address in `PUBLIC_URL`. A Cloud Run service URL has the form `https://SERVICE-PROJECTNUMBER.REGION.run.app`, which you can set before the first deploy:

```powershell
$URL = "https://relayops-front-desk-$NUMBER.$REGION.run.app"
gcloud run deploy relayops-front-desk --project=$PROJECT --region=$REGION --source=. --allow-unauthenticated --min-instances=0 --max-instances=1 --timeout=3600 --session-affinity --memory=512Mi --set-env-vars="PUBLIC_URL=$URL,LLM_PROVIDER=anthropic,TWILIO_NUMBER=+15555550100" --set-secrets="TWILIO_ACCOUNT_SID=TWILIO_ACCOUNT_SID:latest,TWILIO_AUTH_TOKEN=TWILIO_AUTH_TOKEN:latest,ANTHROPIC_API_KEY=ANTHROPIC_API_KEY:latest,ADMIN_PASSWORD=ADMIN_PASSWORD:latest"
```

Replace `+15555550100` with your Twilio number. Add any other settings from [Configuration](#configuration) to `--set-env-vars`, or as secrets for keys such as `SENDGRID_API_KEY`. Check that the URL the deploy prints matches `$URL`, then open `$URL/health`.

**4. Point Twilio at it.** In the Twilio Console, set your number's **A call comes in** webhook to `$URL/incoming-call` with **HTTP POST**.

Things to know about this setup:

- **Cold starts.** With `--min-instances=0`, no instance runs while the service is idle, so nothing is billed then. The first call after a quiet spell waits a second or two while an instance starts, well within the time Twilio waits for the webhook. For a period when every call must answer instantly, such as judging, `--min-instances=1` keeps one instance running, which is billed around the clock.
- **One instance.** `--max-instances=1` is required: the SQLite database and each call's state live inside the instance.
- **Data doesn't survive restarts.** Cloud Run's disk is temporary, so the demo calendar, leads and outbound call records reset whenever the instance restarts or scales to zero. Use Cal.com for bookings that must persist.
- **Use Claude here.** Set `LLM_PROVIDER=anthropic`. Ollama would need a separate server of its own with enough memory for the model, which is not part of this setup.
- **Budget alerts.** To be warned before spending anything unexpected, create one under **Billing → Budgets & alerts**.

To deploy a new version, run the `gcloud run deploy` command again.

## Configuration

See [.env.example](.env.example). Notable settings:

| Var | Default | Notes |
|---|---|---|
| `LLM_PROVIDER` | `anthropic` | `anthropic` for Claude, or `ollama` for a free local model |
| `OLLAMA_MODEL` | `qwen2.5:7b` | Any model you have pulled. Pick one with tool support for M2 |
| `OLLAMA_THINK` | (unset) | `false` turns thinking off on thinking models such as `qwen3:8b` (faster replies); leave unset for models without thinking |
| `OLLAMA_URL` | `http://127.0.0.1:11434` | Where Ollama is listening |
| `AGENT_MODEL` | `claude-opus-5-5` | Any Claude model id |
| `AGENT_EFFORT` | `low` | Lower values reply faster; raise this if replies need more reasoning |
| `CLINIC_CONFIG` | `config/clinic.json` | Clinic name, hours, policies, service menu and `speechHints` (words for speech recognition to expect) |
| `CALCOM_API_KEY` / `CALCOM_EVENT_TYPE_ID` | unset | Use Cal.com for availability and bookings. Unset means the local demo calendar |
| `SENDGRID_API_KEY` / `EMAIL_FROM` | unset | Send confirmation emails. Unset means they're written to `data/outbox/` |
| `CLINIC_NOTIFY_EMAIL` | unset | Staff address for new-lead notifications |
| `ADMIN_PASSWORD` | unset | Turns on the `/admin` reactivation call page. Use a long random value |
| `OUTBOUND_ALLOWED_PREFIXES` | `+1` | Comma-separated number prefixes outbound calls may go to |
| `OUTBOUND_MAX_PER_HOUR` | `20` | Limit on outbound calls handed to Twilio per hour |
| `OUTBOUND_IGNORE_CALLING_HOURS` | `false` | `true` skips the calling-hours window. Testing only |
| `TTS_PROVIDER` / `TTS_VOICE` | Twilio defaults | Passed to `<ConversationRelay>` |
| `VALIDATE_TWILIO_SIGNATURE` | `true` | Keep this on whenever the server is reachable from the internet |

## Roadmap

- [x] M1: inbound calls, streaming Claude, barge-in
- [x] M2: tools (services and pricing from JSON config, Cal.com availability and booking, SQLite lead capture, email confirmation)
- [x] M3: outbound reactivation call triggered from a hosted page

## License

MIT, see [LICENSE](LICENSE).
