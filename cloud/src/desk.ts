// The Desk Durable Object: one instance ("desk") holds the state machine and every display socket.
//
// - Serialized: a Durable Object handles one event at a time and every transition below is
//   synchronous, so events apply strictly in arrival order.
// - Durable: the state machine, seq and notify dedupe are one JSON value in SQLite-backed storage
//   (one row write per change) and are reloaded after eviction/hibernation.
// - Hibernation: sockets are accepted with ctx.acceptWebSocket(); per-socket state lives in the
//   socket attachment. The keepalive {"type":"ping"} is answered by setWebSocketAutoResponse
//   without waking the object, so idle displays cost no duration.
// - Watchdog: a non-idle state returns the face to idle 45 s after the last applied event.
// - Card queue: notify cards are shown one at a time. A card arriving while another is on screen
//   waits in a queue (max 5; the oldest queued card is dropped beyond that). The queue and the
//   on-screen card live in the same stored JSON value, so they survive hibernation/eviction.
// - One storage alarm serves both: it is set to the earlier of the watchdog deadline and the end of
//   the card on screen; alarm() handles whichever is due.
//
// Display protocol (JSON text frames only):
//   display -> desk: hello {device_id, role, token, fw?, last_seq?, caps?} (first, within 5 s),
//                    dismiss {event_id} (urgent cards; authed sockets only),
//                    ack {seq}, ping. Nothing else (displays are output-only).
//   desk -> display: snapshot (after hello), state, notify, show (kitchen panel), cue (sequenced), pong, error,
//                    face_state {state, ts} (live expression from POST /api/face-state; workshop lane; NOT sequenced),
//                    convo {state, bot, you, reply, ts} (kitchen hey-grok conversation face; family lane; NOT sequenced),
//                    dismissed (urgent pin or kitchen show panel),
//                    board (kitchen bot-board tiles; family lane only),
//                    timers / timer_fired (v1.15.0 kitchen timers + alarms; family lane, sequenced),
//                    kitchen (v1.15.0 kitchen screen settings: night window, idle minutes; family lane, sequenced),
//                    bridge {connected} (v1.15.0, family lane: is the Mac Echo bridge online, for the talk button),
//                    talk {action, id} (v1.15.0, bridge role only: the iPad talk button asks the Mac bridge to ring the Echo Dot).
//   state, notify and snapshot carry sender {name, monogram, color, known}.
// - Live face state (Home Assistant): pushed straight to every authed socket with no storage write
//   and no seq (it is ephemeral, so a hibernation wake can never leave seq behind a display). Kept in
//   memory only so the snapshot can include it; a display returns to idle on its own after 60 s.
import { DurableObject } from 'cloudflare:workers';
import { StateMachine, type SmData } from './state';
import { AUDIO_FRAME, BRIDGE_AUDIO_MIN, DEFAULT_KITCHEN_SETTINGS, TIMER_LIMITS, kitchenSettingsSchema, robotTimerSchema, talkSchema, type KitchenSettings } from './schemas';
import { parseAlarmTime } from './timeparse';
import { BOARD_ALERT_MS, BOARD_DROP_MS, BOARD_MAX_TILES, BOARD_STALE_MS, DISPLAY_INBOUND_TYPES, FACE_STATES, LIMITS, OFFICE_NOTE_MAX, VERSION, displayInboundSchema, formatZodError, httpsImageUrl, normalizeNotifyTarget, officeEventSchema, robotBoardSchema, robotEventSchema, robotNotifySchema, robotShowSchema, type BoardPriority, type FaceState, type NotifyTarget, type OfficeState, type ShowKind } from './schemas';
import { sanitizeText } from './sanitize';
import { DEFAULT_SENDER, FAMILY_SENDER, SENDER_RE, resolveSender, senderFromPrefix, type Sender } from './senders';
import { urgencyFromTitle } from './urgent';
import { configuredSecret, isStateToken, log, matchDisplayToken, parseDeviceTokens, safeEqual, type FaceLane } from './security';

export const IDLE_TIMEOUT_MS = 45_000;
export const HELLO_TIMEOUT_MS = 5_000;
export const MAX_FRAME = 2048;
export const MAX_SOCKETS = 24;
export const MAX_PENDING = 8; // sockets that have not completed hello
export const SOCKET_RATE = { perSec: 5, burst: 20 }; // inbound messages per connection
export const MAX_DROPPED = 20;
export const BRIDGE_GRACE_MS = 12_000; // v1.16.0: keep an iPad-audio call through a short bridge reconnect
export const EVENT_RATE = { perSec: 10, burst: 30 }; // robot_event calls
export const NOTIFY_RATE = { perMin: 20, burst: 10 }; // robot_notify calls
export const CARD_QUEUE_MAX = 5;
export const HISTORY_MAX = 20;
export const STATUS_HISTORY = 10;
export const PINNED_MAX = 10;
export const PIN_TTL_MS = 12 * 60 * 60_000;
export const CARD_GAP_MS = 250; // blank gap between consecutive cards
export const FACE_STATE_HOLD_MS = 60_000; // a live face state with no follow-up returns to idle
export const CONVO_HOLD_MS = 120_000; // kitchen conversation face returns to the dashboard after this long with no events
export const CONVO_YOU_MAX = 200;
export const SPOKEN_FALLBACK_MS = 60_000; // last-reply reports spoken anyway this long after the reply (muted or offline faces)
export const LAST_REPLY_MAX_WAIT_MS = 25_000; // longest a `Prefer: wait=N` last-reply request is held open
export const LAST_REPLY_MAX_WAITERS = 8; // held requests at once; beyond this they answer immediately
export const FACE_STATE_RATE = { perSec: 10, burst: 20 }; // POST /api/face-state
export const OFFICE_RATE = { perSec: 2, burst: 30 }; // POST /api/office-event
export const OFFICE_STALE_MS = 15 * 60_000; // working/talking with no event for this long reads as idle
export const PING_FRAME = '{"type":"ping"}';
export const PONG_FRAME = '{"type":"pong"}';

/** v1.6.7: a face's latest local-voice report (its loopback voice server, e.g. Kokoro on the Mac through an SSH tunnel). */
interface LocalVoice { status: 'ok' | 'down'; ms: number; at: number }
interface Att { audio_call?: string; bridge?: boolean; id: string; authed: boolean; closed?: boolean; opened: number; device_id?: string; role?: string; fw?: string; lane?: FaceLane; connected_at?: string; last_ack: number; tokens: number; refill: number; dropped: number; voice?: LocalVoice }
export interface Card { title: string; body: string; duration_ms: number; sender: string | null; event_id: string; speak?: boolean; mood?: string; device_id?: string; any_lane?: boolean; show_fallback?: boolean }
/** A card as remembered in history and in the pinned (urgent) list. */
export interface HistItem { event_id: string; sender: Sender | null; title: string; body: string; urgent: boolean; received_at: string; dismissed: boolean; dismissed_reason?: string; speak?: boolean; mood?: string; device_id?: string }
/**
 * The latest speak:true card from Grok Bot (GET /api/last-reply). Only one is kept.
 * event_id + spoken_at (v1.6.5): set when the first face reports it finished saying this reply out loud.
 */
export interface LastReply { reply: string; ts: number; event_id?: string; spoken_at?: number | null }
/** Stored state may predate lastReply (undefined) or hold an unexpected shape: anything but {reply: string, ts: number} is null. */
function toLastReply(v: unknown): LastReply | null {
  const r = v as Partial<LastReply> | null | undefined;
  if (!r || typeof r.reply !== 'string' || !Number.isFinite(r.ts)) return null;
  return {
    reply: r.reply, ts: r.ts as number,
    ...(typeof r.event_id === 'string' ? { event_id: r.event_id, spoken_at: Number.isFinite(r.spoken_at) ? r.spoken_at as number : null } : {}),
  };
}
const officeClean = (s: string) => s.replace(/\s+/g, ' ').trim();
/** One sender's latest post on the kitchen bot board. Persisted in the Desk DO. */
export interface BoardTile {
  event_id: string;
  sender: string;
  title: string;
  body: string;
  items?: string[];
  priority: BoardPriority;
  updated_at: string;
}
/** v1.15.0 kitchen timer or alarm. Persisted in the Desk DO. `fired_at` is set when it rings (until dismissed or TIMER_LIMITS.ringMs). */
export interface KitchenTimer { id: string; label: string; kind: 'timer' | 'alarm'; ends_at: number; duration_s: number; created_at: string; sender: string | null; fired_at?: number | null }
interface FamilyStored { sm: SmData; watchdogAt?: number | null; card?: (Card & { until: number }) | null; queue?: Card[]; history?: HistItem[]; pinned?: HistItem[]; chat?: ChatItem[]; show?: ShowPanel | null; board?: BoardTile[]; timers?: KitchenTimer[]; kitchen?: Partial<KitchenSettings> }
interface Stored { sm: SmData; seq: number; notifyIds: [string, unknown][]; watchdogAt?: number | null; card?: (Card & { until: number }) | null; queue?: Card[]; history?: HistItem[]; pinned?: HistItem[]; chat?: ChatItem[]; lastReply?: LastReply | null; family?: FamilyStored }
interface Bucket { tokens: number; at: number }

function take(b: Bucket, perSec: number, burst: number, now: number): boolean {
  b.tokens = Math.min(burst, b.tokens + ((now - b.at) / 1000) * perSec);
  b.at = now;
  if (b.tokens < 1) return false;
  b.tokens -= 1;
  return true;
}


function showFallbackBody(kind: ShowKind, items?: (string | { time: string; label: string })[], url?: string): string {
  if (kind === 'list') {
    const parts = (items ?? []).map((it) => typeof it === 'string' ? it : it.label);
    return sanitizeText(parts.join(', '), LIMITS.notifyBody);
  }
  if (kind === 'schedule') {
    const parts = (items ?? []).map((it) => typeof it === 'string' ? it : `${it.time} ${it.label}`);
    return sanitizeText(parts.join(' · '), LIMITS.notifyBody);
  }
  return url ? 'A picture is on the kitchen screen.' : '';
}

export const ASK_MIN_INTERVAL_MS = 3000;
export const ASK_MAX_CHARS = 500;
export const ASK_TIMEOUT_MS = 8000;
export const ASK_RETRY_DELAYS_MS = [500, 1500]; // 2 retries on network error / timeout / 5xx / 429
export const CHAT_MAX = 20; // ~10 exchanges
export interface ChatItem { role: 'you' | 'bot'; text: string; at: string; device?: string; request_id?: string; event_id?: string; sender?: string }
/** A kitchen "show" panel (list, schedule, or image) currently on family displays. */
export interface ShowPanel {
  event_id: string;
  title: string;
  kind: ShowKind;
  items?: (string | { time: string; label: string })[];
  url?: string;
  duration_ms: number;
  dismissible: true;
  sender: string | null;
  received_at: string;
  until: number;
}

export class Desk extends DurableObject<Env> {
  askFetch: typeof fetch = (...a) => fetch(...a);
  askSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  starts: { count: number; cold: number; last_at: string | null; prev_at: string | null; last_kind: 'cold' | 'wake' | null } = { count: 0, cold: 0, last_at: null, prev_at: null, last_kind: null };
  lastAskAt = 0;
  lastFamilyAskAt = 0;
  chat: ChatItem[] = [];
  lastReply: LastReply | null = null;
  familySm: StateMachine = new StateMachine(null);
  familyWatchdogAt: number | null = null;
  familyCard: (Card & { until: number }) | null = null;
  familyQueue: Card[] = [];
  familyHistory: HistItem[] = [];
  familyPinned: HistItem[] = [];
  familyChat: ChatItem[] = [];
  familyShow: ShowPanel | null = null;
  board: BoardTile[] = [];
  timers: KitchenTimer[] = [];
  kitchen: KitchenSettings = { ...DEFAULT_KITCHEN_SETTINGS };
  talkBucket: Bucket = { tokens: 3, at: Date.now() };
  timerBucket: Bucket = { tokens: 15, at: Date.now() };
  /** v1.16.0 per-socket audio frame buckets (memory only; a call keeps the object awake). */
  private audioBuckets = new Map<string, Bucket>();
  /** Held GET /api/last-reply requests (Prefer: wait), woken when a reply arrives or is spoken. Memory only. */
  private replyWaiters = new Set<() => void>();
  private wakeReplyWaiters() { for (const wake of [...this.replyWaiters]) wake(); }

