# Grok Desk Bot reference

Technical reference for the Worker in `cloud/`. See the top-level README for setup.

## Routes
Every other path returns 404.

| Path | What it does |
|---|---|
| `POST /mcp` | MCP Streamable HTTP, stateless JSON. Needs `Authorization: Bearer <MCP_TOKEN>`. Returns 401 without it, and 503 if the secret is not set. |
| `GET /display` | WebSocket upgrade only. The Origin header, if present, must match the host. |
| `GET /api/last-reply?since=<ms>` | For Home Assistant: the latest Grok Bot spoken reply, `{done, reply, ts, ends_with_question, spoken}`. `done` is true once the reply text arrived after `since`; `spoken` (1.6.5) is true once a face reports it finished saying the reply out loud, or 60 s after the reply if no face reports (muted or offline). Optional `Prefer: wait=N` header (1.6.6; seconds, max 25): the request is held until the reply is done **and** spoken (or the 60 s fallback, or N runs out), so Home Assistant learns it the moment it happens instead of polling. At most 8 requests are held at once; extra ones answer immediately. Needs `Authorization: Bearer <HA_READ_TOKEN>` (read-only: MCP, face and device tokens get 401, and HA_READ_TOKEN works nowhere else). Returns 503 if the secret is unset or reuses another secret. |
| `GET /api/health` | For Home Assistant's chain alerts (1.6.7): `{version, displays: [{device_id, role, fw, connected_for_s, local_voice, local_voice_ms, local_voice_checked_s_ago}], last_reply_s_ago, last_spoken_s_ago, last_spoken_via}`. `local_voice` is `ok`/`down` from the face's own report (its local voice URL answered or not) or `unknown` if it never reported (no local voice URL, or just connected). `last_spoken_via` is `face`, `fallback` (60 s passed with no report) or `pending`. No message text. Same auth as `/api/last-reply` (`Bearer <HA_READ_TOKEN>`, GET only). |
| `POST /api/face-state` | For Home Assistant or any other voice bridge. Needs `Authorization: Bearer <HA_STATE_TOKEN>` (every other token gets 401, and HA_STATE_TOKEN works nowhere else). Body `{state, target?, bot?, you?, reply?}`. `state` is `listening` \| `processing` \| `thinking` \| `speaking` \| `your_turn` \| `confused` \| `idle`, plus `wake` when `target` is `kitchen` / `family` / `all`. Default `target` is `main` (workshop `face_state` frames only). `target: "kitchen"` drives the kitchen iPad conversation face (`convo` frames, optional live captions). Returns `{ok, state, displays}` (and `target` when not `main`); 400 for anything else, 429 over 10/s (burst 20). Returns 503 if the secret is unset, shorter than 32 chars, or equal to any other secret. |
| `POST /api/office-event` | Same payload as the MCP `office_event` tool. Needs `Authorization: Bearer <MCP_TOKEN>`. 1.10.0: accepted as a no-op (success after the same input checks and 2/s rate limit). Nothing is stored. The 3D `/office` page was removed. |
| MCP `office_event` | Kept so existing bot calls still succeed. Same `{bot, state, with?, note?}` checks as before (`talking` needs `with`; `with` is refused otherwise). Returns success; does not change the face or store office state. |
| `GET /healthz` | Returns `{ok, version}`. Contains no state and no secrets. |
| `GET /face` (+ `app.js`, `engine.js`, `audio.js`, `wake.js`, `face.css`) | The workshop browser face (480×320). Set `FACE_ENABLED="false"` to turn it off and make it 404. |
| `GET /family` (+ `app.js`, `family.css`, `convo-state.js`) | Family kitchen dashboard: clock, weather for the configured location, talk to Family, recent asks, and a shared bot board that any of the owner’s bots can post to. Saying “hey grok” (via the Echo/Mac bridge) switches the page to a full-screen conversation face; it returns to the dashboard a few seconds after the call ends. Settings live in `gdb.family.face.v1`. Auth is `FAMILY_FACE_TOKEN` only (hello `fw` must start with `family-face`). |
| `GET /family/weather` | Cached forecast for the location in `WEATHER_*` (`°F`, today’s high and low) fetched by the Worker from Open-Meteo so the page CSP can stay `'self'`. |

## Family mode (v1.14.0)

A kitchen iPad can open `/family` as a family dashboard without seeing workshop bot traffic. The animated face appears only during a voice call, never on the idle dashboard.

