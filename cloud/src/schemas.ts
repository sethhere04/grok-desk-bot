// Strict zod schemas for every MCP tool and every display message. Unknown keys are rejected.
import { z } from 'zod';
import { SENDER_RE } from './senders';

export const VERSION = '1.16.1';
export const STATES = ['idle', 'listening', 'thinking', 'responding', 'done', 'needs_approval', 'error'] as const;
export const ORIGINS = ['robot', 'phone', 'desktop', 'unknown'] as const;
export const TERMINAL_STATES = new Set(['idle', 'done']);
export const EXPRESSIONS = ['neutral', 'happy', 'amused', 'curious', 'skeptical', 'concerned', 'sleepy'] as const;
export const DISPLAY_ROLES = ['face', 'esp32', 'bridge'] as const; // bridge (v1.15.0): the Mac Echo bridge, HA_STATE_TOKEN, receives talk commands only
export const CUE_NAMES = ['ack', 'error', 'listen_start', 'listen_end'] as const;

export const LIMITS = { detail: 80, notifyTitle: 40, notifyBody: 140, speakBody: 280, notifyMinMs: 500, notifyMaxMs: 10_000, notifyDefaultMs: 4000, showItem: 80, showItems: 20, showUrl: 500, showMinMs: 5_000, showMaxMs: 120_000, showDefaultMs: 30_000, showTime: 24, showLabel: 80, boardItems: 8 };
export const BOARD_PRIORITIES = ['normal', 'alert'] as const;
export type BoardPriority = (typeof BOARD_PRIORITIES)[number];
/** Kitchen bot-board tiles fade after this long with no update (default 12 h). */
export const BOARD_STALE_MS = 12 * 60 * 60_000;
/** Kitchen bot-board tiles are dropped after this long with no update (default 48 h). */
export const BOARD_DROP_MS = 48 * 60 * 60_000;
export const BOARD_MAX_TILES = 16;
export const BOARD_ALERT_MS = 8_000;
export const NOTIFY_TARGETS = ['main', 'kitchen', 'family', 'all'] as const;
export type NotifyTarget = (typeof NOTIFY_TARGETS)[number];
export const SHOW_KINDS = ['list', 'schedule', 'image'] as const;
export type ShowKind = (typeof SHOW_KINDS)[number];

/** "family" is an alias of "kitchen". Omitted or "main" is the default workshop lane. */
export function normalizeNotifyTarget(target?: NotifyTarget | null): 'main' | 'kitchen' | 'all' {
  if (target === 'family' || target === 'kitchen') return 'kitchen';
  if (target === 'all') return 'all';
  return 'main';
}

/** Accept only https image URLs (no credentials) for robot_show. */
export function httpsImageUrl(raw: string): string | null {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' || u.username || u.password || !u.hostname) return null;
    const out = u.toString();
    return out.length <= LIMITS.showUrl ? out : null;
  } catch { return null; }
}

export const senderSchema = z.string().min(1).max(24).regex(SENDER_RE, 'must be 1-24 chars of letters, digits, spaces and . - _')
  .describe('Your own bot name as shown on the desk, e.g. "Shop Ops" or "Customer Care" (1-24 chars: letters, digits, spaces, . - _). Always set it to YOUR name; default "Grok Bot".');

const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
export const idSchema = z.string().regex(ID_RE, 'must be 8-64 chars of [A-Za-z0-9_-]');

