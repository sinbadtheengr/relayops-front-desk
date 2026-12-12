# RelayOps Front Desk

An open-source AI phone receptionist for med spas, built on **Twilio Conversation Relay** and **Anthropic Claude**.
Built for the Twilio Voice AI Hackathon (Track 1).

Callers dial a Twilio number. Twilio handles speech-to-text and text-to-speech, and Claude handles the conversation over a WebSocket, streaming replies token by token. When the caller talks over the agent (barge-in), the agent stops and picks up from what the caller actually heard.

## How it works

```
Caller ──PSTN──► Twilio number ──POST /incoming-call──► TwiML <Connect><ConversationRelay url=wss://…/relay>
                                                                         │
                     Twilio STT/TTS ◄──── WebSocket /relay ────► CallSession ──stream──► Claude (Messages API)
```

- `src/twiml.ts`: the `/incoming-call` webhook. It checks `X-Twilio-Signature` and returns Conversation Relay TwiML with a per-call HMAC token.
- `src/relay.ts`: one `CallSession` per call. Handles `setup`, `prompt` and `interrupt`, keeps the transcript, and forwards tokens.
- `src/llm.ts`: the streaming Claude turn (abortable on barge-in), with prompt caching and server-side refusal fallback.
- `src/prompt.ts`: the receptionist persona and safety rules.

### Barge-in

Conversation Relay stops TTS and sends `interrupt` with `utteranceUntilInterrupt`, which is what the caller heard. The session:

1. Aborts the Claude stream if it is still generating.
2. Leaves earlier history unchanged. An aborted reply is stored as its partial text, and a completed reply is stored exactly as returned.
3. Adds a note to the **next** user turn saying what the caller heard.

Because the transcript is append-only, the prompt cache stays warm and the API's history-editing check on replayed thinking blocks always passes.

## Run locally

Requirements: Node 20 or later, a Twilio number, an Anthropic API key, and a free ngrok account.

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

## Configuration

See [.env.example](.env.example). Notable settings:

| Var | Default | Notes |
|---|---|---|
| `LLM_PROVIDER` | `anthropic` | `anthropic` for Claude, or `ollama` for a free local model |
| `OLLAMA_MODEL` | `qwen2.5:7b` | Any model you have pulled. Pick one with tool support for M2 |
| `OLLAMA_URL` | `http://127.0.0.1:11434` | Where Ollama is listening |
| `AGENT_MODEL` | `claude-opus-5-5` | Any Claude model id |
| `AGENT_EFFORT` | `low` | Lower values reply faster; raise this if replies need more reasoning |
| `BUSINESS_NAME` | `Lumière Aesthetics` | Used in the greeting and persona |
| `TTS_PROVIDER` / `TTS_VOICE` | Twilio defaults | Passed to `<ConversationRelay>` |
| `VALIDATE_TWILIO_SIGNATURE` | `true` | Keep this on whenever the server is reachable from the internet |

## Roadmap

- [x] M1: inbound calls, streaming Claude, barge-in
- [ ] M2: tools (services and pricing from JSON config, Cal.com availability and booking, SQLite lead capture, email confirmation)
- [ ] M3: outbound reactivation call triggered from a hosted page

## License

MIT
