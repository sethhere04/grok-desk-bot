// Grok Desk Bot (cloud) Worker: routing, bearer auth, and the MCP endpoint.
//
// Routes (everything else is 404):
//   POST /mcp      MCP Streamable HTTP (stateless, JSON responses). Bearer MCP_TOKEN on EVERY request.
//                  Tools: robot_event, robot_notify, robot_show, robot_board, robot_timer, robot_kitchen_settings, robot_status, office_event (v1.10.0: kept as a no-op so existing bot calls still succeed; the 3D office page is gone).
//   GET  /display  WebSocket upgrade -> Desk Durable Object (auth happens in the first message, hello).
//                  v1.16.0: the family face may send {type:"call",action:"start"|"end"} to run the Grok Bot call on the
//                  iPad's own mic/speaker; binary frames (0x01 + 16 kHz s16le mono) are relayed between it and the bridge.
//   POST /ask      Face -> Grok Bot (FACE_TOKEN) or Family (FAMILY_FACE_TOKEN). {text<=500, device?, voice?}. 1 per 3 s per lane.
//   POST /tts      Face -> HA Cloud TTS (voice A), audio/mpeg. Bearer FACE_TOKEN or FAMILY_FACE_TOKEN. {text<=400}. Cached.
//   GET  /api/last-reply?since=<unix ms>   For Home Assistant. Bearer HA_READ_TOKEN only (read-only; MCP, face and
//                  device tokens are refused here, and HA_READ_TOKEN is accepted nowhere else). Latest Grok Bot
//                  speak:true card: {done, reply, ts, ends_with_question, spoken}; done only if it arrived after
//                  `since`; spoken once a face reports it finished saying it aloud (or 60 s after the reply).
//                  Optional `Prefer: wait=N` (s, max 25) holds the request until done and spoken, or N runs out.
//   POST /api/face-state   For Home Assistant or the Echo/Mac bridge. Bearer HA_STATE_TOKEN only (accepted
//                  nowhere else; every other token is refused here). Body {state, target?, bot?, you?, reply?}.
//                  state: listening|processing|thinking|speaking|your_turn|confused|idle, plus wake when target
//                  is kitchen/family/all. Default target "main" pushes face_state to workshop faces only.
//                  target kitchen drives the kitchen iPad conversation face (type "convo"). 503 if the secret
//                  is unset/short/reused.
//   GET  /api/health   For Home Assistant's chain alerts (v1.6.7). Bearer HA_READ_TOKEN, same rules as last-reply.
//                  {version, displays: [{device_id, fw, connected_for_s, local_voice: ok|down|unknown, ...}],
//                  last_reply_s_ago, last_spoken_s_ago, last_spoken_via: face|fallback|pending}. No message text.
//   POST /api/office-event   Bots -> office_event (v1.10.0 no-op). Bearer MCP_TOKEN. Same {bot, state, with?, note?} as the MCP tool. Still 2/s, burst 30. Returns success; does not store office state.
//   GET  /healthz  {"ok":true,"version":"..."}
//   GET  /face, /face/app.js, /face/engine.js, /face/audio.js, /face/face.css, /face/wake.js   workshop browser face (FACE_ENABLED)
//   GET  /family, /family/app.js, /family/family.css, /family/convo-state.js   family kitchen dashboard + shared bot board + hey-grok conversation face (FACE_ENABLED). Auth token is stored in the page (gdb.family.face.v1).
//   POST /family/talk   v1.15.0 kitchen talk button. Bearer FAMILY_FACE_TOKEN only, same-origin. {action: start|end} -> relayed to the
//                  Mac bridge's /display socket (role bridge, HA_STATE_TOKEN), which rings the Echo Dot. 503 bridge_offline if none.
//   GET  /family/weather      Cached forecast for the family page (location from WEATHER_* vars) (Open-Meteo via the Worker; no client key).
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { CfWorkerJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/cfworker';
import { VERSION, faceStateSchema, formatZodError, kitchenSettingsSchema, officeEventSchema, robotBoardSchema, robotEventSchema, robotNotifySchema, robotShowSchema, robotTimerSchema } from './schemas';
import { configuredSecret, isStateToken, log, matchDisplayToken, parseDeviceTokens, safeEqual } from './security';
import { FACE_FILES } from './face-assets';
import { handleTts } from './tts';
import { configureWeather, getFamilyWeather } from './weather';
import type { Desk } from './desk';

export { Desk } from './desk';

const MAX_MCP_BODY = 64 * 1024;
const SEC_HEADERS: Record<string, string> = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cache-control': 'no-store' };

function json(status: number, obj: unknown, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json', ...SEC_HEADERS, ...extra } });
}
const notFound = () => json(404, { error: 'not_found' });

export function desk(env: Env): DurableObjectStub<Desk> {
  const ns = env.DESK as unknown as DurableObjectNamespace<Desk>;
  return ns.get(ns.idFromName('desk'));
}

/** RPC results are proxies; copy to a plain JSON object before handing them to the MCP layer. */
function plain(v: unknown): Record<string, unknown> { return JSON.parse(JSON.stringify(v)); }

function toolResult(obj: Record<string, unknown>) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(obj) }], structuredContent: obj, isError: obj.ok === false };
}