export const robotEventShape = {
  event_id: idSchema.describe('Unique id for this event (UUID recommended). Re-sending the same id is idempotent.'),
  state: z.enum(STATES).describe('Display state to show.'),
  origin: z.enum(ORIGINS).describe('Where the turn came from: phone, desktop or unknown. "robot" is accepted but shown as unknown (the robot has no microphone).'),
  request_id: idSchema.nullable().describe('Conversation turn id, or null for ambient events.'),
  generation: z.number().int().min(1).max(1_000_000).optional().describe('Monotonic per-request counter. Omit to let the desk assign arrival order.'),
  detail: z.string().max(LIMITS.detail).optional().describe('Short caption, at most 80 chars.'),
  expression: z.enum(EXPRESSIONS).optional().describe('Optional facial expression layered on the state (default "neutral").'),
  sender: senderSchema.optional(),
  target: z.enum(NOTIFY_TARGETS).optional().describe('Which screens to drive. "main" (default) is the workshop desk face. Use "kitchen" (alias "family") for the kitchen iPad conversation face that appears when the owner says "hey grok". "all" updates both. A kitchen event does not change the Family talk-button status.'),
  you: z.string().max(200).optional().describe('Optional transcript of what the owner just said, shown as a caption on the kitchen conversation face (at most 200 chars).'),
  reply: z.string().max(LIMITS.speakBody).optional().describe('Optional transcript of the bot reply, shown as a caption on the kitchen conversation face (at most 280 chars).'),
  bot: senderSchema.optional().describe('Optional name to show under the kitchen conversation face (defaults to sender, then "Grok Bot").'),
};
export const robotEventSchema = z.object(robotEventShape).strict();
export type RobotEvent = z.infer<typeof robotEventSchema>;

export const robotNotifyShape = {
  event_id: idSchema.describe('Unique id for this notification. Re-sending the same id is idempotent (shown once).'),
  title: z.string().min(1).max(LIMITS.notifyTitle).describe('Headline, at most 40 chars.'),
  body: z.string().max(LIMITS.speakBody).optional().describe('Optional body, at most 140 chars (up to 280 when speak is true).'),
  duration_ms: z.number().int().min(LIMITS.notifyMinMs).max(LIMITS.notifyMaxMs).optional().describe('How long to show it, 500-10000 ms (default 4000).'),
  sender: senderSchema.optional(),
  speak: z.boolean().optional().describe('true for a spoken reply to the owner (e.g. answering a question he asked on the face): the face reads title + body aloud (unless muted) and adds it to the chat transcript. Body may be up to 280 chars. Default false.'),
  mood: z.enum(EXPRESSIONS).optional().describe('Optional mood for a spoken reply: neutral, happy, amused, curious, skeptical, concerned or sleepy. The face shows that expression while speaking and plays a matching emote sound.'),
  urgent: z.boolean().optional().describe('true for things that need the owner (approval waiting, decision needed): the card stays pinned on the desk until he taps to dismiss it (max 10 pinned, auto-expire after 12 h). Default false: the card shows for duration_ms and fades.'),
  device_id: z.string().regex(/^[A-Za-z0-9_-]{1,32}$/).optional().describe('If set, only the display with this device id receives the card. Family faces also receive every card from sender "Family".'),
  target: z.enum(NOTIFY_TARGETS).optional().describe('Which screens to send this to. "main" (default) is the workshop desk displays. Use "kitchen" (alias "family") when the owner asks to put something on the kitchen screen or iPad. "all" sends to both. A kitchen notify with speak:true is added to the family chat transcript and read aloud unless muted.'),
  pin: z.boolean().optional().describe('If true and this reaches the kitchen (target kitchen/family/all), also update this sender\'s tile on the kitchen bot board. Does not add the tile to the Family chat. Default false.'),
};
export const robotNotifySchema = z.object(robotNotifyShape).strict();
export type RobotNotify = z.infer<typeof robotNotifySchema>;

export const showScheduleItemSchema = z.object({
  time: z.string().min(1).max(LIMITS.showTime).describe('When, e.g. "3:00 PM" or "Thu 8:15".'),
  label: z.string().min(1).max(LIMITS.showLabel).describe('What is happening.'),
}).strict();