- **Page:** `https://desk.example.com/family`. Its own `/family/*` assets (`data-family="true"`), plus `/face/engine.js` for the conversation-only face. A large clock and today’s date, current weather plus high/low for the configured location (`WEATHER_PLACE`), a tap-to-talk mic and text box, a shared bot board (one tile per sender), a Recent asks list, and placeholders for Calendar and Grocery List. The screen switches to a warm dark theme at night. During a voice call the page becomes a full-screen face with captions; `robot_show` and alert overlays still appear on top. Settings are stored in `gdb.family.face.v1` (not the workshop key). A one-time `?token=…` is saved to local storage and then stripped from the address bar, so an already-set-up iPad does not need to be set up again.
- **Token:** `FAMILY_FACE_TOKEN` (wrangler secret). It authenticates `/display` hello, `/ask`, and `/tts` for the family lane only. It cannot open a workshop face or an ESP32 device.
- **Webhook:** family transcripts go to `FAMILY_WEBHOOK_URL` with `FAMILY_WEBHOOK_KEY` (source `grok-desk-bot-family`). Until those secrets are set, `/ask` returns 503 and the dashboard says "Family isn’t connected yet." Workshop `/ask` is unchanged (`GROKBOT_WEBHOOK_URL` / `GROKBOT_WEBHOOK_KEY`).
- **Isolation:** family displays only receive cards and state from sender `Family`, a card with `target: "kitchen"` / `"family"` / `"all"`, or a card targeted at their `device_id`. Family cards never appear on workshop faces unless `target` is `"all"`. Chat, history, pinned cards, show panels, the bot board, and Home Assistant `face_state` are also split by lane. Kitchen `convo` frames (from `target: "kitchen"` on `/api/face-state` or `robot_event`) go only to the family lane. The Family chat / Recent asks list only includes Family Q&A and spoken kitchen replies (`speak: true`); other bots’ board tiles and silent cards stay out of that list.
- **Office:** the 3D `/office` page was removed in 1.10.0. The `office_event` MCP tool and `POST /api/office-event` still accept calls and return success so existing bots do not error.

## Live face states (Home Assistant)
Home Assistant's voice pipeline can drive the face directly with `POST /api/face-state`:

| state | face |
|---|---|
| `listening` | eyes pop open, look up, brightness pulse (also used for the face's own mic) |
| `processing` | focused squint, steady gaze |
| `thinking` | eyes drift up and to the side, animated dots |
| `speaking` | the existing talk animation |
| `your_turn` | eyebrows up, expectant, small `?` |
| `confused` | a small tilt and shrug (~1.6 s), then back to idle |
| `idle` | the normal resting behaviour (breathing, glances, blinks) |

- **Latency:** the Worker validates the body and makes one RPC to the Desk object, which sends one pre-built
  `face_state` frame to every connected display. There's no storage write and no `seq`, so a hibernation wake can't
  leave `seq` behind a display.
- **Precedence on the face:**
  - While Grok Bot is speaking a reply, the reply wins. A live state that arrives during the reply is shown when it ends.
  - Cards show over the face as usual.
  - A newer non-idle `robot_event` state replaces the live state. Otherwise the live state is shown instead of the desk state.
- **Timeout:** with no new state within 60 s, the face returns to idle. A face that reconnects inside that window gets
  the live state in its snapshot (`confused` is a one-shot and is never replayed).
- **Secret:** `HA_STATE_TOKEN` is separate from `HA_READ_TOKEN`. Every other route refuses it, even if another secret
  was mistakenly set to the same value. In that case `/api/face-state` returns 503 and the other route returns 401
  for that value (fail closed), so always generate a fresh value.

Home Assistant example (`configuration.yaml`; keep the token in `secrets.yaml`):
```yaml
rest_command:
  desk_face_state:
    url: https://desk.example.com/api/face-state
    method: POST
    headers:
      authorization: !secret desk_face_state_bearer   # "Bearer <HA_STATE_TOKEN>"
    content_type: application/json
    payload: '{"state": "{{ state }}"}'
    timeout: 3
```

## MCP tools
- **`robot_event`** `{event_id, state, origin?, expression?, detail?, request_id?, sender?}`
  - Moves the robot between states: thinking, responding, done, error, idle and so on.
  - An `origin: "robot"` claim is downgraded to `unknown` (reason `origin_downgraded`).
- **`robot_notify`** `{event_id, title ≤40, body ≤140, duration_ms 500–10000, sender?, urgent?, target?, device_id?, pin?}`
  - `target`: `"main"` (default, workshop), `"kitchen"` (alias `"family"`, kitchen iPad), or `"all"`. Use `"kitchen"` when the owner asks to put something on the kitchen screen or iPad. `speak: true` on a kitchen notify is added to the family chat and read aloud unless muted.
  - `pin: true` with a kitchen (or `all`) target also updates this sender’s tile on the kitchen bot board. The tile is not added to the Family chat. Workshop-only notifies ignore `pin`.
  - `urgent` (or a `!` title prefix, or approval wording) pins the card until it is dismissed (12 h max). The result has `urgent` and `pinned` (the count).
  - For things the owner should glance at: approvals waiting, new orders, alerts.
  - Returns `queued`, `queue_position` (0 means shown now), `seq` (null while queued) and `dropped_oldest` (only when it pushed one out).
  - Shows a card on the displays.
  - Text is stripped of control, bidi and zero-width characters, then capped by code point.
  - Duplicate `event_id`s are ignored.
- **`robot_show`** `{event_id, title ≤40, kind: list|schedule|image, items? or url?, duration_ms 5000–120000, sender?, speak?, target?, pin?}`
  - A large panel on the kitchen displays. `list` takes up to 20 short strings; `schedule` takes up to 20 `{time, label}`; `image` takes an `https` URL.
  - Always also sends a plain `notify` fallback (title + short summary, `show_fallback: true`) so clients that only handle notify still show something.
  - Default target is `"kitchen"`. The panel stays up for `duration_ms` (default 30 s) or until dismissed.
  - `pin: true` also updates this sender’s kitchen bot-board tile (not added to the Family chat).
- **`robot_board`** `{event_id, sender, title?, body? ≤140, items? (up to 8 short strings), priority?: normal|alert, clear?}`
  - Posts or updates a tile on the kitchen bot board. `sender` is required; one tile per bot. `title` is required unless `clear: true`.
  - `priority: "alert"` also flashes a visual overlay on the kitchen screen. Board posts are never added to the Family chat.
  - Tiles fade after 12 h and drop after 48 h. Re-sending the same `event_id` is idempotent.
- **`robot_status`**: current state, `pinned` (urgent cards, oldest first), `history` (last 10, newest first), `sender`, `last_event` (includes `sender`), `notify_on_screen`, `notify_queued`, `board` (kitchen tiles, newest first), seq, connected displays, `voice: "disabled"`, and watchdog time remaining.
- **`robot_speak` has been removed.** A tool that always failed would only cost the agent turns. Point routine instructions at `robot_notify` instead.
- All schemas are strict, so unknown keys are rejected.

## Architecture choices
- **MCP SDK (stateless `WebStandardStreamableHTTPServerTransport`) rather than `McpAgent`.**
  - McpAgent creates one Durable Object per session and writes session storage.
  - Our tools are stateless calls to a single Desk DO, so sessions only add requests, storage writes and failure modes on the free plan.
  - Each request gets a fresh server and uses the `@cfworker/json-schema` validator, because ajv's code generation is blocked in Workers.
- **One Desk Durable Object, SQLite-backed** (migration `new_sqlite_classes`). It holds:
  - the ported state machine: serialized transitions, stale/generation rejection, a bounded dedupe (256 entries, 10 min), and seq numbers;
  - the 45 s idle watchdog, run with DO alarms;
  - a snapshot sent to each display on hello.
  - All state is one JSON value, so each change costs one row write.
- **WebSocket Hibernation API.**
  - Per-socket auth lives in `serializeAttachment`.
  - `{"type":"ping"}` is answered with `{"type":"pong"}` by `setWebSocketAutoResponse`. That does not wake the DO and is not billed as duration.
- **Display auth.**
  - **ESP32:** `DEVICE_TOKENS`, a JSON Worker secret `{"<device_id>":"<token ≥32 chars>"}`.
  - **Face:** its own `FACE_TOKEN` secret and role.
  - Tokens are sent in the first-message `hello`, never in the URL.
  - Why a secret rather than KV: there are only a few devices, secrets are encrypted at rest, it needs no KV reads, and revoking a token takes effect on the next deploy with no KV eventual-consistency window.
  - All token checks use SHA-256 plus `crypto.subtle.timingSafeEqual`.
- **Displays are display-only.** Inbound messages are limited to `hello`, `ack` and `ping`.
  - Each connection is rate-limited to 5 msg/s with a burst of 20, and closed after 20 dropped messages.
  - Frames are capped at 2 KB, the DO accepts at most 24 sockets, and there is one socket per device_id (a newer connection replaces the old one with code 4409).
- **Logging.** Logs are structured JSON. Keys that look like secrets are dropped and known secret values are redacted. Invocation logs are off.

## Sender styles
The desk resolves the style, so displays never need a lookup table. Every message carries:

`"sender": {"name": "Shop Ops", "monogram": "SO", "color": "#F5A524", "known": true}`

| Sender | Mono | Color |
|---|---|---|
| Grok Bot | G | #7EF9FF |
| Shop Ops | SO | #F5A524 |
| Customer Care | CC | #3DD68C |
| Growth | Gr | #B48CFF |
| Store Manager | SM | #FF8A65 |
| Planner | P | #E5E7EB |
| Chef | C | #FDBA74 |
| Family | F | #F9A8D4 |

- Known names match case-insensitively; `"shop ops"` is shown as `Shop Ops`.
- **Unknown senders** get a stable color (FNV-1a hash of the lowercased name, mapped to HSL hue at 70% saturation and 68% lightness) and initials: the first letters of the first two words, or the first two letters of a single word.
- To add a style, edit `SENDER_STYLES` in `src/senders.ts`.

## Display protocol (1.2.0 summary)
- **Display → desk:**
  - `hello` (first message);
  - `ack {seq}`;
  - `ping`;
  - `dismiss {event_id}`, accepted only after hello and subject to the same per-connection rate limit. Unknown or already-dismissed ids are ignored.
  - `spoken {event_id}` (1.6.5), sent by a face after it finished saying a `speak:true` reply out loud (not when muted or with voice off). Accepted only after hello; only a report for the latest Grok Bot reply counts, and the first one wins. It sets `spoken` in `GET /api/last-reply`.
  - `health {local_voice: ok|down, ms}` (1.6.7), sent by a face with a local voice URL after each local clip (real or a tiny idle check every 3 min) and again after each reconnect. Accepted only after hello; kept on that socket only. It feeds `GET /api/health`.
- **Desk → display:**
  - `snapshot`: state fields, plus `notify` (the normal card on screen, with `remaining_ms`) or null, `notify_queued`, `pinned[]` (oldest first), `history[]` (20, newest first) and `heartbeat`.
  - `state`.
  - `notify`: `{event_id, urgent, title, body, duration_ms (null when urgent), sender|null, received_at, queued | pinned}`.
  - `dismissed`: `{event_id, reason: dismissed|expired|overflow, by (device_id or null), pinned}` (the remaining count).
  - `face_state`: `{state, ts}` (ms). A live expression from `POST /api/face-state` with the default workshop target. It's not sequenced and not
    acked; apply it on arrival. The snapshot also carries `face_state: {state, remaining_ms} | null`. Displays
    return to idle after 60 s with no newer state. Workshop only.
  - `convo` (1.14.0, family lane only): `{state, bot, you, reply, ts}` from a kitchen-targeted `/api/face-state` or `robot_event`. Not sequenced. The family snapshot carries `convo: {state, bot, you, reply, remaining_ms} | null`. The kitchen page shows the animated face only while a call is active, then returns to the dashboard a few seconds after `idle` (or after 2 minutes of silence).
  - `pong`, `error`.
  - All of these except `face_state`, `convo`, `pong` and `error` carry `seq`.

## Display protocol (ESP32 notes)
1. **Connect** to `wss://desk.example.com/display` with TLS.
   - Validate the server certificate with a CA bundle (ESP-IDF `esp_crt_bundle_attach`, or Arduino `setCACertBundle`).
   - Do not pin one certificate: Cloudflare rotates edge certificates and CAs.
   - Leave out the Origin header, or send `https://desk.example.com`.
2. **Within 5 s, send:** `{"type":"hello","role":"esp32","device_id":"desk-01","token":"<token>"}`
   - Bad token: close 4401. Don't hammer the server; back off for at least 60 s.
   - Malformed hello: close 4400.
   - No hello: close 4408.
3. **On `snapshot`**, replace your local state completely and remember `seq`.
   - Snapshot fields: `state, expression, origin, request_id, detail, active_request_id, since, generation, sender{…}, notify, notify_queued, seq, ts, heartbeat`.
   - `notify` is the card still on screen, or null: `{title, body, duration_ms, sender, queued, remaining_ms}`. Show it for `remaining_ms`.
   - `state` and `notify` messages carry a `seq`.
   - If a `seq` jumps, wait for the next snapshot. Reconnecting always sends a fresh one.
   - Send `{"type":"ack","seq":n}` if you want to; it is optional.
4. **Ping:** send exactly `{"type":"ping"}` every 30 s (the snapshot advertises `heartbeat.interval_s`). The pong is an auto-response and does not wake the DO.
   - Treat 75 s without any frame as a dead connection and reconnect.
5. **Reconnect** with exponential backoff and jitter: 0.5 s, 1 s, 2 s and so on, capped at 30 s, reset after a stable minute.
   - On 4409 (replaced), wait 30 s before trying again.
6. **Urgent cards and dismiss (touch screen):**
   - Keep a pinned list: seed it from `snapshot.pinned`, append each `notify` with `urgent:true`, and remove on `dismissed`.
   - Show a normal card for `duration_ms`. When none is up, show `pinned[0]` (the oldest) with an amber border, "+N" for the rest, and a "tap to dismiss" hint.
   - On a touch over the urgent card, send `{"type":"dismiss","event_id":"<pinned[0].event_id>"}`. You may remove it locally right away; the desk's `dismissed` broadcast confirms it on every display.
   - A touch on a normal card just hides it locally; nothing is sent.
   - Debounce touches (at least 300 ms). Every inbound message counts against the per-connection limit of 5/s, burst 20, and a socket that has 20 messages dropped is closed with 4429.
   - History is optional on the ESP32. If you show it, seed it from `snapshot.history` and prepend each `notify`.
7. **`cue` messages** are reserved and not sent yet; ignore unknown types.
   - `state`: `{state, expression, origin, request_id, detail, sender{name, monogram, color, known}, seq, ts}`.
     - Draw `sender.name` small, in `sender.color`, above the detail caption.
   - `notify`: `{title, body, duration_ms, sender{…}, queued, seq, ts}`.
     - Draw a chip: a filled circle in `sender.color` with `monogram` in dark text, then `name` in `sender.color`.
     - `queued > 0` means more cards are waiting; show it as "+N more".
     - Show the card for `duration_ms`, then fall back to the state face.
     - The desk paces cards itself (each one plus a 250 ms gap), so a new `notify` simply replaces whatever is on screen; no client-side queue is needed.
   - `notify.sender` may be **null**. In that case draw no chip, or a neutral one.
   - **Origin badge:** draw it only for `desktop`, `phone` or `robot`. For `unknown`, draw nothing (this includes idle, the watchdog reset, and fresh snapshots).
   - Treat `sender.color` as untrusted: accept only `#RRGGBB`. `name` is at most 24 chars of `[A-Za-z0-9 ._-]`.
   - Firmware written for 1.0 keeps working: the new fields are additive.

The browser face (`/face`) does all of the above.
- On first load it shows a setup screen asking for the host and FACE_TOKEN, stored in `localStorage` key `gdb.face.v1`.
- A 4401 reopens the setup screen.
- Audio and push-to-talk have been removed.

## Free plan (checked Oct 2026)
**Durable Objects are on the Workers Free plan, but only SQLite-backed ones,** which is why this design uses `new_sqlite_classes`.
- Sources:
  - https://developers.cloudflare.com/durable-objects/platform/pricing/
  - https://developers.cloudflare.com/changelog/post/2025-04-07-durable-objects-free-tier/
- Free daily limits, reset at 00:00 UTC:
  - 100,000 DO requests and 13,000 GB-s of duration;
  - 5 M rows read, 100 k rows written, 5 GB stored.
- Going over a free limit makes those operations fail; nothing is billed.
- Incoming WebSocket messages count 20:1 as requests.
- Auto-response pings cost no duration, and hibernated idle objects are not billed.

**Expected usage** is a few hundred events a day, about 2 row writes per event plus alarms, and 2 displays pinging every 30 s (auto-responded).
- That comes to well under 1% of each free limit, so **$0**.

**When the $5/month Workers Paid plan would be needed:**
1. The Free plan's 10 ms CPU limit per request starts tripping. Warm MCP calls measured about 1 ms, but the first call in a fresh isolate measured about 47 ms locally. Production CPU is usually lower, but if Grok sees occasional 1102/"exceeded CPU" errors, upgrade.
2. You go past the daily limits above.

Paid includes 1 M DO requests and 400 k GB-s a month, plus $0.15 per extra million requests.

## Limitations
- History is capped at 20 entries on the desk. The face's local history is rebuilt from the snapshot on every reconnect.
- "Dismissed" is shared by all displays; there is no per-display read state.
- Card pacing relies on the DO alarm, so the next card can appear up to roughly a second late. A card shown while no display is connected still uses up its turn.
- `sender` is self-declared by each bot. It is a label, not authentication: every bot shares one MCP_TOKEN.
- Rate limits are per connection, not per device across reconnects. That's acceptable because a device_id can only hold one socket at a time.
- A socket that hasn't sent hello holds a 5 s timer, which keeps the DO awake for up to 5 s before it can hibernate.
- There is no per-tool-call audit log beyond Workers observability logs (invocation logs are off to keep tokens and headers out).
- `cue` is reserved but never sent.

