# Grok Desk Bot

A home desk robot and kitchen screen driven by [Grok Bot](https://grok.com) over MCP.

Grok Bot is the assistant I talk to. This repo is the body: a Cloudflare Worker with one Durable Object that exposes MCP tools and a WebSocket hub for the displays. A small animated face on the desk follows the conversation. A kitchen iPad shows short notices, lists, timers and a shared board of updates from the assistant.

It is a personal project I use at home, published as a cleaned-up copy so people can see how it works. It is not a hosted service. Current version: **1.16.1**.

## What it does

- **Workshop face** (`/face`): an animated face with states (idle, listening, thinking, responding, done, needs approval, error) and a few expressions. It follows each assistant turn.
- **Kitchen dashboard** (`/family`): clock, weather, a shared board with one tile per bot, lists, schedules, pictures and timers. During a voice call it becomes a full-screen conversation face.
- **MCP tools** the assistant calls: `robot_event`, `robot_notify`, `robot_show`, `robot_board`, `robot_timer`, `robot_kitchen_settings`, `robot_status`. (`office_event` is kept as a no-op so older bot calls don't fail.)
- **Optional extras**: Home Assistant hooks (`/api/last-reply`, `/api/health`, `/api/face-state`), text-to-speech through Home Assistant Cloud on `/tts`, a browser wake word, and a webhook that forwards spoken questions to a Grok Bot routine.

## How it uses Grok

Grok Bot holds the conversation and decides what to do. On a turn it can:

1. Call `robot_event` so the desk face shows thinking, then done, with a short caption and an expression.
2. Call `robot_notify`, `robot_show`, `robot_timer` or `robot_board` to put something on the workshop face or the kitchen screen.

The Worker doesn't call Grok's API. It only receives those MCP tool calls and updates the displays. Grok Bot reaches it through a custom MCP connector pointed at `https://<your-host>/mcp` with a bearer token.

## Architecture

```
Grok Bot (MCP connector) --HTTPS Bearer--> Worker /mcp ---RPC---> Desk Durable Object (SQLite, alarms)
Browser / ESP32 displays --WSS + hello---> Worker /display -----> same Durable Object (hibernating sockets)
```

The Durable Object holds display state, a short event history, the kitchen board, timers and a 45 s idle watchdog. Secrets are Worker secrets, never source files. Endpoints fail closed if a required secret is missing. Details are in [docs/reference.md](docs/reference.md).

## Repo layout

```
cloud/
  src/                 Worker, Desk Durable Object, MCP tool schemas, TTS and weather helpers
  face/                workshop browser face (bundled into src/face-assets.ts by npm run build:face)
  family/              kitchen dashboard page
  scripts/             face/wake build scripts, wake-model fetch script
  test/                vitest tests (Workers pool) and Node tests
  wrangler.example.toml  config with placeholders
  .dev.vars.example      local secrets template
docs/reference.md      routes, MCP tools, display protocol, limits
```

## Run it

You need Node 20+ and a free Cloudflare account.

```
cd cloud
npm ci
npm test
```

Local dev:

```
cp wrangler.example.toml wrangler.toml     # edit the placeholders
cp .dev.vars.example .dev.vars             # replace every value (openssl rand -hex 32)
npm run dev                                # wrangler dev on 127.0.0.1:8787
```

Open `http://127.0.0.1:8787/face`, enter the host and your `FACE_TOKEN`.

Deploy:

```
npx wrangler login
npm run fetch:wake-models                  # optional: wake word models, see below (deploy skips the wake word without them)
npm run deploy
npx wrangler secret put MCP_TOKEN          # also DEVICE_TOKENS, FACE_TOKEN, FAMILY_FACE_TOKEN
curl -s https://<your-host>/healthz
```

Every secret must be different and at least 32 characters. Then add a custom MCP connector in Grok pointing at `https://<your-host>/mcp` with `Authorization: Bearer <MCP_TOKEN>`, and call `robot_status` to check it.

### Wake word (optional)

The browser wake word uses three openWakeWord models. They are not in this repo. `npm run fetch:wake-models` downloads them with checksums, and `npm run build:wake` copies the runtime next to them. The pretrained models are licensed CC BY-NC-SA 4.0 by their authors (non-commercial), separate from this repo's MIT license. Without them the Worker still works, and the two wake-word tests skip.

## Status and limits

- Personal, in-home use: one owner, shared bearer tokens, no per-user accounts.
- `sender` on a notification is a label each bot sets for itself, not authentication.
- Locations, hostnames and tokens in the code and config are placeholders. Set your own.

## License

MIT, see [LICENSE](LICENSE).