export const robotShowShape = {
  event_id: idSchema.describe('Unique id for this panel. Re-sending the same id is idempotent (shown once).'),
  title: z.string().min(1).max(LIMITS.notifyTitle).describe('Headline of the panel, at most 40 chars.'),
  kind: z.enum(SHOW_KINDS).describe('What to show on the kitchen screen: a list of short items, a schedule (time + label), or an image by https URL.'),
  items: z.array(z.union([z.string().min(1).max(LIMITS.showItem), showScheduleItemSchema])).min(1).max(LIMITS.showItems).optional()
    .describe('For kind=list: up to 20 short strings. For kind=schedule: up to 20 {time, label} objects.'),
  url: z.string().min(1).max(LIMITS.showUrl).optional().describe('For kind=image: an https URL of the picture to show.'),
  duration_ms: z.number().int().min(LIMITS.showMinMs).max(LIMITS.showMaxMs).optional().describe('How long to keep the panel up, 5000-120000 ms (default 30000). Anyone can dismiss it sooner by tapping it.'),
  sender: senderSchema.optional(),
  target: z.enum(['kitchen', 'family']).optional().describe('Screen to show on. "kitchen" and "family" are the kitchen iPad / family displays. Default "kitchen".'),
  speak: z.boolean().optional().describe('If true, also read the title and a short summary aloud on the kitchen screen unless muted, and add it to the family chat transcript. Default false.'),
  pin: z.boolean().optional().describe('If true, also update this sender\'s tile on the kitchen bot board (robot_show already targets the kitchen). Does not add the tile to the Family chat. Default false.'),
};
export const robotShowSchema = z.object(robotShowShape).strict();
export type RobotShow = z.infer<typeof robotShowSchema>;

export const robotBoardShape = {
  event_id: idSchema.describe('Unique id for this board update. Re-sending the same id is idempotent (applied once).'),
  sender: senderSchema.describe('Your own bot name (required). One tile is kept per sender; a new post replaces that bot\'s previous tile.'),
  title: z.string().min(1).max(LIMITS.notifyTitle).optional().describe('Headline, at most 40 chars. Required unless clear is true.'),
  body: z.string().max(LIMITS.notifyBody).optional().describe('Optional short body, at most 140 chars.'),
  items: z.array(z.string().min(1).max(LIMITS.showItem)).min(1).max(LIMITS.boardItems).optional()
    .describe('Optional list of up to 8 short strings shown on the tile.'),
  priority: z.enum(BOARD_PRIORITIES).optional().describe('normal (default) updates the tile only. alert also flashes a visual notification overlay on the kitchen screen. Board posts are never added to the Family chat.'),
  clear: z.boolean().optional().describe('If true, remove this sender\'s tile from the board. Title is not required.'),
};
export const robotBoardSchema = z.object(robotBoardShape).strict();
export type RobotBoard = z.infer<typeof robotBoardSchema>;

// ---------------------------------------------------------------- v1.15.0 kitchen timers, settings, talk button
export const TIMER_ACTIONS = ['set', 'cancel', 'list'] as const;
export const TIMER_LIMITS = { label: 40, max: 10, minSec: 1, maxSec: 24 * 60 * 60, ringMs: 10 * 60_000 };
export const robotTimerShape = {
  event_id: idSchema.describe('Unique id for this call (UUID recommended). For action "set" it also becomes the timer id. Re-sending the same id is idempotent.'),
  action: z.enum(TIMER_ACTIONS).describe('"set" starts a countdown timer (seconds) or an alarm (at); "cancel" stops one (timer_id, or label, or all:true); "list" returns the running timers.'),
  label: z.string().min(1).max(TIMER_LIMITS.label).optional().describe('Short name shown on screen, e.g. "Pasta" or "Pickup". For cancel, matches a timer by label (case-insensitive).'),
  seconds: z.number().int().min(TIMER_LIMITS.minSec).max(TIMER_LIMITS.maxSec).optional().describe('For set: countdown length in seconds (1-86400). Use this OR at.'),
  at: z.string().min(1).max(40).optional().describe('For set: alarm time in the owner\'s time zone (America/New_York), e.g. "7:30 PM", "19:30", "6 am", or an ISO 8601 time with offset. A clock time already past today rings tomorrow.'),
  timer_id: idSchema.optional().describe('For cancel: the id returned by set (the set call\'s event_id).'),
  all: z.boolean().optional().describe('For cancel: true cancels every timer and alarm.'),
  sender: senderSchema.optional(),
  target: z.enum(['kitchen', 'family']).optional().describe('Screen. Only the kitchen iPad has timers. Default "kitchen".'),
};
export const robotTimerSchema = z.object(robotTimerShape).strict();
export type RobotTimer = z.infer<typeof robotTimerSchema>;