  sm!: StateMachine;
  seq = 0;
  notifyIds = new Map<string, unknown>();
  eventBucket: Bucket = { tokens: EVENT_RATE.burst, at: Date.now() };
  notifyBucket: Bucket = { tokens: NOTIFY_RATE.burst, at: Date.now() };
  watchdogAt: number | null = null;
  faceStateBucket: Bucket = { tokens: FACE_STATE_RATE.burst, at: Date.now() };
  liveFace: { state: FaceState; at: number } | null = null; // memory only (see header)
  liveConvo: { state: string; bot: string; you: string; reply: string; at: number } | null = null; // memory only, family lane
  card: (Card & { until: number }) | null = null; // card on screen; `until` includes the gap
  queue: Card[] = [];
  history: HistItem[] = []; // oldest first, max 20
  pinned: HistItem[] = []; // urgent, not dismissed, oldest first, max 10
  instanceId = crypto.randomUUID(); // changes after eviction/hibernation (tests use it)
  officeBucket: Bucket = { tokens: OFFICE_RATE.burst, at: Date.now() };

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING_FRAME, PONG_FRAME));
    ctx.blockConcurrencyWhile(async () => {
      const d = await ctx.storage.get<Stored>('desk');
      this.sm = new StateMachine(d?.sm ?? null);
      this.seq = d?.seq ?? 0;
      this.notifyIds = new Map(d?.notifyIds ?? []);
      this.watchdogAt = d?.watchdogAt ?? null;
      // Upgrading from v1.0 (no watchdogAt stored): derive it from the current state.
      if (d && d.watchdogAt === undefined && this.sm.current.state !== 'idle') this.watchdogAt = this.sm.current.since + IDLE_TIMEOUT_MS;
      this.card = d?.card ?? null;
      this.queue = d?.queue ?? [];
      this.history = d?.history ?? [];
      this.pinned = d?.pinned ?? [];
      this.chat = d?.chat ?? [];
      this.lastReply = toLastReply(d?.lastReply);
      const f = d?.family;
      this.familySm = new StateMachine(f?.sm ?? null);
      this.familyWatchdogAt = f?.watchdogAt ?? null;
      this.familyCard = f?.card ?? null;
      this.familyQueue = f?.queue ?? [];
      this.familyHistory = f?.history ?? [];
      this.familyPinned = f?.pinned ?? [];
      this.familyChat = f?.chat ?? [];
      this.familyShow = f?.show && typeof f.show.event_id === 'string' && f.show.until > Date.now() ? f.show : null;
      this.board = Array.isArray(f?.board) ? f.board.filter((t) => t && typeof t.event_id === 'string' && typeof t.sender === 'string' && typeof t.title === 'string' && typeof t.updated_at === 'string') : [];
      this.pruneBoard(Date.now());
      this.timers = Array.isArray(f?.timers) ? f.timers.filter((t) => t && typeof t.id === 'string' && typeof t.label === 'string' && Number.isFinite(t.ends_at)) : [];
      const k = kitchenSettingsSchema.safeParse(f?.kitchen ?? {});
      this.kitchen = { ...DEFAULT_KITCHEN_SETTINGS, ...(k.success ? k.data : {}) };
      // Object start accounting: a start with no surviving hibernated sockets is a cold start
      // (eviction, deploy, or a storage reset); a start with sockets is a hibernation wake.
      const st = (await ctx.storage.get<Desk['starts']>('starts')) ?? this.starts;
      const kind = ctx.getWebSockets().length > 0 ? 'wake' : 'cold';
      this.starts = { count: st.count + 1, cold: st.cold + (kind === 'cold' ? 1 : 0), last_at: new Date().toISOString(), prev_at: st.last_at, last_kind: kind };
      await ctx.storage.put('starts', this.starts);
      log('info', 'desk.start', { kind, count: this.starts.count, cold: this.starts.cold, sockets: ctx.getWebSockets().length });
    });
  }

  private secrets() { return [this.env.MCP_TOKEN, this.env.FACE_TOKEN, this.env.FAMILY_FACE_TOKEN, this.env.OFFICE_VIEW_TOKEN, this.env.HA_READ_TOKEN, this.env.HA_STATE_TOKEN, this.env.GROKBOT_WEBHOOK_URL, this.env.GROKBOT_WEBHOOK_KEY, this.env.FAMILY_WEBHOOK_URL, this.env.FAMILY_WEBHOOK_KEY, ...parseDeviceTokens(this.env.DEVICE_TOKENS).tokens.values()]; }
  private log(level: 'info' | 'warn' | 'error', msg: string, fields: Record<string, unknown> = {}) { log(level, msg, fields, this.secrets()); }

  private save() {
    const data: Stored = { sm: this.sm.toJSON(), seq: this.seq, notifyIds: [...this.notifyIds], watchdogAt: this.watchdogAt, card: this.card, queue: this.queue, history: this.history, pinned: this.pinned, chat: this.chat, lastReply: this.lastReply, family: { sm: this.familySm.toJSON(), watchdogAt: this.familyWatchdogAt, card: this.familyCard, queue: this.familyQueue, history: this.familyHistory, pinned: this.familyPinned, chat: this.familyChat, show: this.familyShow, board: this.board, timers: this.timers, kitchen: this.kitchen } };
    void this.ctx.storage.put('desk', data); // output gate holds replies until this is durable
  }

  private isFamilySender(name: string | null | undefined): boolean {
    return !!name && name.replace(/\s+/g, ' ').trim().toLowerCase() === FAMILY_SENDER.toLowerCase();
  }

  private familyWebhookReady(): boolean {
    const url = this.env.FAMILY_WEBHOOK_URL, key = configuredSecret(this.env.FAMILY_WEBHOOK_KEY) ?? (this.env.FAMILY_WEBHOOK_KEY || null);
    let okUrl = false;
    try { const u = new URL(url!); okUrl = u.protocol === 'https:' || (u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')); } catch { okUrl = false; }
    return !!(okUrl && key);
  }

  private armWatchdog(lane: FaceLane = 'main') {
    if (lane === 'family') this.familyWatchdogAt = this.familySm.current.state === 'idle' ? null : Date.now() + IDLE_TIMEOUT_MS;
    else this.watchdogAt = this.sm.current.state === 'idle' ? null : Date.now() + IDLE_TIMEOUT_MS;
    this.rearm();
  }

  private familyPinExpiry(): number | null {
    return this.familyPinned.length ? Date.parse(this.familyPinned[0].received_at) + PIN_TTL_MS : null;
  }

  /** One alarm for both jobs and both lanes: the earliest watchdog, card, or pin expiry. */
  private rearm() {
    const cardEnd = this.card && this.queue.length ? this.card.until : null;
    const familyCardEnd = this.familyCard && this.familyQueue.length ? this.familyCard.until : null;
    const showEnd = this.familyShow ? this.familyShow.until : null;
    const times = [this.watchdogAt, this.familyWatchdogAt, cardEnd, familyCardEnd, showEnd, this.pinExpiry(), this.familyPinExpiry(), this.boardExpiry(), this.convoExpiry(), this.timerExpiry()].filter((t): t is number => t !== null);
    if (times.length) void this.ctx.storage.setAlarm(Math.min(...times));
    else void this.ctx.storage.deleteAlarm();
  }

  private cardMessage(c: Card, lane: FaceLane = 'main') {
    const h = (this.history.find((x) => x.event_id === c.event_id) ?? this.familyHistory.find((x) => x.event_id === c.event_id));
    const queue = lane === 'family' ? this.familyQueue : this.queue;
    return { type: 'notify', event_id: c.event_id, urgent: false, title: c.title, body: c.body, duration_ms: c.duration_ms, sender: c.sender ? resolveSender(c.sender) : null, received_at: h?.received_at ?? new Date().toISOString(), queued: queue.length, speak: !!c.speak, mood: c.mood ?? null, ...(c.show_fallback ? { show_fallback: true } : {}) };
  }

  // ---------------------------------------------------------------- history + pinned urgent cards
  private pinExpiry(): number | null {
    return this.pinned.length ? Date.parse(this.pinned[0].received_at) + PIN_TTL_MS : null;
  }
  private historyNewestFirst(n = HISTORY_MAX, lane: FaceLane = 'main') {
    const hist = lane === 'family' ? this.familyHistory : this.history;
    return hist.slice(-n).reverse();
  }

  /** Remove a pinned card, mark it in history, and tell displays on that lane. Returns false if not pinned. */
  private unpin(eventId: string, reason: 'dismissed' | 'expired' | 'overflow', by: string | null = null, lane: FaceLane = 'main'): boolean {
    const pinned = lane === 'family' ? this.familyPinned : this.pinned;
    const history = lane === 'family' ? this.familyHistory : this.history;
    const i = pinned.findIndex((p) => p.event_id === eventId);
    if (i < 0) return false;
    pinned.splice(i, 1);
    const h = history.find((x) => x.event_id === eventId);
    if (h) { h.dismissed = true; h.dismissed_reason = reason; }
    this.broadcast({ type: 'dismissed', event_id: eventId, reason, by, pinned: pinned.length }, lane);
    return true;
  }
  private expirePins(upTo: number, lane: FaceLane = 'main') {
    const pinned = lane === 'family' ? this.familyPinned : this.pinned;
    for (const p of [...pinned]) if (Date.parse(p.received_at) + PIN_TTL_MS <= upTo) this.unpin(p.event_id, 'expired', null, lane);
  }

  /** Put a card on screen now, only for the displays that should see it. */
  private showCard(c: Card, now = Date.now(), lane: FaceLane = 'main'): number {
    if (lane === 'family') this.familyCard = { ...c, until: now + c.duration_ms + CARD_GAP_MS };
    else this.card = { ...c, until: now + c.duration_ms + CARD_GAP_MS };
    return this.broadcast(this.cardMessage(c, lane), this.notifyAudience(c, lane, !!c.any_lane));
  }

  /** Show the next queued card if the current one is finished. */
  private pumpCards(now: number, lane: FaceLane = 'main') {
    const card = lane === 'family' ? this.familyCard : this.card;
    const queue = lane === 'family' ? this.familyQueue : this.queue;
    if (card && now < card.until) return;
    if (lane === 'family') this.familyCard = null; else this.card = null;
    const next = queue.shift();
    if (next) this.showCard(next, now, lane);
  }

  // ---------------------------------------------------------------- display sockets
  private sockets(): { ws: WebSocket; att: Att }[] {
    return this.ctx.getWebSockets().map((ws) => ({ ws, att: ws.deserializeAttachment() as Att })).filter((x) => x.att && !x.att.closed && !x.att.bridge);
  }
  /** v1.15.0: authed Mac bridge sockets (role "bridge"). They get talk commands only, never display traffic. */
  private bridgeSockets(): { ws: WebSocket; att: Att }[] {
    return this.ctx.getWebSockets().map((ws) => ({ ws, att: ws.deserializeAttachment() as Att })).filter((x) => x.att && !x.att.closed && x.att.bridge && x.att.authed);
  }
  private allSockets(): { ws: WebSocket; att: Att }[] {
    return this.ctx.getWebSockets().map((ws) => ({ ws, att: ws.deserializeAttachment() as Att })).filter((x) => x.att && !x.att.closed);
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return new Response('expected websocket', { status: 426 });
    const all = this.allSockets();
    const now = Date.now();
    // Close sockets that never said hello (also catches ones that hibernated before the timer ran).
    for (const s of all) if (!s.att.authed && now - s.att.opened > HELLO_TIMEOUT_MS) this.closeWs(s.ws, 4408, 'hello_timeout');
    const live = this.allSockets();
    if (live.length >= MAX_SOCKETS || live.filter((s) => !s.att.authed).length >= MAX_PENDING) {
      this.log('warn', 'display.rejected_capacity', { sockets: live.length });
      return new Response('too many connections', { status: 503 });
    }
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    this.ctx.acceptWebSocket(server);
    const att: Att = { id: crypto.randomUUID(), authed: false, opened: now, last_ack: 0, tokens: SOCKET_RATE.burst, refill: now, dropped: 0 };
    server.serializeAttachment(att);
    setTimeout(() => {
      try { const a = server.deserializeAttachment() as Att; if (a && !a.authed) this.closeWs(server, 4408, 'hello_timeout'); } catch { /* already closed */ }
    }, HELLO_TIMEOUT_MS);
    return new Response(null, { status: 101, webSocket: client });
  }

  private send(ws: WebSocket, msg: unknown) { try { ws.send(JSON.stringify(msg)); } catch { /* closed */ } }
  private closeWs(ws: WebSocket, code: number, reason: string) {
    try {
      const a = ws.deserializeAttachment() as Att;
      if (a?.audio_call && !a.bridge) this.tellBridgeEnd(a.audio_call, 'ipad_disconnected');
      if (a) ws.serializeAttachment({ ...a, authed: false, closed: true, audio_call: undefined });
    } catch { /* ignore */ }
    try { ws.close(code, reason); } catch { /* ignore */ }
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const att = ws.deserializeAttachment() as Att;
    if (!att) return this.closeWs(ws, 4400, 'unknown_socket');
    const now = Date.now();
    if (typeof message !== 'string') return this.audioFrame(ws, att, message, now);
    const drop = (type: string) => {
      att.dropped++;
      ws.serializeAttachment(att);
      this.log('warn', 'display.message_dropped', { device_id: att.device_id ?? null, type, dropped: att.dropped });
      if (att.dropped >= MAX_DROPPED) this.closeWs(ws, 4429, 'too_many_invalid_messages');
    };
    // Per-connection rate limit (token bucket kept in the attachment, so it survives hibernation).
    const b = { tokens: att.tokens, at: att.refill };
    const allowed = take(b, SOCKET_RATE.perSec, SOCKET_RATE.burst, now);
    att.tokens = b.tokens; att.refill = b.at;
    if (!allowed) return drop('rate_limited');
    if (typeof message !== 'string') return drop('binary');
    if (message.length > MAX_FRAME) return drop('oversize');
    let raw: unknown;
    try { raw = JSON.parse(message); } catch { return drop('invalid_json'); }
    const type = raw && typeof raw === 'object' ? (raw as { type?: unknown }).type : undefined;
    const typeLabel = typeof type === 'string' ? sanitizeText(type, 24) : 'invalid';

    if (!att.authed) {
      if (now - att.opened > HELLO_TIMEOUT_MS) return this.closeWs(ws, 4408, 'hello_timeout');
      if (type !== 'hello') { this.send(ws, { type: 'error', reason: 'hello_required' }); return this.closeWs(ws, 4401, 'hello_required'); }
      const parsed = displayInboundSchema.safeParse(raw);
      if (!parsed.success || parsed.data.type !== 'hello') { this.send(ws, { type: 'error', reason: 'bad_hello' }); return this.closeWs(ws, 4400, 'bad_hello'); }
      return this.hello(ws, att, parsed.data);
    }

    if (!DISPLAY_INBOUND_TYPES.has(typeLabel) || type === 'hello') return drop(typeLabel);
    if (att.bridge && type !== 'ping' && type !== 'ack' && type !== 'call_status') return drop(typeLabel);
    if (!att.bridge && type === 'call_status') return drop(typeLabel);
    if ((type === 'call' || type === 'kitchen_pref') && att.lane !== 'family') return drop(typeLabel);
    const parsed = displayInboundSchema.safeParse(raw);
    if (!parsed.success) return drop(typeLabel);
    const m = parsed.data;
    if (m.type === 'ack') att.last_ack = Math.min(m.seq, this.seq);
    else if (m.type === 'ping') this.send(ws, { type: 'pong', seq: this.seq, ts: Math.floor(now / 1000) });
    else if (m.type === 'dismiss') {
      ws.serializeAttachment(att);
      const lane: FaceLane = att.lane === 'family' ? 'family' : 'main';
      this.expirePins(now, lane);
      const unpinned = this.unpin(m.event_id, 'dismissed', att.device_id ?? null, lane);
      const clearedShow = this.clearShow(m.event_id, 'dismissed', att.device_id ?? null, !unpinned);
      const clearedTimer = lane === 'family' && this.removeTimers((t) => t.id === m.event_id, 'dismissed', att.device_id ?? null) > 0;
      if (clearedTimer) this.log('info', 'timer.dismissed', { device_id: att.device_id ?? null });
      if (unpinned || clearedShow || clearedTimer) {
        this.log('info', 'notify.dismissed', { device_id: att.device_id ?? null, lane, show: clearedShow });
        this.rearm();
      }
      this.save(); // unknown/already-dismissed ids are ignored (another display may have won the race)
      return;
    } else if (m.type === 'spoken') {
      ws.serializeAttachment(att);
      // First face to finish wins; reports for an older or unknown reply are ignored.
      const r = this.lastReply;
      if (r && r.event_id === m.event_id && !r.spoken_at) {
        r.spoken_at = now;
        this.log('info', 'reply.spoken', { device_id: att.device_id ?? null, after_ms: now - r.ts });
        this.save();
        this.wakeReplyWaiters();
      }
      return;
    } else if (m.type === 'call') {
      ws.serializeAttachment(att);
      return m.action === 'start' ? this.ipadCallStart(ws, att, now) : this.ipadCallEnd(ws, att, 'ended_on_ipad');
    } else if (m.type === 'kitchen_pref') {
      ws.serializeAttachment(att);
      await this.kitchenSettings({ talk_audio: m.talk_audio });
      this.log('info', 'kitchen.talk_audio', { device_id: att.device_id ?? null, talk_audio: m.talk_audio });
      return;
    } else if (m.type === 'call_status') {
      ws.serializeAttachment(att);
      return this.bridgeCallStatus(m.call_id, m.status, m.reason);
    } else if (m.type === 'health') {
      // v1.6.7: kept on the socket only (memory + attachment); logged when it changes.
      const was = att.voice?.status;
      att.voice = { status: m.local_voice, ms: m.ms, at: now };
      if (was !== m.local_voice) this.log(m.local_voice === 'ok' ? 'info' : 'warn', 'display.local_voice', { device_id: att.device_id ?? null, status: m.local_voice, was: was ?? null, ms: m.ms });
    }
    ws.serializeAttachment(att);
  }

  private async hello(ws: WebSocket, att: Att, h: { device_id: string; role: string; token: string; fw?: string; last_seq?: number }) {
    const { tokens: devices, error } = parseDeviceTokens(this.env.DEVICE_TOKENS);
    if (error) this.log('error', 'config.device_tokens', { problem: error });
    let ok = false;
    if (h.role === 'bridge') {
      // v1.15.0: the Mac Echo bridge authenticates with HA_STATE_TOKEN (its only credential) and only receives talk commands.
      const st = configuredSecret(this.env.HA_STATE_TOKEN);
      const others = [this.env.MCP_TOKEN, this.env.FACE_TOKEN, this.env.FAMILY_FACE_TOKEN, this.env.HA_READ_TOKEN, ...parseDeviceTokens(this.env.DEVICE_TOKENS).tokens.values()];
      const okB = !!st && !others.includes(st) && (await safeEqual(h.token, st));
      if (!okB) {
        this.log('warn', 'bridge.auth_failed', { device_id: h.device_id });
        this.send(ws, { type: 'error', reason: 'unauthorized' });
        return this.closeWs(ws, 4401, 'unauthorized');
      }
      for (const s of this.bridgeSockets()) if (s.ws !== ws) this.closeWs(s.ws, 4409, 'replaced');
      Object.assign(att, { authed: true, bridge: true, device_id: h.device_id, role: 'bridge', fw: h.fw ? sanitizeText(h.fw, 32) : undefined, connected_at: new Date().toISOString(), last_ack: this.seq });
      ws.serializeAttachment(att);
      this.log('info', 'bridge.connected', { device_id: h.device_id });
      this.send(ws, { type: 'snapshot', role: 'bridge', seq: this.seq, ts: Math.floor(Date.now() / 1000), heartbeat: { ping: PING_FRAME, interval_s: 30 } });
      this.broadcast({ type: 'bridge', connected: true }, 'family');
      return;
    }
    if (h.role === 'esp32') {
      const expected = devices.get(h.device_id);
      ok = expected ? await safeEqual(h.token, expected) : (await safeEqual(h.token, 'x'.repeat(32)), false); // same work either way
    } else {
      const lane = await matchDisplayToken(this.env, h.token);
      const familyFw = typeof h.fw === 'string' && h.fw.toLowerCase().startsWith('family-face');
      // A browser face may not borrow a device's identity. The family token only works on the
      // family face (fw starts with family-face-); the workshop token is refused there.
      ok = !!lane && !devices.has(h.device_id) && (lane === 'family' ? familyFw : !familyFw);
      if (ok && lane) att.lane = lane;
    }
    if (ok && (await isStateToken(this.env, h.token))) ok = false; // HA_STATE_TOKEN is for /api/face-state only
    if (!ok) {
      this.log('warn', 'display.auth_failed', { role: h.role, device_id: h.device_id });
      this.send(ws, { type: 'error', reason: 'unauthorized' });
      return this.closeWs(ws, 4401, 'unauthorized');
    }
    const lane: FaceLane = att.lane === 'family' ? 'family' : 'main';
    // One live socket per device_id: the newest wins.
    for (const s of this.sockets()) if (s.ws !== ws && s.att.authed && s.att.device_id === h.device_id) this.closeWs(s.ws, 4409, 'replaced');
    Object.assign(att, { authed: true, device_id: h.device_id, role: h.role, lane, fw: h.fw ? sanitizeText(h.fw, 32) : undefined, connected_at: new Date().toISOString(), last_ack: Math.min(h.last_seq ?? 0, this.seq) });
    ws.serializeAttachment(att);
    this.log('info', 'display.connected', { device_id: h.device_id, role: h.role, lane, last_seq: h.last_seq ?? null, seq: this.seq });
    // Snapshot of the present: reconnecting displays jump to now instead of replaying old transitions.
    // Family faces only see Family-lane state, chat, and cards — never workshop traffic.
    const now2 = Date.now();
    const sm = lane === 'family' ? this.familySm : this.sm;
    const card = lane === 'family' ? this.familyCard : this.card;
    const queue = lane === 'family' ? this.familyQueue : this.queue;
    const pinned = lane === 'family' ? this.familyPinned : this.pinned;
    const chat = lane === 'family' ? this.familyChat : this.chat;
    const onScreen = card && now2 < card.until - CARD_GAP_MS ? { ...this.cardMessage(card, lane), type: undefined, remaining_ms: card.until - CARD_GAP_MS - now2 } : null;
    const show = lane === 'family' ? this.showMessage(now2) : null;
    this.send(ws, { type: 'snapshot', ...sm.snapshot(), sender: resolveSender(sm.current.sender), notify: onScreen, notify_queued: queue.length, pinned, history: this.historyNewestFirst(HISTORY_MAX, lane), chat, show, ...(lane === 'family' ? { board: this.boardSnapshot(now2), family_connected: this.familyWebhookReady(), convo: this.liveConvoNow(now2), timers: this.publicTimers(now2), kitchen: this.kitchen, bridge_connected: this.bridgeSockets().length > 0, server_now: now2 } : {}), face_state: lane === 'main' ? this.liveFaceNow(now2) : null, lane, seq: this.seq, ts: Math.floor(Date.now() / 1000), heartbeat: { ping: PING_FRAME, interval_s: 30 } });
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    const att = ws.deserializeAttachment() as Att | null;
    if (att?.authed) this.log('info', att.bridge ? 'bridge.disconnected' : 'display.disconnected', { device_id: att.device_id, code });
    if (att?.authed && att.bridge) {
      try { ws.serializeAttachment({ ...att, authed: false, closed: true }); } catch { /* ignore */ }
      this.broadcast({ type: 'bridge', connected: this.bridgeSockets().some((b) => b.ws !== ws) }, 'family');
      // The bridge's link to us drops now and then (it reconnects in ~2 s and keeps the call), so give an
      // iPad-audio call a grace period instead of hanging up at once. Audio resumes on the new bridge socket.
      if (!this.bridgeSockets().some((b) => b.ws !== ws) && this.familyCallSockets().length) {
        setTimeout(() => { if (!this.bridgeSockets().length) this.endAllIpadCalls('bridge_disconnected'); }, BRIDGE_GRACE_MS);
      }
    } else if (att?.audio_call) {
      // v1.16.0: the iPad page went away (reload, closed, network) mid-call: hang up on the Mac too.
      this.tellBridgeEnd(att.audio_call, 'ipad_disconnected');
      try { ws.serializeAttachment({ ...att, audio_call: undefined }); } catch { /* ignore */ }
    }
    if (att) this.audioBuckets.delete(att.id);
    try { ws.close(code === 1005 || code === 1006 ? 1000 : code, 'closed'); } catch { /* ignore */ }
  }

  async webSocketError(ws: WebSocket): Promise<void> { try { ws.close(1011, 'error'); } catch { /* ignore */ } }

  /** Lanes a notify/show should be stored on, from the optional `target` field. */
  private lanesForNotify(target: NotifyTarget | undefined, senderName: string | null): FaceLane[] {
    const t = normalizeNotifyTarget(target);
    if (t === 'all') return ['main', 'family'];
    if (t === 'kitchen') return ['family'];
    return [this.isFamilySender(senderName) ? 'family' : 'main'];
  }

  /**
   * Who should receive a notify/card/show.
   * `lanes` is the destination set. A device_id, if set, further filters to that display.
   * Historic: an omitted target plus a device_id still reaches that device even if it is on the other lane
   * (e.g. Grok Bot sending to kitchen-ipad). An explicit target does not cross lanes.
   */
  private notifyAudience(c: { device_id?: string }, lanes: FaceLane | FaceLane[], deviceAnyLane = false): (att: Att) => boolean {
    const wanted = new Set(Array.isArray(lanes) ? lanes : [lanes]);
    const target = c.device_id;
    return (att) => {
      if (!att.authed) return false;
      const attLane: FaceLane = att.lane === 'family' ? 'family' : 'main';
      if (target && att.device_id === target) return deviceAnyLane || wanted.has(attLane);
      if (target) return false;
      return wanted.has(attLane);
    };
  }

  private showMessage(at = Date.now()) {
    const s = this.familyShow;
    if (!s || at >= s.until) return null;
    return {
      type: 'show' as const,
      event_id: s.event_id,
      title: s.title,
      kind: s.kind,
      ...(s.items ? { items: s.items } : {}),
      ...(s.url ? { url: s.url } : {}),
      duration_ms: s.duration_ms,
      remaining_ms: Math.max(0, s.until - at),
      dismissible: true,
      sender: s.sender ? resolveSender(s.sender) : null,
      received_at: s.received_at,
    };
  }

  /** Hide a kitchen show panel. If `broadcast` is false, a dismissed frame was already sent (e.g. unpin). */
  private clearShow(eventId: string, reason: 'dismissed' | 'expired' | 'replaced', by: string | null = null, broadcast = true): boolean {
    if (!this.familyShow || this.familyShow.event_id !== eventId) return false;
    this.familyShow = null;
    if (broadcast) this.broadcast({ type: 'dismissed', event_id: eventId, reason, by, show: true }, 'family');
    return true;
  }

  // ---------------------------------------------------------------- kitchen bot board (shared tiles, one per sender)
  private boardExpiry(): number | null {
    if (!this.board.length) return null;
    let oldest = Infinity;
    for (const t of this.board) {
      const at = Date.parse(t.updated_at);
      if (Number.isFinite(at) && at < oldest) oldest = at;
    }
    return oldest === Infinity ? null : oldest + BOARD_DROP_MS;
  }

  private pruneBoard(now = Date.now()): number {
    const before = this.board.length;
    this.board = this.board.filter((t) => {
      const at = Date.parse(t.updated_at);
      return Number.isFinite(at) && now - at < BOARD_DROP_MS;
    });
    return before - this.board.length;
  }

  private sortBoard() {
    this.board.sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at));
    while (this.board.length > BOARD_MAX_TILES) this.board.pop();
  }

  private publicTile(t: BoardTile, now = Date.now()) {
    const at = Date.parse(t.updated_at);
    return {
      event_id: t.event_id,
      sender: resolveSender(t.sender),
      title: t.title,
      body: t.body,
      ...(t.items?.length ? { items: t.items } : {}),
      priority: t.priority,
      updated_at: t.updated_at,
      stale: Number.isFinite(at) && now - at >= BOARD_STALE_MS,
    };
  }

  private boardSnapshot(now = Date.now()) {
    this.pruneBoard(now);
    this.sortBoard();
    return {
      tiles: this.board.map((t) => this.publicTile(t, now)),
      stale_ms: BOARD_STALE_MS,
      drop_ms: BOARD_DROP_MS,
    };
  }

  private boardMessage(now = Date.now(), extra: Record<string, unknown> = {}) {
    return { type: 'board' as const, ...this.boardSnapshot(now), ...extra };
  }

  /** Update or clear a sender's kitchen tile. Does not touch Family chat. */
  private applyBoard(input: {
    event_id: string;
    sender: string;
    title?: string;
    body?: string;
    items?: string[];
    priority?: BoardPriority;
    clear?: boolean;
    alert?: boolean;
  }, now = Date.now()): { ok: true; sender: string; cleared: boolean; tiles: number; seq: number; alert: boolean } {
    const sender = resolveSender(input.sender).name;
    const key = sender.toLowerCase();
    this.pruneBoard(now);
    if (input.clear) {
      this.board = this.board.filter((t) => t.sender.toLowerCase() !== key);
      this.sortBoard();
      const seq = this.broadcast(this.boardMessage(now, { updated: null, cleared: { sender, event_id: input.event_id }, alert: null }), 'family');
      this.rearm();
      return { ok: true, sender, cleared: true, tiles: this.board.length, seq, alert: false };
    }
    const title = sanitizeText(input.title ?? '', LIMITS.notifyTitle);
    const body = sanitizeText(input.body ?? '', LIMITS.notifyBody);
    const items = (input.items ?? []).map((it) => sanitizeText(it, LIMITS.showItem)).filter(Boolean).slice(0, LIMITS.boardItems);
    const tile: BoardTile = {
      event_id: input.event_id,
      sender,
      title,
      body,
      ...(items.length ? { items } : {}),
      priority: input.priority === 'alert' ? 'alert' : 'normal',
      updated_at: new Date(now).toISOString(),
    };
    this.board = this.board.filter((t) => t.sender.toLowerCase() !== key);
    this.board.unshift(tile);
    this.sortBoard();
    const alert = input.alert === true || tile.priority === 'alert';
    const alertMsg = alert ? { event_id: tile.event_id, title: tile.title, body: tile.body, sender: resolveSender(sender), duration_ms: BOARD_ALERT_MS } : null;
    const seq = this.broadcast(this.boardMessage(now, { updated: this.publicTile(tile, now), cleared: null, alert: alertMsg }), 'family');
    this.rearm();
    return { ok: true, sender, cleared: false, tiles: this.board.length, seq, alert };
  }

  private pinToBoard(opts: { event_id: string; senderName: string | null; title: string; body: string; items?: (string | { time: string; label: string })[]; urgent?: boolean; lanes: FaceLane[] }) {
    if (!opts.lanes.includes('family')) return;
    const items = opts.items?.length ? opts.items.map((it) => typeof it === 'string' ? it : `${it.time} ${it.label}`).slice(0, LIMITS.boardItems) : undefined;
    this.applyBoard({
      event_id: opts.event_id,
      sender: opts.senderName || DEFAULT_SENDER,
      title: opts.title,
      body: opts.body,
      ...(items?.length ? { items } : {}),
      priority: opts.urgent ? 'alert' : 'normal',
    });
  }

  /** Sequenced message to authenticated displays. `to` is a lane (default main) or a predicate. */
  private broadcast(msg: Record<string, unknown>, to: FaceLane | ((att: Att) => boolean) = 'main'): number {
    this.seq += 1;
    const payload = JSON.stringify({ ...msg, seq: this.seq, ts: Math.floor(Date.now() / 1000) });
    const pred = typeof to === 'function' ? to : ((att: Att) => att.authed && (att.lane === 'family' ? 'family' : 'main') === to);
    for (const { ws, att } of this.sockets()) if (att.authed && pred(att)) { try { ws.send(payload); } catch { /* closed */ } }
    return this.seq;
  }

  private stateMessage(lane: FaceLane = 'main') {
    const c = (lane === 'family' ? this.familySm : this.sm).current;
    return { type: 'state', state: c.state, expression: c.expression, origin: c.origin, request_id: c.request_id, detail: c.detail, sender: resolveSender(c.sender) };
  }

  // ---------------------------------------------------------------- RPC from the Worker (MCP tools)
  async robotEvent(input: unknown) {
    const parsed = robotEventSchema.safeParse(input);
    if (!parsed.success) return { ok: false, reason: 'invalid_input', error: formatZodError(parsed.error) };
    if (!take(this.eventBucket, EVENT_RATE.perSec, EVENT_RATE.burst, Date.now())) return { ok: false, reason: 'rate_limited' };
    const e = parsed.data;
    const senderName = resolveSender(e.sender || e.bot).name;
    const dest = normalizeNotifyTarget(e.target);
    let res: { ok: true; applied: boolean; applied_state: string; applied_expression: string; duplicate: boolean; reason: string; seq?: number; convo?: boolean } = {
      ok: true, applied: false, applied_state: e.state, applied_expression: e.expression || 'neutral', duplicate: false, reason: 'kitchen_only',
    };
    if (dest === 'kitchen') {
      const convo = this.applyKitchenConvo({
        state: this.convoStateFromEvent(e.state),
        bot: resolveSender(e.bot || e.sender).name,
        you: e.you, reply: e.reply ?? e.detail,
      });
      return { ...res, applied: true, reason: 'applied', applied_state: convo.state, convo: true, displays: convo.displays };
    }
    if (dest === 'all') {
      this.applyKitchenConvo({
        state: this.convoStateFromEvent(e.state),
        bot: resolveSender(e.bot || e.sender).name,
        you: e.you, reply: e.reply ?? e.detail,
      });
    }
    const lane: FaceLane = this.isFamilySender(senderName) ? 'family' : 'main';
    const sm = lane === 'family' ? this.familySm : this.sm;
    const applied = sm.apply({ ...e, detail: e.detail ? sanitizeText(e.detail, LIMITS.detail) : '', sender: senderName });
    res = applied.res;
    if (applied.changed) {
      res.seq = this.broadcast(this.stateMessage(lane), lane);
      this.armWatchdog(lane);
    }
    this.save();
    return dest === 'all' ? { ...res, convo: true } : res;
  }

  private pushChat(c: ChatItem) {
    this.chat.push(c);
    while (this.chat.length > CHAT_MAX) this.chat.shift();
  }

  private pushChatOn(lane: FaceLane, c: ChatItem) {
    const chat = lane === 'family' ? this.familyChat : this.chat;
    chat.push(c);
    while (chat.length > CHAT_MAX) chat.shift();
  }

  /** Face -> Grok Bot or Family: rate-limited, forwarded to that bot's webhook routine. Never logs the text, URL or key. */
  async ask(input: unknown, lane: FaceLane = 'main'): Promise<{ ok: boolean; status: number; reason?: string; request_id?: string; retry_after_ms?: number }> {
    const i = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
    if (typeof i.text !== 'string') return { ok: false, status: 400, reason: 'invalid_input' };
    if (i.text.length > ASK_MAX_CHARS) return { ok: false, status: 413, reason: 'too_long' };
    const text = sanitizeText(i.text, ASK_MAX_CHARS);
    if (!text) return { ok: false, status: 400, reason: 'empty' };
    const device = typeof i.device === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(i.device) ? i.device : (lane === 'family' ? 'family-face' : 'browser-face');
    const voice = i.voice === true;
    // v1.6.4 conversation mode: tell the routine this is messy speech-to-text that wants a short spoken reply.
    const mode = voice && (i.mode === 'conversation' || i.mode === 'conversation_followup') ? i.mode : null;
    const url = lane === 'family' ? this.env.FAMILY_WEBHOOK_URL : this.env.GROKBOT_WEBHOOK_URL;
    const rawKey = lane === 'family' ? this.env.FAMILY_WEBHOOK_KEY : this.env.GROKBOT_WEBHOOK_KEY;
    const key = configuredSecret(rawKey) ?? (rawKey || null);
    let okUrl = false;
    try { const u = new URL(url!); okUrl = u.protocol === 'https:' || (u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')); } catch { okUrl = false; }
    if (!okUrl || !key) { this.log('error', lane === 'family' ? 'config.family_webhook_missing' : 'config.ask_webhook_missing', {}); return { ok: false, status: 503, reason: 'not_configured' }; }
    const now = Date.now();
    const lastAt = lane === 'family' ? this.lastFamilyAskAt : this.lastAskAt;
    if (now - lastAt < ASK_MIN_INTERVAL_MS) return { ok: false, status: 429, reason: 'rate_limited', retry_after_ms: ASK_MIN_INTERVAL_MS - (now - lastAt) };
    if (lane === 'family') this.lastFamilyAskAt = now; else this.lastAskAt = now;
    const request_id = crypto.randomUUID();
    const at = new Date(now).toISOString();
    this.pushChatOn(lane, { role: 'you', text, at, device, request_id });
    this.broadcast({ type: 'chat', role: 'you', text, at, device, request_id }, lane);
    const sender = lane === 'family' ? FAMILY_SENDER : DEFAULT_SENDER;
    const sm = lane === 'family' ? this.familySm : this.sm;
    const { changed } = sm.apply({ event_id: crypto.randomUUID(), state: 'thinking', origin: 'desktop', request_id: null, detail: lane === 'family' ? 'Asking Family…' : 'Asking Grok Bot…', sender } as any);
    if (changed) { this.broadcast(this.stateMessage(lane), lane); this.armWatchdog(lane); }
    this.save();
    // Same payload + auth as the v0.3 Mac bridge (bridge/src/voice-in.js + outbox.js): Authorization: Bearer <key>.
    const payload = { schema: 1, source: lane === 'family' ? 'grok-desk-bot-family' : 'grok-desk-bot', device_id: device, request_id, sent_at: at, transcript: text, stt_confidence: null, input: voice ? 'voice' : 'text',
      ...(mode ? { mode, reply_style: 'spoken', hint: 'Voice conversation via speech-to-text: interpret intent loosely (ignore recognition errors and filler), reply short, casual and spoken-style, no markdown or lists.' } : {}) };
    let result: 'ok' | 'http_error' | 'timeout' | 'error' = 'error', http = 0, attempts = 0;
    for (;;) {
      attempts++;
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), ASK_TIMEOUT_MS);
      http = 0;
      try {
        const res = await this.askFetch(url!, { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': `grok-desk-bot/${VERSION}`, authorization: `Bearer ${key}`, 'idempotency-key': request_id }, body: JSON.stringify(payload), signal: ac.signal, redirect: 'manual' });
        http = res.status;
        try { await res.body?.cancel(); } catch { /* ignore */ }
        result = res.ok ? 'ok' : 'http_error';
      } catch { result = ac.signal.aborted ? 'timeout' : 'error'; } finally { clearTimeout(timer); }
      const retryable = result === 'timeout' || result === 'error' || (result === 'http_error' && (http >= 500 || http === 429));
      if (result === 'ok' || !retryable || attempts > ASK_RETRY_DELAYS_MS.length) break;
      this.log('warn', 'ask.retry', { attempt: attempts, result, http });
      await this.askSleep(ASK_RETRY_DELAYS_MS[attempts - 1]);
    }
    this.log(result === 'ok' ? 'info' : 'warn', 'ask.forward', { result, http, attempts, chars: text.length, device_id: device });
    if (result !== 'ok') {
      const sm2 = lane === 'family' ? this.familySm : this.sm;
      const r2 = sm2.apply({ event_id: crypto.randomUUID(), state: 'error', origin: 'desktop', request_id: null, detail: lane === 'family' ? 'Could not reach Family' : 'Could not reach Grok Bot', sender: lane === 'family' ? FAMILY_SENDER : resolveSender(DEFAULT_SENDER).name } as any);
      if (r2.changed) { this.broadcast(this.stateMessage(lane), lane); this.armWatchdog(lane); }
      this.save();
      return { ok: false, status: 502, reason: 'forward_failed', request_id };
    }
    return { ok: true, status: 202, request_id };
  }

  async robotNotify(input: unknown) {
    const parsed = robotNotifySchema.safeParse(input);
    if (!parsed.success) return { ok: false, reason: 'invalid_input', error: formatZodError(parsed.error) };
    const n = parsed.data;
    const cached = this.notifyIds.get(n.event_id);
    if (cached) return { ...(cached as object), duplicate: true };
    if (!take(this.notifyBucket, NOTIFY_RATE.perMin / 60, NOTIFY_RATE.burst, Date.now())) return { ok: false, reason: 'rate_limited' };
    let title = sanitizeText(n.title, LIMITS.notifyTitle);
    const speak = n.speak === true;
    if (!speak && (n.body ?? '').length > LIMITS.notifyBody) return { ok: false, reason: 'invalid_input', error: `body: at most ${LIMITS.notifyBody} chars (up to ${LIMITS.speakBody} with speak: true)` };
    let body = sanitizeText(n.body ?? '', speak ? LIMITS.speakBody : LIMITS.notifyBody);
    // No sender given: accept a "<Known sender>: ..." prefix from a bot on the old schema.
    // Otherwise the card has no sender chip (notify does not default to "Grok Bot").
    let senderName: string | null = n.sender ? resolveSender(n.sender).name : null;
    if (!senderName) ({ sender: senderName, title, body } = senderFromPrefix(title, body));
    if (!title) return { ok: false, reason: 'invalid_input', error: 'title: empty after removing control characters' };
    const u = urgencyFromTitle(title);
    title = u.title;
    const urgent = n.urgent ?? u.urgent; // an explicit urgent:false wins over the heuristic
    const result = this.deliverNotify({
      event_id: n.event_id,
      title,
      body,
      senderName,
      speak,
      urgent,
      duration_ms: n.duration_ms,
      mood: n.mood,
      device_id: typeof n.device_id === 'string' ? n.device_id : undefined,
      target: n.target,
      pin: n.pin === true,
    });
    this.notifyIds.set(n.event_id, result);
    while (this.notifyIds.size > 64) this.notifyIds.delete(this.notifyIds.keys().next().value as string);
    this.save();
    return result;
  }

  /**
   * Store and broadcast a notify on one or more lanes. Caller handles rate limit, sanitizing,
   * and notifyIds (so robot_show can attach a fallback notify to the same event_id).
   */
  private deliverNotify(n: {
    event_id: string;
    title: string;
    body: string;
    senderName: string | null;
    speak: boolean;
    urgent?: boolean;
    duration_ms?: number;
    mood?: string;
    device_id?: string;
    target?: NotifyTarget;
    show_fallback?: boolean;
    pin?: boolean;
    board_items?: (string | { time: string; label: string })[];
  }) {
    const target = n.device_id;
    const lanes = this.lanesForNotify(n.target, n.senderName);
    const deviceAnyLane = n.target === undefined && !!target;
    const speak = n.speak;
    const urgent = n.urgent === true;
    const now0 = Date.now();
    for (const lane of lanes) this.expirePins(now0, lane);
    const item: HistItem = { event_id: n.event_id, sender: n.senderName ? resolveSender(n.senderName) : null, title: n.title, body: n.body, urgent, received_at: new Date(now0).toISOString(), dismissed: false, ...(speak ? { speak: true } : {}), ...(n.mood ? { mood: n.mood } : {}), ...(target ? { device_id: target } : {}) };
    if (speak) {
      const text = n.body ? `${n.title}${/[.!?:]$/.test(n.title) ? '' : '.'} ${n.body}` : n.title;
      for (const lane of lanes) this.pushChatOn(lane, { role: 'bot', text, at: item.received_at, event_id: n.event_id, ...(n.senderName ? { sender: n.senderName } : {}) });
      // Home Assistant polls GET /api/last-reply to learn when Grok Bot finished a spoken reply.
      if (lanes.includes('main') && n.senderName === DEFAULT_SENDER) { this.lastReply = { reply: text, ts: now0, event_id: n.event_id, spoken_at: null }; this.wakeReplyWaiters(); }
    }
    if (n.pin) this.pinToBoard({ event_id: n.event_id, senderName: n.senderName, title: n.title, body: n.body, items: n.board_items, urgent, lanes });
    const audience = this.notifyAudience({ device_id: target }, lanes, deviceAnyLane);
    const displays = this.sockets().filter((s) => audience(s.att)).length;
    const extra = n.show_fallback ? { show_fallback: true } : {};
    if (urgent) {
      let droppedPin: string | null = null;
      let pinnedCount = 0;
      for (const lane of lanes) {
        const pinned = lane === 'family' ? this.familyPinned : this.pinned;
        const history = lane === 'family' ? this.familyHistory : this.history;
        history.push({ ...item });
        while (history.length > HISTORY_MAX) history.shift();
        pinned.push({ ...item });
        if (pinned.length > PINNED_MAX) { droppedPin = pinned[0].event_id; this.unpin(droppedPin, 'overflow', null, lane); }
        pinnedCount += pinned.length;
      }
      const seq = this.broadcast({ type: 'notify', event_id: item.event_id, urgent: true, title: n.title, body: n.body, duration_ms: null, sender: item.sender, received_at: item.received_at, pinned: pinnedCount, speak, mood: n.mood ?? null, ...extra }, audience);
      this.rearm();
      return { ok: true, shown: displays > 0, displays, urgent: true, pinned: pinnedCount, queued: false, queue_position: 0, seq, title: n.title, body: n.body, sender: n.senderName, duplicate: false, ...(droppedPin ? { dropped_oldest_pinned: true } : {}) };
    }
    const card: Card = { title: n.title, body: n.body, duration_ms: n.duration_ms ?? (speak ? LIMITS.notifyMaxMs : LIMITS.notifyDefaultMs), sender: n.senderName, event_id: n.event_id, ...(speak ? { speak: true } : {}), ...(n.mood ? { mood: n.mood } : {}), ...(target ? { device_id: target } : {}), ...(deviceAnyLane ? { any_lane: true } : {}), ...(n.show_fallback ? { show_fallback: true } : {}) };
    const now = Date.now();
    let seq: number | null = null;
    let dropped: string | null = null;
    let position = 0;
    for (const lane of lanes) {
      const history = lane === 'family' ? this.familyHistory : this.history;
      const queue = lane === 'family' ? this.familyQueue : this.queue;
      history.push({ ...item });
      while (history.length > HISTORY_MAX) history.shift();
      this.pumpCards(now, lane);
      const onScreen = lane === 'family' ? this.familyCard : this.card;
      if (!onScreen) seq = this.showCard(card, now, lane);
      else {
        queue.push(card);
        if (queue.length > CARD_QUEUE_MAX) dropped = queue.shift()!.event_id;
        if (dropped) this.log('info', 'notify.queue_dropped_oldest', { queue: queue.length, lane });
        if (seq === null) position = Math.max(position, queue.findIndex((q) => q.event_id === n.event_id) + 1);
      }
    }
    this.rearm();
    return { ok: true, shown: displays > 0, displays, urgent: false, queued: seq === null, queue_position: seq === null ? position : 0, seq, title: n.title, body: n.body, sender: n.senderName, duplicate: false, ...(dropped ? { dropped_oldest: true } : {}) };
  }

  async robotShow(input: unknown) {
    const parsed = robotShowSchema.safeParse(input);
    if (!parsed.success) return { ok: false, reason: 'invalid_input', error: formatZodError(parsed.error) };
    const n = parsed.data;
    const cached = this.notifyIds.get(n.event_id);
    if (cached) return { ...(cached as object), duplicate: true };
    const kind = n.kind;
    let items: (string | { time: string; label: string })[] | undefined;
    let url: string | undefined;
    if (kind === 'list') {
      if (!n.items?.length) return { ok: false, reason: 'invalid_input', error: 'items: required for kind=list' };
      if (n.url) return { ok: false, reason: 'invalid_input', error: 'url: not allowed for kind=list' };
      const raw: string[] = [];
      for (const it of n.items) {
        if (typeof it !== 'string') return { ok: false, reason: 'invalid_input', error: 'items: list entries must be strings' };
        const t = sanitizeText(it, LIMITS.showItem);
        if (!t) return { ok: false, reason: 'invalid_input', error: 'items: empty after removing control characters' };
        raw.push(t);
      }
      items = raw;
    } else if (kind === 'schedule') {
      if (!n.items?.length) return { ok: false, reason: 'invalid_input', error: 'items: required for kind=schedule' };
      if (n.url) return { ok: false, reason: 'invalid_input', error: 'url: not allowed for kind=schedule' };
      const raw: { time: string; label: string }[] = [];
      for (const it of n.items) {
        if (typeof it === 'string' || !it || typeof it !== 'object') return { ok: false, reason: 'invalid_input', error: 'items: schedule entries must be {time, label}' };
        const time = sanitizeText(it.time, LIMITS.showTime);
        const label = sanitizeText(it.label, LIMITS.showLabel);
        if (!time || !label) return { ok: false, reason: 'invalid_input', error: 'items: time and label are required' };
        raw.push({ time, label });
      }
      items = raw;
    } else {
      if (n.items) return { ok: false, reason: 'invalid_input', error: 'items: not allowed for kind=image' };
      const href = typeof n.url === 'string' ? httpsImageUrl(n.url) : null;
      if (!href) return { ok: false, reason: 'invalid_input', error: 'url: must be an https URL' };
      url = href;
    }
    if (!take(this.notifyBucket, NOTIFY_RATE.perMin / 60, NOTIFY_RATE.burst, Date.now())) return { ok: false, reason: 'rate_limited' };
    const title = sanitizeText(n.title, LIMITS.notifyTitle);
    if (!title) return { ok: false, reason: 'invalid_input', error: 'title: empty after removing control characters' };
    const senderName: string | null = n.sender ? resolveSender(n.sender).name : null;
    const body = showFallbackBody(kind, items, url);
    const speak = n.speak === true;
    const now = Date.now();
    const duration_ms = n.duration_ms ?? LIMITS.showDefaultMs;
    if (this.familyShow) this.clearShow(this.familyShow.event_id, 'replaced', null, true);
    this.familyShow = {
      event_id: n.event_id,
      title,
      kind,
      ...(items ? { items } : {}),
      ...(url ? { url } : {}),
      duration_ms,
      dismissible: true,
      sender: senderName,
      received_at: new Date(now).toISOString(),
      until: now + duration_ms,
    };
    const showSeq = this.broadcast({ ...this.showMessage(now)!, type: 'show' }, 'family');
    const notify = this.deliverNotify({
      event_id: n.event_id,
      title,
      body,
      senderName,
      speak,
      urgent: false,
      duration_ms: Math.min(duration_ms, LIMITS.notifyMaxMs),
      target: 'kitchen',
      show_fallback: true,
      pin: n.pin === true,
      board_items: items,
    });
    this.rearm();
    const result = { ok: true, shown: notify.shown, displays: notify.displays, kind, title, body, sender: senderName, show_seq: showSeq, seq: notify.seq, queued: notify.queued, queue_position: notify.queue_position, duplicate: false };
    this.notifyIds.set(n.event_id, result);
    while (this.notifyIds.size > 64) this.notifyIds.delete(this.notifyIds.keys().next().value as string);
    this.save();
    return result;
  }

  async robotBoard(input: unknown) {
    const parsed = robotBoardSchema.safeParse(input);
    if (!parsed.success) return { ok: false, reason: 'invalid_input', error: formatZodError(parsed.error) };
    const n = parsed.data;
    const cached = this.notifyIds.get(n.event_id);
    if (cached) return { ...(cached as object), duplicate: true };
    const clear = n.clear === true;
    const title = n.title !== undefined ? sanitizeText(n.title, LIMITS.notifyTitle) : '';
    if (!clear && !title) return { ok: false, reason: 'invalid_input', error: 'title: required unless clear is true' };
    if (!clear && n.title !== undefined && !title) return { ok: false, reason: 'invalid_input', error: 'title: empty after removing control characters' };
    if (!take(this.notifyBucket, NOTIFY_RATE.perMin / 60, NOTIFY_RATE.burst, Date.now())) return { ok: false, reason: 'rate_limited' };
    const senderName = resolveSender(n.sender).name;
    const body = sanitizeText(n.body ?? '', LIMITS.notifyBody);
    let items: string[] | undefined;
    if (n.items?.length) {
      const raw: string[] = [];
      for (const it of n.items) {
        const t = sanitizeText(it, LIMITS.showItem);
        if (!t) return { ok: false, reason: 'invalid_input', error: 'items: empty after removing control characters' };
        raw.push(t);
      }
      items = raw;
    }
    const applied = this.applyBoard({
      event_id: n.event_id,
      sender: senderName,
      title: clear ? undefined : title,
      body,
      items,
      priority: n.priority === 'alert' ? 'alert' : 'normal',
      clear,
      alert: !clear && n.priority === 'alert',
    });
    const result = {
      ok: true,
      sender: applied.sender,
      title: clear ? '' : title,
      body,
      ...(items ? { items } : {}),
      priority: n.priority === 'alert' ? 'alert' : 'normal',
      cleared: applied.cleared,
      tiles: applied.tiles,
      alert: applied.alert,
      seq: applied.seq,
      duplicate: false,
    };
    this.notifyIds.set(n.event_id, result);
    while (this.notifyIds.size > 64) this.notifyIds.delete(this.notifyIds.keys().next().value as string);
    this.save();
    return result;
  }

  // ---------------------------------------------------------------- v1.15.0 kitchen timers + alarms
  private timerExpiry(): number | null {
    let t = Infinity;
    for (const x of this.timers) t = Math.min(t, x.fired_at ? x.fired_at + TIMER_LIMITS.ringMs : x.ends_at);
    return t === Infinity ? null : t;
  }

  private publicTimers(now = Date.now()) {
    return [...this.timers].sort((a, b) => a.ends_at - b.ends_at).map((t) => ({
      id: t.id, label: t.label, kind: t.kind, ends_at: t.ends_at, duration_s: t.duration_s, created_at: t.created_at,
      sender: t.sender ? resolveSender(t.sender) : null,
      remaining_ms: Math.max(0, t.ends_at - now), ringing: !!t.fired_at,
    }));
  }

  private timersMessage(now = Date.now(), extra: Record<string, unknown> = {}) {
    return { type: 'timers' as const, timers: this.publicTimers(now), server_now: now, ...extra };
  }

  /** Remove matching timers and tell the kitchen. Returns how many were removed. */
  private removeTimers(match: (t: KitchenTimer) => boolean, reason: 'dismissed' | 'cancelled' | 'expired', by: string | null = null): number {
    const gone = this.timers.filter(match);
    if (!gone.length) return 0;
    this.timers = this.timers.filter((t) => !match(t));
    const now = Date.now();
    this.broadcast(this.timersMessage(now, { removed: gone.map((t) => t.id), reason, by }), 'family');
    this.rearm();
    return gone.length;
  }

  /** Ring due timers; drop ones that rang longer than TIMER_LIMITS.ringMs ago. */
  private fireTimers(now: number) {
    let changed = false;
    for (const t of this.timers) {
      if (!t.fired_at && t.ends_at <= now) {
        t.fired_at = now;
        changed = true;
        this.log('info', 'timer.fired', { kind: t.kind, late_ms: now - t.ends_at });
        this.broadcast({ type: 'timer_fired', timer: this.publicTimers(now).find((x) => x.id === t.id), server_now: now }, 'family');
      }
    }
    if (changed) this.broadcast(this.timersMessage(now), 'family');
    this.removeTimers((t) => !!t.fired_at && t.fired_at + TIMER_LIMITS.ringMs <= now, 'expired');
  }

  async robotTimer(input: unknown) {
    const parsed = robotTimerSchema.safeParse(input);
    if (!parsed.success) return { ok: false, reason: 'invalid_input', error: formatZodError(parsed.error) };
    const n = parsed.data;
    const now = Date.now();
    if (n.action === 'list') return { ok: true, action: 'list', timers: this.publicTimers(now), displays: this.kitchenDisplays() };
    const cached = this.notifyIds.get(n.event_id);
    if (cached) return { ...(cached as object), duplicate: true };
    if (!take(this.timerBucket, 0.5, 15, now)) return { ok: false, reason: 'rate_limited' };
    let result: Record<string, unknown>;
    if (n.action === 'set') {
      if ((n.seconds === undefined) === (n.at === undefined)) return { ok: false, reason: 'invalid_input', error: 'set needs exactly one of seconds or at' };
      if (n.timer_id || n.all) return { ok: false, reason: 'invalid_input', error: 'timer_id/all are only for cancel' };
      let ends: number | null;
      if (n.seconds !== undefined) ends = now + n.seconds * 1000;
      else {
        ends = parseAlarmTime(n.at!, now);
        if (ends === null) return { ok: false, reason: 'invalid_input', error: 'at: use a clock time like "7:30 PM" or "19:30" (America/New_York), or ISO 8601 within 7 days' };
      }
      const kind: 'timer' | 'alarm' = n.seconds !== undefined ? 'timer' : 'alarm';
      const label = sanitizeText(n.label ?? '', TIMER_LIMITS.label) || (kind === 'timer' ? 'Timer' : 'Alarm');
      this.timers = this.timers.filter((t) => t.id !== n.event_id);
      if (this.timers.length >= TIMER_LIMITS.max) return { ok: false, reason: 'too_many_timers', error: `at most ${TIMER_LIMITS.max} timers; cancel one first` };
      const timer: KitchenTimer = { id: n.event_id, label, kind, ends_at: ends, duration_s: Math.round((ends - now) / 1000), created_at: new Date(now).toISOString(), sender: n.sender ? resolveSender(n.sender).name : null, fired_at: null };
      this.timers.push(timer);
      const seq = this.broadcast(this.timersMessage(now, { added: timer.id }), 'family');
      this.rearm();
      this.log('info', 'timer.set', { kind, seconds: timer.duration_s });
      result = { ok: true, action: 'set', timer: this.publicTimers(now).find((t) => t.id === timer.id), timer_id: timer.id, ends_at_iso: new Date(ends).toISOString(), timers: this.timers.length, displays: this.kitchenDisplays(), seq, duplicate: false };
    } else {
      const label = n.label ? n.label.trim().toLowerCase() : null;
      let match: (t: KitchenTimer) => boolean;
      if (n.all) match = () => true;
      else if (n.timer_id) match = (t) => t.id === n.timer_id;
      else if (label) match = (t) => t.label.toLowerCase() === label;
      else if (this.timers.length === 1) match = () => true;
      else return { ok: false, reason: 'invalid_input', error: this.timers.length ? 'cancel needs timer_id, label, or all:true when more than one timer is running' : 'no timers are running' };
      const ids = this.timers.filter(match).map((t) => t.id);
      const removed = this.removeTimers(match, 'cancelled');
      result = { ok: true, action: 'cancel', cancelled: removed, cancelled_ids: ids, timers: this.timers.length, duplicate: false };
    }
    this.notifyIds.set(n.event_id, result);
    while (this.notifyIds.size > 64) this.notifyIds.delete(this.notifyIds.keys().next().value as string);
    this.save();
    return result;
  }

  private kitchenDisplays(): number { return this.sockets().filter((s) => s.att.authed && s.att.lane === 'family').length; }

  /** v1.15.0 kitchen screen settings (night window, idle minutes). Empty input just reads them. */
  async kitchenSettings(input: unknown) {
    const parsed = kitchenSettingsSchema.safeParse(input ?? {});
    if (!parsed.success) return { ok: false, reason: 'invalid_input', error: formatZodError(parsed.error) };
    const changed = Object.keys(parsed.data).length > 0;
    if (changed) {
      const pad = (v?: string) => v && v.length === 4 ? '0' + v : v;
      this.kitchen = { ...this.kitchen, ...parsed.data, ...(parsed.data.night_start ? { night_start: pad(parsed.data.night_start)! } : {}), ...(parsed.data.night_end ? { night_end: pad(parsed.data.night_end)! } : {}) };
      this.broadcast({ type: 'kitchen', kitchen: this.kitchen }, 'family');
      this.save();
    }
    return { ok: true, changed, settings: this.kitchen, displays: this.kitchenDisplays() };
  }

  // ---------------------------------------------------------------- v1.16.0 iPad call audio
  /**
   * The kitchen iPad can be the mic + speaker of the SAME Grok Bot call the Echo Dot opens: the page sends
   * {type:"call",action:"start"}, the worker asks the Mac bridge to start the call with audio from the iPad,
   * and binary frames (0x01 + 16 kHz s16le mono PCM) are relayed both ways between that one family socket and
   * the bridge socket. The bridge (not the worker) guarantees only one call and one audio endpoint at a time.
   */
  private familyCallSockets(callId?: string) {
    return this.sockets().filter((s) => s.att.authed && s.att.lane === 'family' && !!s.att.audio_call && (!callId || s.att.audio_call === callId));
  }
  private bridgeSupportsAudio(fw?: string): boolean {
    const m = /grok-bridge-(\d+)\.(\d+)/.exec(fw ?? '');
    if (!m) return false;
    const [maj, min] = [Number(m[1]), Number(m[2])];
    return maj > BRIDGE_AUDIO_MIN[0] || (maj === BRIDGE_AUDIO_MIN[0] && min >= BRIDGE_AUDIO_MIN[1]);
  }
  private tellBridgeEnd(callId: string, reason: string) {
    const frame = JSON.stringify({ type: 'talk', action: 'end', audio: 'ipad', call_id: callId, reason, ts: Date.now() });
    for (const { ws } of this.bridgeSockets()) { try { ws.send(frame); } catch { /* closed */ } }
    this.log('info', 'call.ipad_end_relayed', { reason });
  }
  private endAllIpadCalls(reason: string) {
    for (const s of this.familyCallSockets()) {
      const callId = s.att.audio_call!;
      try { s.ws.serializeAttachment({ ...s.att, audio_call: undefined }); } catch { /* ignore */ }
      this.send(s.ws, { type: 'call', status: 'ended', call_id: callId, reason });
    }
  }
  private ipadCallStart(ws: WebSocket, att: Att, now: number) {
    const reply = (status: string, extra: Record<string, unknown> = {}) => this.send(ws, { type: 'call', status, ...extra });
    if (!take(this.talkBucket, 1, 3, now)) return reply('error', { reason: 'rate_limited' });
    const bridges = this.bridgeSockets();
    if (!bridges.length) { this.log('warn', 'call.bridge_offline', { device_id: att.device_id ?? null }); return reply('error', { reason: 'bridge_offline' }); }
    if (!bridges.some((b) => this.bridgeSupportsAudio(b.att.fw))) { this.log('warn', 'call.bridge_old', { fw: bridges[0].att.fw ?? null }); return reply('error', { reason: 'bridge_needs_update' }); }
    const other = this.familyCallSockets().find((s) => s.ws !== ws);
    if (other) return reply('busy', { reason: 'another_screen' });
    if (att.audio_call) this.tellBridgeEnd(att.audio_call, 'restarted'); // a stale call from this same page
    const callId = crypto.randomUUID();
    att.audio_call = callId;
    ws.serializeAttachment(att);
    const frame = JSON.stringify({ type: 'talk', action: 'start', audio: 'ipad', call_id: callId, id: callId, ts: now });
    let sent = 0;
    for (const b of bridges) { try { b.ws.send(frame); sent++; } catch { /* closed */ } }
    if (!sent) { att.audio_call = undefined; ws.serializeAttachment(att); return reply('error', { reason: 'bridge_offline' }); }
    this.log('info', 'call.ipad_start', { device_id: att.device_id ?? null });
    return reply('ringing', { call_id: callId });
  }
  private ipadCallEnd(ws: WebSocket, att: Att, reason: string) {
    const callId = att.audio_call;
    if (!callId) {
      // Not an iPad-audio call (e.g. the Dot's): just hang up whatever call is on, like POST /family/talk end.
      const frame = JSON.stringify({ type: 'talk', action: 'end', ts: Date.now() });
      for (const { ws: b } of this.bridgeSockets()) { try { b.send(frame); } catch { /* closed */ } }
      return this.send(ws, { type: 'call', status: 'ended', reason });
    }
    att.audio_call = undefined;
    ws.serializeAttachment(att);
    this.tellBridgeEnd(callId, reason);
    this.send(ws, { type: 'call', status: 'ended', call_id: callId, reason });
  }
  private bridgeCallStatus(callId: string, status: string, reason?: string) {
    const targets = this.familyCallSockets(callId);
    for (const s of targets) {
      if (status !== 'live') { try { s.ws.serializeAttachment({ ...s.att, audio_call: undefined }); } catch { /* ignore */ } }
      this.send(s.ws, { type: 'call', status, call_id: callId, ...(reason ? { reason: sanitizeText(reason, 64) } : {}) });
    }
    this.log('info', 'call.ipad_status', { status, reason: reason ? sanitizeText(reason, 64) : null, screens: targets.length });
    // A status for a call no screen owns (page already gone) tells the bridge to hang up.
    if (!targets.length && status === 'live') this.tellBridgeEnd(callId, 'ipad_gone');
  }
  /** Binary audio frame from the iPad (-> bridge) or the bridge (-> the iPad in the call). Never stored. */
  private audioFrame(ws: WebSocket, att: Att, message: ArrayBuffer, now: number) {
    if (!att.authed) return this.closeWs(ws, 4401, 'hello_required');
    const n = message.byteLength;
    if (n < 3 || n > AUDIO_FRAME.maxBytes || new Uint8Array(message, 0, 1)[0] !== AUDIO_FRAME.kind) {
      att.dropped++; ws.serializeAttachment(att);
      if (att.dropped >= MAX_DROPPED) this.closeWs(ws, 4429, 'too_many_invalid_messages');
      return;
    }
    let b = this.audioBuckets.get(att.id);
    if (!b) { b = { tokens: AUDIO_FRAME.burst, at: now }; this.audioBuckets.set(att.id, b); }
    if (!take(b, AUDIO_FRAME.perSec, AUDIO_FRAME.burst, now)) return; // over budget: drop the frame quietly
    const targets = att.bridge ? this.familyCallSockets() : att.lane === 'family' && att.audio_call ? this.bridgeSockets() : [];
    // (no targets = a late frame after the call ended; ignore.) Copy per extra target in case send() detaches the buffer.
    targets.forEach((s, i) => { try { s.ws.send(i === targets.length - 1 ? message : message.slice(0)); } catch { /* closed */ } });
  }

  /**
   * v1.15.0 POST /family/talk (family token): the iPad talk button. Relays {action} to the Mac bridge socket,
   * which rings the Echo Dot so the call starts exactly like "hey grok". 503 bridge_offline if no bridge is connected.
   */
  async talk(input: unknown): Promise<{ ok: boolean; status: number; reason?: string; action?: string; id?: string; bridges?: number }> {
    const parsed = talkSchema.safeParse(input);
    if (!parsed.success) return { ok: false, status: 400, reason: 'invalid_input' };
    const now = Date.now();
    if (!take(this.talkBucket, 1, 3, now)) return { ok: false, status: 429, reason: 'rate_limited' };
    const bridges = this.bridgeSockets();
    if (!bridges.length) { this.log('warn', 'talk.bridge_offline', { action: parsed.data.action }); return { ok: false, status: 503, reason: 'bridge_offline', bridges: 0 }; }
    const id = crypto.randomUUID();
    const frame = JSON.stringify({ type: 'talk', action: parsed.data.action, id, ts: now });
    let sent = 0;
    for (const { ws } of bridges) { try { ws.send(frame); sent++; } catch { /* closed */ } }
    this.log('info', 'talk.relayed', { action: parsed.data.action, bridges: sent });
    if (!sent) return { ok: false, status: 503, reason: 'bridge_offline', bridges: 0 };
    return { ok: true, status: 202, action: parsed.data.action, id, bridges: sent };
  }

  /** The live face state if one is still within its hold time: {state, remaining_ms}, else null. */
  private liveFaceNow(now = Date.now()) {
    const f = this.liveFace;
    if (!f || now - f.at >= FACE_STATE_HOLD_MS) return null;
    return { state: f.state, remaining_ms: FACE_STATE_HOLD_MS - (now - f.at) };
  }

  private convoExpiry(now = Date.now()): number | null {
    const c = this.liveConvo;
    if (!c || c.state === 'idle') return null;
    return c.at + CONVO_HOLD_MS;
  }

  /** Active kitchen conversation, if still within the 2-minute hold. */
  private liveConvoNow(now = Date.now()) {
    const c = this.liveConvo;
    if (!c || now - c.at >= CONVO_HOLD_MS) return null;
    if (c.state === 'idle') return null;
    return { state: c.state, bot: c.bot, you: c.you, reply: c.reply, remaining_ms: CONVO_HOLD_MS - (now - c.at) };
  }

  private convoStateFromEvent(state: string): string {
    if (state === 'responding') return 'speaking';
    if (state === 'done') return 'idle';
    return state;
  }

  private expireConvo(now = Date.now()) {
    if (!this.liveConvo || this.liveConvo.state === 'idle') { this.liveConvo = null; return; }
    this.applyKitchenConvo({ state: 'idle', bot: this.liveConvo.bot, you: this.liveConvo.you, reply: this.liveConvo.reply }, now);
    this.liveConvo = null;
  }

  /**
   * Push a kitchen conversation-face frame (unsequenced, memory only) and remember it for snapshots.
   */
  private applyKitchenConvo(input: { state: string; bot?: string; you?: string | null; reply?: string | null }, now = Date.now()): { state: string; bot: string; displays: number } {
    const prev = this.liveConvo;
    const fresh = !prev || prev.state === 'idle';
    const bot = (input.bot && resolveSender(input.bot).name) || prev?.bot || DEFAULT_SENDER;
    const you = input.you != null ? sanitizeText(String(input.you), CONVO_YOU_MAX) : (fresh ? '' : (prev?.you ?? ''));
    const reply = input.reply != null ? sanitizeText(String(input.reply), LIMITS.speakBody) : (fresh ? '' : (prev?.reply ?? ''));
    const state = input.state || 'idle';
    if (state === 'idle') this.liveConvo = null;
    else this.liveConvo = { state, bot, you, reply, at: now };
    const frame = JSON.stringify({ type: 'convo', state, bot, you, reply, ts: now });
    let displays = 0;
    for (const { ws, att } of this.sockets()) if (att.authed && att.lane === 'family') { try { ws.send(frame); displays++; } catch { /* closed */ } }
    this.rearm();
    return { state, bot, displays };
  }

  /**
   * POST /api/face-state (already authenticated and validated by the Worker; checked again here).
   * Latency first: one pre-serialized frame to every authed socket, no storage write, no seq.
   * A string argument is treated as {state} with the default workshop target (backward compatible).
   */
  async faceState(input: unknown): Promise<{ ok: boolean; status: number; reason?: string; state?: string; displays?: number; target?: string }> {
    const body = typeof input === 'string' ? { state: input } : (input && typeof input === 'object' ? input as Record<string, unknown> : null);
    if (!body || typeof body.state !== 'string') return { ok: false, status: 400, reason: 'invalid_input' };
    const state = body.state;
    const dest = normalizeNotifyTarget(typeof body.target === 'string' ? body.target as NotifyTarget : undefined);
    const kitchenOnly = state === 'wake';
    if (kitchenOnly && dest === 'main') return { ok: false, status: 400, reason: 'invalid_input' };
    if (!kitchenOnly && !(FACE_STATES as readonly string[]).includes(state)) return { ok: false, status: 400, reason: 'invalid_input' };
    const now = Date.now();
    if (!take(this.faceStateBucket, FACE_STATE_RATE.perSec, FACE_STATE_RATE.burst, now)) return { ok: false, status: 429, reason: 'rate_limited' };
    let displays = 0;
    if (dest === 'main' || dest === 'all') {
      const s = state as FaceState;
      this.liveFace = s === 'idle' || s === 'confused' ? null : { state: s, at: now }; // confused is a one-shot: never replayed by a snapshot
      const frame = JSON.stringify({ type: 'face_state', state: s, ts: now });
      for (const { ws, att } of this.sockets()) if (att.authed && att.lane !== 'family') { try { ws.send(frame); displays++; } catch { /* closed */ } }
    }
    if (dest === 'kitchen' || dest === 'all') {
      const r = this.applyKitchenConvo({
        state,
        bot: typeof body.bot === 'string' ? body.bot : DEFAULT_SENDER,
        you: typeof body.you === 'string' ? body.you : undefined,
        reply: typeof body.reply === 'string' ? body.reply : undefined,
      }, now);
      displays += r.displays;
    }
    return dest === 'main' ? { ok: true, status: 200, state, displays } : { ok: true, status: 200, state, displays, target: dest };
  }

  /**
   * GET /api/last-reply: has a Grok Bot spoken reply arrived after `since` (unix ms)?
   * spoken: a face finished saying it out loud, or SPOKEN_FALLBACK_MS passed (muted/offline faces never report).
   * waitMs (v1.6.6, from `Prefer: wait=N`): hold the request until the reply is done AND spoken, the spoken
   * fallback time, or the wait runs out, so Home Assistant learns it the moment it happens instead of polling.
   */
  async lastReplySince(since: number, waitMs = 0) {
    const answer = () => {
      const r = toLastReply(this.lastReply);
      if (!r || r.ts <= since) return { done: false, reply: '', ts: 0, ends_with_question: false, spoken: false };
      const spoken = !!r.spoken_at || Date.now() - r.ts >= SPOKEN_FALLBACK_MS;
      return { done: true, reply: r.reply, ts: r.ts, ends_with_question: /\?["'”’)\]]*$/.test(r.reply.trim()), spoken };
    };
    let res = answer();
    const wait = Math.min(Math.max(0, Number.isFinite(waitMs) ? waitMs : 0), LAST_REPLY_MAX_WAIT_MS);
    if ((res.done && res.spoken) || wait === 0 || this.replyWaiters.size >= LAST_REPLY_MAX_WAITERS) return res;
    const deadline = Date.now() + wait;
    while (!(res.done && res.spoken) && Date.now() < deadline) {
      const until = res.done ? Math.min(deadline, res.ts + SPOKEN_FALLBACK_MS) : deadline;
      await new Promise<void>((resolve) => {
        const wake = () => { clearTimeout(timer); this.replyWaiters.delete(wake); resolve(); };
        const timer = setTimeout(wake, Math.max(0, until - Date.now()));
        this.replyWaiters.add(wake);
      });
      res = answer();
    }
    return res;
  }

  /**
   * GET /api/health (v1.6.7, for Home Assistant's chain alerts): connected displays with their local-voice
   * report, and how long ago the last Grok Bot reply arrived and was spoken. No message text.
   */
  async health() {
    const now = Date.now();
    const ago = (t: number | null | undefined) => (t ? Math.max(0, Math.round((now - t) / 1000)) : null);
    const r = toLastReply(this.lastReply);
    const via = !r ? null : r.spoken_at ? 'face' : now - r.ts >= SPOKEN_FALLBACK_MS ? 'fallback' : 'pending';
    return {
      ok: true,
      version: VERSION,
      displays: this.sockets().filter((s) => s.att.authed).map(({ att }) => ({
        device_id: att.device_id ?? null,
        role: att.role ?? null,
        fw: att.fw ?? null,
        connected_for_s: ago(att.connected_at ? Date.parse(att.connected_at) : null),
        local_voice: att.voice?.status ?? 'unknown',
        local_voice_ms: att.voice?.ms ?? null,
        local_voice_checked_s_ago: ago(att.voice?.at),
      })),
      last_reply_s_ago: ago(r?.ts),
      last_spoken_s_ago: ago(r?.spoken_at),
      last_spoken_via: via,
    };
  }

  /**
   * POST /api/office-event and MCP office_event (v1.10.0): the 3D office page is gone, but this still
   * validates the same input and returns success so existing bot calls do not error. Nothing is stored.
   */
  async officeEvent(input: unknown): Promise<{ ok: boolean; status: number; reason?: string; error?: string; bot?: string; state?: OfficeState; with?: string | null; note?: string }> {
    const parsed = officeEventSchema.safeParse(input);
    if (!parsed.success) return { ok: false, status: 400, reason: 'invalid_input', error: formatZodError(parsed.error) };
    const e = parsed.data;
    const bot = officeClean(e.bot);
    if (!bot || !SENDER_RE.test(bot)) return { ok: false, status: 400, reason: 'invalid_input', error: 'bot: empty' };
    let partner: string | null = null;
    if (e.state === 'talking') {
      if (!e.with) return { ok: false, status: 400, reason: 'invalid_input', error: 'with: required when state is talking' };
      partner = officeClean(e.with);
      if (!partner || !SENDER_RE.test(partner)) return { ok: false, status: 400, reason: 'invalid_input', error: 'with: not an office bot' };
      if (partner.toLowerCase() === bot.toLowerCase()) return { ok: false, status: 400, reason: 'invalid_input', error: 'with: a bot cannot talk with itself' };
    } else if (e.with !== undefined) return { ok: false, status: 400, reason: 'invalid_input', error: 'with: only allowed when state is talking' };
    const now = Date.now();
    if (!take(this.officeBucket, OFFICE_RATE.perSec, OFFICE_RATE.burst, now)) return { ok: false, status: 429, reason: 'rate_limited' };
    const note = sanitizeText(e.note ?? '', OFFICE_NOTE_MAX);
    return { ok: true, status: 200, bot, state: e.state, with: partner, note };
  }

  async status() {
    const alarm = await this.ctx.storage.getAlarm();
    return {
      ok: true,
      version: VERSION,
      ...this.sm.snapshot(),
      since: new Date(this.sm.current.since).toISOString(),
      seq: this.seq,
      watchdog_ms_remaining: alarm ? Math.max(0, alarm - Date.now()) : null,
      displays: this.sockets().filter((s) => s.att.authed).map((s) => ({ device_id: s.att.device_id, role: s.att.role, fw: s.att.fw ?? null, lane: s.att.lane === 'family' ? 'family' : 'main', connected_at: s.att.connected_at, last_ack: s.att.last_ack })),
      last_event: this.sm.lastEvent,
      notify_on_screen: this.card && Date.now() < this.card.until ? { title: this.card.title, sender: this.card.sender } : null,
      notify_queued: this.queue.length,
      pinned: this.pinned,
      history: this.historyNewestFirst(STATUS_HISTORY),
      face_state: this.liveFaceNow(),
      convo: this.liveConvoNow(),
      voice: 'disabled',
      board: this.boardSnapshot(),
      timers: this.publicTimers(),
      kitchen: this.kitchen,
      bridge_connected: this.bridgeSockets().length > 0,
      bridge_fw: this.bridgeSockets()[0]?.att.fw ?? null,
      ipad_call_active: this.familyCallSockets().length > 0,
      object_starts: { ...this.starts, instance_id: this.instanceId },
    };
  }

  async alarm(): Promise<void> {
    // Whatever the alarm was set for is due now. (Real alarms fire at/after their time; a forced run
    // in tests counts as "due" too.)
    const now = Date.now();
    const cardEnd = this.card && this.queue.length ? this.card.until : null;
    const familyCardEnd = this.familyCard && this.familyQueue.length ? this.familyCard.until : null;
    const showEnd = this.familyShow ? this.familyShow.until : null;
    const pinEnd = this.pinExpiry();
    const familyPinEnd = this.familyPinExpiry();
    const boardEnd = this.boardExpiry();
    const convoEnd = this.convoExpiry();
    const timerEnd = this.timerExpiry();
    const due = Math.max(now, Math.min(this.watchdogAt ?? Infinity, this.familyWatchdogAt ?? Infinity, cardEnd ?? Infinity, familyCardEnd ?? Infinity, showEnd ?? Infinity, pinEnd ?? Infinity, familyPinEnd ?? Infinity, boardEnd ?? Infinity, convoEnd ?? Infinity, timerEnd ?? Infinity));
    if (this.watchdogAt !== null && this.watchdogAt <= due && this.sm.watchdog()) {
      this.log('info', 'state.watchdog_idle', {});
      this.broadcast(this.stateMessage('main'), 'main');
    }
    if (this.watchdogAt !== null && this.watchdogAt <= due) this.watchdogAt = null;
    if (this.familyWatchdogAt !== null && this.familyWatchdogAt <= due && this.familySm.watchdog()) {
      this.log('info', 'state.watchdog_idle', { lane: 'family' });
      this.broadcast(this.stateMessage('family'), 'family');
    }
    if (this.familyWatchdogAt !== null && this.familyWatchdogAt <= due) this.familyWatchdogAt = null;
    if (cardEnd !== null && cardEnd <= due) { this.card = null; this.pumpCards(now, 'main'); }
    if (familyCardEnd !== null && familyCardEnd <= due) { this.familyCard = null; this.pumpCards(now, 'family'); }
    this.expirePins(due, 'main');
    this.expirePins(due, 'family');
    if (showEnd !== null && showEnd <= due && this.familyShow) this.clearShow(this.familyShow.event_id, 'expired', null, true);
    if (this.pruneBoard(now) > 0) this.broadcast(this.boardMessage(now, { updated: null, cleared: null, alert: null }), 'family');
    if (convoEnd !== null && convoEnd <= due) this.expireConvo(now);
    if (timerEnd !== null && timerEnd <= due) this.fireTimers(Math.max(now, timerEnd));
    this.rearm();
    this.save();
    // Housekeeping: sockets that never completed hello.
    for (const s of this.sockets()) if (!s.att.authed && Date.now() - s.att.opened > HELLO_TIMEOUT_MS) this.closeWs(s.ws, 4408, 'hello_timeout');
  }
}