export function buildMcpServer(env: Env): McpServer {
  const server = new McpServer({ name: 'grok-desk-bot', version: VERSION }, { jsonSchemaValidator: new CfWorkerJsonSchemaValidator() });
  server.registerTool('robot_event', {
    title: 'Show a state on the desk robot',
    description: 'Show a visual state on the owner\'s desk robot face (listening, thinking, responding, done, needs_approval, error, idle), optionally with an expression (neutral, happy, amused, curious, skeptical, concerned, sleepy; default neutral) and a short detail caption. Several bots share this desk: ALWAYS set `sender` to your own bot name (e.g. "Shop Ops"); it is shown as a small caption so the owner knows who is working. Default "Grok Bot". Optional `target`: "main" (default, workshop face), "kitchen" (alias "family") for the kitchen iPad conversation face that appears when the owner says hey grok, or "all". A kitchen event can include `you` (what he said) and `reply` (your answer) as live captions, and `bot` to name who is answering under the face. Kitchen events do not change the Family talk-button status. Returns immediately. Stale events from older requests are ignored; a non-idle workshop face returns to idle after 45 s without events.',
    inputSchema: robotEventSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (args) => toolResult(plain(await desk(env).robotEvent(args))));
  server.registerTool('robot_notify', {
    title: 'Show a notification on the desk robot',
    description: 'Show a glanceable card on the owner\'s desk robot for things he should notice: an approval waiting, a new order, an alert. Keep it short: title <= 40 chars (the headline), optional body <= 140 chars (one line of context), shown 500-10000 ms (default 4000). Several bots share this desk: ALWAYS set `sender` to your own bot name (e.g. "Shop Ops"); the card shows it as a colored chip. If omitted the card has no sender chip. Set `urgent: true` when the owner must act (approval waiting, decision needed): the card stays pinned until he taps to dismiss it (auto-expires after 12 h). If your tool schema has no `urgent` field, start the title with "!" instead (e.g. "!Refund needs approval"); titles mentioning approve/approval/needs OK/needs review/decision needed are treated as urgent too. Normal cards are shown one at a time; if one is on screen yours waits in a short queue (max 5, oldest dropped). The owner can tap the desk to see the last 10 cards. Does not change the face state. Re-sending the same event_id shows it once. Not for chatter or long text. When answering something the owner asked on the face (a "Desk robot voice" request), set speak: true and sender "Grok Bot": the face reads it aloud and adds it to the chat transcript; body may then be up to 280 chars. Optional mood (an expression name) sets the face expression and an emote sound for that reply. Optional `target` chooses the screen: "main" (default) is the workshop desk displays. When the owner asks you to put something on the kitchen screen or iPad, set target to "kitchen" (alias "family"). "all" sends to both. A kitchen notify with speak:true is added to the family chat transcript and read aloud on the kitchen display unless muted. During a hey-grok call on the kitchen screen, a kitchen notify appears as an answer card beside the face and stays on screen about 45 s after the call ends: use it for short answers worth seeing (a number, a fact, a reminder). To show a list, a schedule, or a picture as a large panel on the kitchen screen, use robot_show instead. Set pin: true with a kitchen (or all) target to also update your tile on the kitchen bot board; that does not add the tile to the Family chat. To post a tile without a notify card, use robot_board.',
    inputSchema: robotNotifySchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (args) => toolResult(plain(await desk(env).robotNotify(args))));
  server.registerTool('robot_show', {
    title: 'Show a panel on the kitchen screen',
    description: 'Show a large titled panel on the owner\'s kitchen iPad (the family displays). Use this when he asks to put a list, a schedule, or a picture on the kitchen screen, and whenever you answer a hey-grok voice question on the kitchen Echo with something worth seeing (a recipe, a shopping list, a forecast, a schedule, a picture): during a call the panel appears beside the conversation face and stays up about 45 s after the call ends (longer if duration_ms is longer). A schedule panel with pin: true also becomes your board tile, which the dashboard shows as an \"Up next\" card; a bot named \"Calendar\" (or any sender containing calendar) is shown first. kind is "list" (items: up to 20 short strings), "schedule" (items: up to 20 {time, label} objects, e.g. {time:"3:00 PM", label:"Soccer"}), or "image" (url: an https image URL). Optional duration_ms is 5000-120000 (default 30000); anyone can dismiss the panel sooner by tapping it. ALWAYS set `sender` to your own bot name. A plain notify fallback (title plus a short summary) is always sent too, so the FamilyWall iOS app still shows something if it does not yet render the show panel. Optional speak:true also reads the title and summary aloud unless the kitchen is muted, and adds it to the family chat transcript. Set pin: true to also update your tile on the kitchen bot board (not added to the Family chat). Re-sending the same event_id shows it once. Default target is "kitchen".',
    inputSchema: robotShowSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (args) => toolResult(plain(await desk(env).robotShow(args))));
  server.registerTool('robot_board', {
    title: 'Post a tile on the kitchen bot board',
    description: 'Post or update a tile on the shared kitchen iPad bot board (the /family dashboard). ALWAYS set `sender` to your own bot name; one tile is kept per sender and a new post replaces that bot\'s previous tile. title is required unless clear is true. Optional body (≤140 chars) or items (up to 8 short strings). priority "alert" also flashes a visual notification overlay on the kitchen screen; "normal" (default) only updates the tile. Set clear: true to remove your tile. Board posts are never added to the Family chat. Tiles fade after 12 hours with no update and drop after 48 hours. Re-sending the same event_id is idempotent. To also flash a short notify card, use robot_notify with target "kitchen" and pin: true. To show a large list/schedule/image panel, use robot_show (optionally with pin: true).',
    inputSchema: robotBoardSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (args) => toolResult(plain(await desk(env).robotBoard(args))));
  server.registerTool('robot_timer', {
    title: 'Kitchen timers and alarms',
    description: 'Set, cancel, or list timers and alarms on the owner\'s kitchen iPad (the /family screen). Use it whenever the owner asks the kitchen Echo or any bot to set a timer or an alarm ("set a pasta timer for 10 minutes", "wake me at 6:30"). action "set" with seconds (countdown, 1-86400) or at (clock time in America/New_York such as "7:30 PM" or "19:30"; a time already past today rings tomorrow) and an optional short label. The screen shows a live countdown on the dashboard, the ambient clock, and the conversation face; when it ends the screen flashes full screen with a chime until someone taps it (auto-clears after 10 minutes). action "cancel" with timer_id (the set call\'s event_id), label, or all: true (if only one timer runs, no selector is needed). action "list" returns running timers with remaining_ms. Max 10 at once. Timers persist across reloads. ALWAYS set `sender` to your own bot name. The kitchen Echo does not speak timers itself, so also tell the owner in your reply that the timer is set.',
    inputSchema: robotTimerSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (args) => toolResult(plain(await desk(env).robotTimer(args))));
  server.registerTool('robot_kitchen_settings', {
    title: 'Kitchen screen settings',
    description: 'Read or change the kitchen iPad screen settings. night_start / night_end (24 h HH:MM, America/New_York; default 21:00-06:30) set when the screen dims to a dark clock-only night mode; night_mode "auto" (default), "on", or "off"; idle_minutes (1-60, default 3) is how long without a touch or call before the screen switches from the dashboard to the ambient clock with weather; talk_audio "ipad" (default) makes the iPad\'s Hey Grok button use the iPad\'s own mic and speaker for the Grok Bot call, "dot" makes it ring the Echo Dot instead (the spoken "hey grok" wake word always uses the Dot). Call with no fields to read the current settings. Only change these when the owner asks.',
    inputSchema: kitchenSettingsSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (args) => toolResult(plain(await desk(env).kitchenSettings(args))));
  server.registerTool('office_event', {
    title: 'Office event (accepted, no visual office)',
    description: 'The 3D office page was removed. This tool still accepts the same {bot, state: working|idle|talking, with?, note?} and returns success so existing bot calls keep working. talking still requires `with` (another bot name); `with` is refused otherwise. Returns immediately; 2 per second (burst 30) across all bots. It does not change the desk face or store office state.',
    inputSchema: officeEventSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (args) => {
    const { status: _status, ...rest } = plain(await desk(env).officeEvent(args)) as { status: number } & Record<string, unknown>;
    return toolResult(rest);
  });
  server.registerTool('robot_status', {
    title: 'Desk robot status',
    description: 'Current display state and expression, seq, connected displays, last event, watchdog time remaining, kitchen bot-board tiles, kitchen timers and screen settings, whether the Mac Echo bridge is connected (bridge_connected), and version. The robot has no voice.',
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async () => toolResult(plain(await desk(env).status())));
  return server;
}

async function handleMcp(request: Request, env: Env): Promise<Response> {
  const token = configuredSecret(env.MCP_TOKEN);
  if (!token) { log('error', 'config.mcp_token_missing', {}); return json(503, { error: 'not_configured' }); }
  const auth = request.headers.get('authorization') ?? '';
  const m = /^Bearer ([^\s]+)$/.exec(auth);
  if (!m || (await isStateToken(env, m[1])) || !(await safeEqual(m[1], token))) {
    log('warn', 'mcp.unauthorized', { method: request.method, had_header: !!auth });
    return json(401, { error: 'unauthorized' }, { 'www-authenticate': 'Bearer' });
  }
  if (request.method !== 'POST') return json(405, { jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed (stateless server: POST only).' }, id: null }, { allow: 'POST' });
  const len = Number(request.headers.get('content-length') ?? '0');
  if (len > MAX_MCP_BODY) return json(413, { error: 'too_large' });
  const body = await request.text();
  if (body.length > MAX_MCP_BODY) return json(413, { error: 'too_large' });
  // Stateless: a fresh server + transport per request; all state lives in the Desk object.
  const server = buildMcpServer(env);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  let parsedBody: unknown;
  try { parsedBody = JSON.parse(body); } catch { return json(400, { jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null }); }
  const headers = new Headers(request.headers);
  headers.delete('authorization'); // the MCP layer never sees the credential
  const res = await transport.handleRequest(new Request(request.url, { method: 'POST', headers, body }), { parsedBody });
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(SEC_HEADERS)) out.headers.set(k, v);
  return out;
}

/** Bearer HA_READ_TOKEN + GET, for the read-only Home Assistant routes. Returns the refusal, or the secrets to redact. */
async function haReadAuth(request: Request, env: Env, route: string): Promise<Response | { secrets: string[] }> {
  const token = configuredSecret(env.HA_READ_TOKEN);
  if (!token) { log('error', 'config.ha_read_token_missing', {}); return json(503, { error: 'not_configured' }); }
  // Fail closed if the read-only token was set to the same value as a write/display secret.
  const others = [env.MCP_TOKEN, env.FACE_TOKEN, env.FAMILY_FACE_TOKEN, env.HA_STATE_TOKEN, env.FAMILY_WEBHOOK_KEY, env.OFFICE_VIEW_TOKEN, ...parseDeviceTokens(env.DEVICE_TOKENS).tokens.values()];
  if (others.includes(token)) { log('error', 'config.ha_read_token_reused', {}); return json(503, { error: 'not_configured' }); }
  const m = /^Bearer ([^\s]+)$/.exec(request.headers.get('authorization') ?? '');
  if (!m || (await isStateToken(env, m[1])) || !(await safeEqual(m[1], token))) { log('warn', `${route}.unauthorized`, {}); return json(401, { error: 'unauthorized' }, { 'www-authenticate': 'Bearer' }); }
  if (request.method !== 'GET') return json(405, { error: 'method_not_allowed' }, { allow: 'GET' });
  return { secrets: [token, ...others.filter((s): s is string => !!s)] };
}

/** Call the Desk object; a Durable Object error answers 503 JSON instead of escaping as Cloudflare 1101. */
async function fromDesk(route: string, secrets: string[], call: () => Promise<unknown>): Promise<Response> {
  // e.g. "reset because its code was updated" right after a deploy: retry once if the runtime marks it retryable.
  for (let attempt = 0; ; attempt++) {
    try {
      return json(200, plain(await call()));
    } catch (e) {
      const err = e as { name?: string; message?: string; retryable?: boolean; overloaded?: boolean };
      if (attempt === 0 && err.retryable && !err.overloaded) continue;
      log('error', `${route}.desk_error`, { name: err.name ?? null, error: String(err.message ?? e).slice(0, 300), retryable: !!err.retryable }, secrets);
      return json(503, { error: 'unavailable' }, { 'retry-after': '1' });
    }
  }
}

async function handleHealth(request: Request, env: Env): Promise<Response> {
  const auth = await haReadAuth(request, env, 'health');
  if (auth instanceof Response) return auth;
  return fromDesk('health', auth.secrets, () => desk(env).health());
}

async function handleLastReply(request: Request, env: Env, url: URL): Promise<Response> {
  const auth = await haReadAuth(request, env, 'last_reply');
  if (auth instanceof Response) return auth;
  const raw = url.searchParams.get('since') ?? '';
  const since = /^\d{1,16}$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(since)) return json(400, { error: 'invalid_since' });
  // v1.6.6: `Prefer: wait=N` (seconds, at most 25) holds the request until the reply is done and spoken.
  const pref = /(?:^|[,;\s])wait=(\d{1,4})(?:$|[,;\s])/i.exec(request.headers.get('prefer') ?? '');
  const waitMs = pref ? Math.min(Number(pref[1]), 25) * 1000 : 0;
  return fromDesk('last_reply', auth.secrets, () => desk(env).lastReplySince(since, waitMs));
}

const MAX_FACE_STATE_BODY = 4096;
async function handleFaceState(request: Request, env: Env): Promise<Response> {
  const token = configuredSecret(env.HA_STATE_TOKEN);
  if (!token) { log('error', 'config.ha_state_token_missing', {}); return json(503, { error: 'not_configured' }); }
  // Fail closed if the state token was set to the same value as any other secret.
  const others = [env.MCP_TOKEN, env.FACE_TOKEN, env.FAMILY_FACE_TOKEN, env.HA_READ_TOKEN, env.HA_TTS_TOKEN, env.GROKBOT_WEBHOOK_KEY, env.FAMILY_WEBHOOK_KEY, env.OFFICE_VIEW_TOKEN, ...parseDeviceTokens(env.DEVICE_TOKENS).tokens.values()];
  if (others.includes(token)) { log('error', 'config.ha_state_token_reused', {}); return json(503, { error: 'not_configured' }); }
  const m = /^Bearer ([^\s]+)$/.exec(request.headers.get('authorization') ?? '');
  if (!m || !(await safeEqual(m[1], token))) { log('warn', 'face_state.unauthorized', {}); return json(401, { error: 'unauthorized' }, { 'www-authenticate': 'Bearer' }); }
  if (request.method !== 'POST') return json(405, { error: 'method_not_allowed' }, { allow: 'POST' });
  if (Number(request.headers.get('content-length') ?? '0') > MAX_FACE_STATE_BODY) return json(413, { error: 'too_large' });
  const raw = await request.text();
  if (raw.length > MAX_FACE_STATE_BODY) return json(413, { error: 'too_large' });
  let body: unknown;
  try { body = JSON.parse(raw); } catch { return json(400, { error: 'bad_json' }); }
  const parsed = faceStateSchema.safeParse(body);
  if (!parsed.success) return json(400, { error: 'invalid_input', detail: formatZodError(parsed.error) });
  // "wake" is kitchen-only (the hey-grok conversation face).
  const target = parsed.data.target;
  if (parsed.data.state === 'wake' && target !== 'kitchen' && target !== 'family' && target !== 'all') {
    return json(400, { error: 'invalid_input', detail: 'state: "wake" is only valid with target "kitchen" (or "family"/"all")' });
  }
  // Same Durable Object error handling as /api/last-reply: retry once if retryable, then 503 JSON.
  for (let attempt = 0; ; attempt++) {
    try {
      const { status, ...rest } = plain(await desk(env).faceState(parsed.data)) as { status: number } & Record<string, unknown>;
      return json(status, rest, status === 429 ? { 'retry-after': '1' } : {});
    } catch (e) {
      const err = e as { name?: string; message?: string; retryable?: boolean; overloaded?: boolean };
      if (attempt === 0 && err.retryable && !err.overloaded) continue;
      log('error', 'face_state.desk_error', { name: err.name ?? null, error: String(err.message ?? e).slice(0, 300), retryable: !!err.retryable }, [token, ...others]);
      return json(503, { error: 'unavailable' }, { 'retry-after': '1' });
    }
  }
}

/**
 * Bearer token for the office routes (v1.7.0): one of `secrets` (unset ones skipped). 503 if none is set, 401 for any
 * other token (the HA state token is refused even if a secret was set to its value), then 405 for the wrong method.
 */
async function bearerAuth(request: Request, env: Env, secrets: (string | null | undefined)[], method: string, route: string): Promise<Response | null> {
  const tokens = secrets.map((s) => configuredSecret(s ?? undefined)).filter((s): s is string => !!s);
  if (!tokens.length) { log('error', `config.${route}_token_missing`, {}); return json(503, { error: 'not_configured' }); }
  const m = /^Bearer ([^\s]+)$/.exec(request.headers.get('authorization') ?? '');
  const matches = m ? await Promise.all(tokens.map((t) => safeEqual(m[1], t))) : [];
  if (!m || (await isStateToken(env, m[1])) || !matches.some(Boolean)) { log('warn', `${route}.unauthorized`, {}); return json(401, { error: 'unauthorized' }, { 'www-authenticate': 'Bearer' }); }
  if (request.method !== method) return json(405, { error: 'method_not_allowed' }, { allow: method });
  return null;
}

const MAX_OFFICE_BODY = 1024;
async function handleOfficeEvent(request: Request, env: Env): Promise<Response> {
  const refused = await bearerAuth(request, env, [env.MCP_TOKEN], 'POST', 'office_event');
  if (refused) return refused;
  if (Number(request.headers.get('content-length') ?? '0') > MAX_OFFICE_BODY) return json(413, { error: 'too_large' });
  const raw = await request.text();
  if (raw.length > MAX_OFFICE_BODY) return json(413, { error: 'too_large' });
  let body: unknown;
  try { body = JSON.parse(raw); } catch { return json(400, { error: 'bad_json' }); }
  const secrets = [env.MCP_TOKEN, env.FACE_TOKEN].filter((s): s is string => !!s);
  for (let attempt = 0; ; attempt++) {
    try {
      const { status, ok, reason, error, ...rest } = plain(await desk(env).officeEvent(body)) as { status: number; ok: boolean; reason?: string; error?: string };
      if (!ok) return json(status, { error: reason, ...(error ? { detail: error } : {}) }, status === 429 ? { 'retry-after': '1' } : {});
      return json(status, { ok, ...rest });
    } catch (e) {
      const err = e as { name?: string; message?: string; retryable?: boolean; overloaded?: boolean };
      if (attempt === 0 && err.retryable && !err.overloaded) continue;
      log('error', 'office_event.desk_error', { name: err.name ?? null, error: String(err.message ?? e).slice(0, 300), retryable: !!err.retryable }, secrets);
      return json(503, { error: 'unavailable' }, { 'retry-after': '1' });
    }
  }
}

const MAX_ASK_BODY = 4096;
async function handleAsk(request: Request, env: Env, url: URL): Promise<Response> {
  if (request.method !== 'POST') return json(405, { error: 'method_not_allowed' }, { allow: 'POST' });
  const origin = request.headers.get('origin');
  if (origin) {
    let ok = false;
    try { ok = new URL(origin).host === url.host; } catch { ok = false; }
    if (!ok) { log('warn', 'ask.bad_origin', {}); return json(403, { error: 'forbidden_origin' }); }
  }
  const face = configuredSecret(env.FACE_TOKEN);
  const family = configuredSecret(env.FAMILY_FACE_TOKEN);
  if (!face && !family) return json(503, { error: 'not_configured' });
  const m = /^Bearer ([^\s]+)$/.exec(request.headers.get('authorization') ?? '');
  const lane = m && !(await isStateToken(env, m[1])) ? await matchDisplayToken(env, m[1]) : null;
  if (!m || !lane) { log('warn', 'ask.unauthorized', {}); return json(401, { error: 'unauthorized' }, { 'www-authenticate': 'Bearer' }); }
  if (Number(request.headers.get('content-length') ?? '0') > MAX_ASK_BODY) return json(413, { error: 'too_large' });
  const raw = await request.text();
  if (raw.length > MAX_ASK_BODY) return json(413, { error: 'too_large' });
  let body: unknown;
  try { body = JSON.parse(raw); } catch { return json(400, { error: 'bad_json' }); }
  const r = await desk(env).ask(body, lane);
  const { status, ...rest } = plain(r) as { status: number } & Record<string, unknown>;
  return json(status, rest, status === 429 ? { 'retry-after': '3' } : {});
}

const MAX_TALK_BODY = 256;
async function handleTalk(request: Request, env: Env, url: URL): Promise<Response> {
  if (request.method !== 'POST') return json(405, { error: 'method_not_allowed' }, { allow: 'POST' });
  const origin = request.headers.get('origin');
  if (origin) {
    let ok = false;
    try { ok = new URL(origin).host === url.host; } catch { ok = false; }
    if (!ok) { log('warn', 'talk.bad_origin', {}); return json(403, { error: 'forbidden_origin' }); }
  }
  if (!configuredSecret(env.FAMILY_FACE_TOKEN)) return json(503, { error: 'not_configured' });
  const m = /^Bearer ([^\s]+)$/.exec(request.headers.get('authorization') ?? '');
  const lane = m && !(await isStateToken(env, m[1])) ? await matchDisplayToken(env, m[1]) : null;
  if (!m || lane !== 'family') { log('warn', 'talk.unauthorized', {}); return json(401, { error: 'unauthorized' }, { 'www-authenticate': 'Bearer' }); }
  if (Number(request.headers.get('content-length') ?? '0') > MAX_TALK_BODY) return json(413, { error: 'too_large' });
  const raw = await request.text();
  if (raw.length > MAX_TALK_BODY) return json(413, { error: 'too_large' });
  let body: unknown;
  try { body = JSON.parse(raw); } catch { return json(400, { error: 'bad_json' }); }
  const { status, ...rest } = plain(await desk(env).talk(body)) as { status: number } & Record<string, unknown>;
  return json(status, rest, status === 429 ? { 'retry-after': '1' } : {});
}

async function handleDisplay(request: Request, env: Env, url: URL): Promise<Response> {
  if (request.method !== 'GET') return json(405, { error: 'method_not_allowed' });
  if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') return json(426, { error: 'websocket_required' });
  // Browsers always send Origin: only this host's own /face may connect. Devices send no Origin.
  const origin = request.headers.get('origin');
  if (origin) {
    let ok = false;
    try { ok = new URL(origin).host === url.host; } catch { ok = false; }
    if (!ok) { log('warn', 'display.bad_origin', {}); return json(403, { error: 'forbidden_origin' }); }
  }
  return desk(env).fetch(request);
}

async function handleFamilyWeather(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') return json(405, { error: 'method_not_allowed' }, { allow: 'GET' });
  configureWeather(env);
  const data = await getFamilyWeather();
  const ok = data.ok === true;
  return new Response(request.method === 'HEAD' ? null : JSON.stringify(data), {
    status: ok ? 200 : 502,
    headers: {
      'content-type': 'application/json',
      ...SEC_HEADERS,
      'cache-control': ok ? 'public, max-age=600' : 'no-store',
    },
  });
}

const FACE_CSP = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval' https://static.cloudflareinsights.com; style-src 'self'; img-src 'self' data: https:; connect-src 'self' wss: ws: https://cloudflareinsights.com http://127.0.0.1:8790 http://localhost:8790; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
// v1.6.3 wake word: exact files from wake-assets/ (ASSETS binding). Nothing else in the asset dir is reachable.
export const WAKE_FILES: Record<string, string> = {
  '/face/wake/ort.wasm.min.js': 'text/javascript; charset=utf-8',
  '/face/wake/ort-wasm-simd-threaded.mjs': 'text/javascript; charset=utf-8',
  '/face/wake/ort-wasm-simd-threaded.wasm': 'application/wasm',
  '/face/wake/melspectrogram.onnx': 'application/octet-stream',
  '/face/wake/embedding_model.onnx': 'application/octet-stream',
  '/face/wake/hey_jarvis_v0.1.onnx': 'application/octet-stream',
};

async function serveWake(request: Request, env: Env, url: URL): Promise<Response | null> {
  const type = WAKE_FILES[url.pathname];
  const assets = (env as unknown as { ASSETS?: Fetcher }).ASSETS;
  if (!type || !assets) return null;
  const r = await assets.fetch(new Request(new URL(url.pathname, url.origin), { method: request.method }));
  if (!r.ok) return null;
  return new Response(request.method === 'HEAD' ? null : r.body, {
    headers: { 'content-type': type, ...SEC_HEADERS, 'cache-control': 'public, max-age=86400', 'content-security-policy': FACE_CSP, 'cross-origin-resource-policy': 'same-origin' },
  });
}

function serveFace(path: string): Response | null {
  const f = FACE_FILES[path];
  if (!f) return null;
  return new Response(f.body, {
    headers: {
      'content-type': f.type, ...SEC_HEADERS,
      'content-security-policy': FACE_CSP,
    },
  });
}

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    const p = url.pathname;
    if (p === '/mcp') return handleMcp(request, env);
    if (p === '/display') return handleDisplay(request, env, url);
    if (p === '/ask') return handleAsk(request, env, url);
    if (p === '/family/talk') return handleTalk(request, env, url);
    if (p === '/tts') return handleTts(request, env, url);
    if (p === '/api/last-reply') return handleLastReply(request, env, url);
    if (p === '/api/face-state') return handleFaceState(request, env);
    if (p === '/api/health') return handleHealth(request, env);
    if (p === '/api/office-event') return handleOfficeEvent(request, env);
    if (p === '/healthz') return request.method === 'GET' ? json(200, { ok: true, version: VERSION }) : json(405, { error: 'method_not_allowed' });
    if (String(env.FACE_ENABLED) === 'true' && (request.method === 'GET' || request.method === 'HEAD')) {
      if (p === '/family/weather') return handleFamilyWeather(request, env);
      const r = serveFace(p) ?? (p.startsWith('/face/wake/') ? await serveWake(request, env, url) : null);
      if (r) return r;
    }
    return notFound();
  },
} satisfies ExportedHandler<Env>;