export const NIGHT_MODES = ['auto', 'on', 'off'] as const;
const HHMM = z.string().regex(/^([01]?\d|2[0-3]):[0-5]\d$/, 'must be HH:MM (24 h)');
export const kitchenSettingsShape = {
  night_start: HHMM.optional().describe('When night mode starts, 24 h HH:MM in America/New_York (default "21:00").'),
  night_end: HHMM.optional().describe('When night mode ends, 24 h HH:MM (default "06:30").'),
  night_mode: z.enum(NIGHT_MODES).optional().describe('"auto" (default) follows night_start/night_end; "on" forces the dim night clock; "off" disables it.'),
  idle_minutes: z.number().int().min(1).max(60).optional().describe('Minutes with no touch and no call before the kitchen screen switches to the ambient clock (default 3).'),
  talk_audio: z.enum(['ipad', 'dot']).optional().describe('What the kitchen iPad\'s Hey Grok button uses for the call: "ipad" (default) = the iPad\'s own mic and speaker, streamed to the same Grok Bot call on the Mac; "dot" = ring the Echo Dot. Saying "hey grok" to the Dot always uses the Dot.'),
};
export const kitchenSettingsSchema = z.object(kitchenSettingsShape).strict();
export const TALK_AUDIO = ['ipad', 'dot'] as const;
export type KitchenSettings = { night_start: string; night_end: string; night_mode: (typeof NIGHT_MODES)[number]; idle_minutes: number; talk_audio: (typeof TALK_AUDIO)[number] };
export const DEFAULT_KITCHEN_SETTINGS: KitchenSettings = { night_start: '21:00', night_end: '06:30', night_mode: 'auto', idle_minutes: 3, talk_audio: 'ipad' };
export const TALK_ACTIONS = ['start', 'end'] as const;
export const CALL_STATUSES = ['live', 'ended', 'busy', 'error'] as const;
/** v1.16.0 binary audio frames: 1 header byte (0x01) + 16 kHz mono s16le PCM. 80 ms = 2560 bytes; allow up to 120 ms. */
export const AUDIO_FRAME = { kind: 0x01, maxBytes: 1 + 3840, perSec: 40, burst: 80 };
export const BRIDGE_AUDIO_MIN = [1, 16] as const; // bridge fw grok-bridge-X.Y must be >= 1.16 for iPad audio
export const talkSchema = z.object({ action: z.enum(TALK_ACTIONS) }).strict();

// POST /api/face-state (Home Assistant voice pipeline or the Echo/Mac bridge -> live face expression).
// Not part of the workshop state machine. "wake" is kitchen-only (the hey-grok conversation face).
export const FACE_STATES = ['listening', 'processing', 'thinking', 'speaking', 'your_turn', 'confused', 'idle'] as const;
export type FaceState = (typeof FACE_STATES)[number];
export const KITCHEN_FACE_STATES = ['wake', ...FACE_STATES] as const;
export type KitchenFaceState = (typeof KITCHEN_FACE_STATES)[number];
export const faceStateSchema = z.object({
  state: z.enum(KITCHEN_FACE_STATES),
  target: z.enum(NOTIFY_TARGETS).optional().describe('Which screens to drive. "main" (default) is the workshop desk face. Use "kitchen" (alias "family") for the kitchen iPad conversation face. "all" updates both.'),
  bot: senderSchema.optional().describe('Name shown under the kitchen conversation face (default "Grok Bot").'),
  you: z.string().max(200).optional().describe('Optional transcript of what the owner just said (kitchen caption, at most 200 chars).'),
  reply: z.string().max(LIMITS.speakBody).optional().describe('Optional transcript of the bot reply (kitchen caption, at most 280 chars).'),
}).strict();

// v1.7.0 office_event schema (kept so existing bot calls still validate). The 3D /office page was removed in v1.10.0;
// office_event is a no-op that still accepts the same input and returns success. Roster constants remain for the tool description.
export const OFFICE_ZONES = [
  { zone: 'Shop', bots: ['Store Manager', 'Shop Ops', 'Customer Care'] },
  { zone: 'Personal', bots: ['Grok Bot', 'Chef', 'Planner'] },
] as const;
export const OFFICE_BOTS: readonly string[] = OFFICE_ZONES.flatMap((z) => z.bots);
export const OFFICE_NEW_ZONE = 'New desks';
export const OFFICE_MAX_BOTS = 64; // seed + auto-added; past this a new name is refused (a typo can't fill the floor)
export const OFFICE_STATES = ['working', 'idle', 'talking'] as const;
export type OfficeState = (typeof OFFICE_STATES)[number];
export const OFFICE_NOTE_MAX = 80;
const officeBotSchema = z.string().min(1).max(24).regex(SENDER_RE, 'must be 1-24 chars of letters, digits, spaces and . - _');
export const officeEventShape = {
  bot: officeBotSchema.describe('Your own bot name (case-insensitive), e.g. "Shop Ops". A name the office has not seen gets a new desk.'),
  state: z.enum(OFFICE_STATES).describe('working: at your desk on a task. idle: nothing to do (you wander the lounge). talking: messaging another bot (you walk to its desk; set `with`).'),
  with: officeBotSchema.optional().describe('The other office bot you are talking with. Required for talking, not allowed otherwise.'),
  note: z.string().max(OFFICE_NOTE_MAX).optional().describe('Short speech bubble, at most 80 chars, e.g. "Pricing the drill press".'),
};
export const officeEventSchema = z.object(officeEventShape).strict();

// Display -> desk: the ONLY message types a display may send. Displays are output-only (dismiss only clears a pinned card;
// spoken only marks the latest Grok Bot reply as said out loud, for GET /api/last-reply; health only reports
// whether the face's local voice server answered, for GET /api/health).
export const DISPLAY_INBOUND_TYPES = new Set(['hello', 'ack', 'ping', 'dismiss', 'spoken', 'health', 'call', 'kitchen_pref', 'call_status']);
export const helloSchema = z.object({
  type: z.literal('hello'),
  device_id: z.string().regex(/^[A-Za-z0-9_-]{1,32}$/),
  role: z.enum(DISPLAY_ROLES),
  token: z.string().min(1).max(256),
  fw: z.string().max(32).optional(),
  last_seq: z.number().int().min(0).optional(),
  caps: z.array(z.string().max(16)).max(8).optional(),
}).strict();
export const displayInboundSchema = z.discriminatedUnion('type', [
  helloSchema,
  z.object({ type: z.literal('ack'), seq: z.number().int().min(0) }).strict(),
  z.object({ type: z.literal('ping'), ts: z.number().optional() }).strict(),
  z.object({ type: z.literal('dismiss'), event_id: idSchema }).strict(),
  z.object({ type: z.literal('spoken'), event_id: idSchema }).strict(),
  z.object({ type: z.literal('health'), local_voice: z.enum(['ok', 'down']), ms: z.number().int().min(0).max(60_000) }).strict(),
  // v1.16.0 iPad call audio. Family face only: start/end a call that uses the iPad's own mic + speaker.
  z.object({ type: z.literal('call'), action: z.enum(TALK_ACTIONS) }).strict(),
  // v1.16.0 the page's iPad/Echo toggle (family face only).
  z.object({ type: z.literal('kitchen_pref'), talk_audio: z.enum(TALK_AUDIO) }).strict(),
  // v1.16.0 Mac bridge only: progress of an iPad-audio call.
  z.object({ type: z.literal('call_status'), call_id: idSchema, status: z.enum(CALL_STATUSES), reason: z.string().max(64).optional() }).strict(),
]);

export function formatZodError(err: z.ZodError): string {
  return err.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
}
