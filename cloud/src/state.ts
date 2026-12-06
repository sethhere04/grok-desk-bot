// Display state machine, ported from the Mac bridge (src/state.js) without the speech rules.
// Pure and synchronous: the Durable Object runs one call at a time, so every transition is
// serialized, and the whole machine round-trips through JSON for storage (it survives hibernation).
//
// PRECEDENCE RULES (in this order):
//  1. Dedupe: an event_id seen in the last 10 minutes (last 256 ids) returns the original result
//     with duplicate=true.
//  2. Generation: each request_id has a monotonic generation. An explicit generation <= the last
//     applied one is ignored ("stale_generation"). An omitted generation is assigned last+1.
//  3. Closed requests: once a request reaches "done" or "idle" it is closed; later events for it are
//     ignored ("request_closed").
//  4. Active request: the current request is active while the state is not idle/done.
//     - Events for the active request apply.
//     - Another request applies only if it is NEWER (first seen after the active one), else
//       "stale_request".
//     - Ambient events (request_id null) never override an active request ("active_request_busy").
//  5. Origin: the robot has no microphone, so "robot" is accepted but shown as "unknown"
//     (reason "origin_downgraded").
//  6. Watchdog: a non-idle state returns to idle 45 s after the last applied event (a Durable Object
//     alarm). It closes the timed-out request and raises a watermark: every request first seen at or
//     before it is stale from then on ("stale_after_timeout").
//  7. Expression travels with the state (default "neutral"); it never affects precedence.
import { TERMINAL_STATES } from './schemas';
import { DEFAULT_SENDER } from './senders';

export interface Current { state: string; expression: string; origin: string; request_id: string | null; detail: string; since: number; generation: number; sender: string }
interface Req { order: number; lastGen: number; closed: boolean }
export interface EventResult { ok: true; applied: boolean; applied_state: string; applied_expression: string; duplicate: boolean; reason: string; seq?: number }
export interface SmEvent { event_id: string; state: string; origin: string; request_id: string | null; generation?: number; detail?: string; expression?: string; sender?: string }
export interface SmData { current: Current; requests: [string, Req][]; counter: number; watermark: number; dedupe: [string, { at: number; res: EventResult }][]; lastEvent: unknown }

export const DEDUPE_MAX = 256;
export const DEDUPE_TTL_MS = 10 * 60_000;
export const REQUESTS_MAX = 500;

export class StateMachine {
  current: Current;
  requests: Map<string, Req>;
  counter: number;
  watermark: number;
  dedupe: Map<string, { at: number; res: EventResult }>;
  lastEvent: unknown;

  constructor(data?: SmData | null, now = Date.now()) {
    this.current = data?.current ?? { state: 'idle', expression: 'neutral', origin: 'unknown', request_id: null, detail: '', since: now, generation: 0, sender: DEFAULT_SENDER };
    this.current.sender ??= DEFAULT_SENDER; // v1.0 stored state
    this.requests = new Map(data?.requests ?? []);
    this.counter = data?.counter ?? 0;
    this.watermark = data?.watermark ?? 0;
    this.dedupe = new Map(data?.dedupe ?? []);
    this.lastEvent = data?.lastEvent ?? null;
  }

  toJSON(): SmData {
    return { current: this.current, requests: [...this.requests], counter: this.counter, watermark: this.watermark, dedupe: [...this.dedupe], lastEvent: this.lastEvent };
  }

  activeRequestId(): string | null {
    const c = this.current;
    return c.request_id && !TERMINAL_STATES.has(c.state) ? c.request_id : null;
  }

  private req(id: string): Req {
    let r = this.requests.get(id);
    if (!r) {
      r = { order: ++this.counter, lastGen: 0, closed: false };
      this.requests.set(id, r);
      while (this.requests.size > REQUESTS_MAX) this.requests.delete(this.requests.keys().next().value as string);
    }
    return r;
  }

  private result(applied: boolean, reason: string): EventResult {
    return { ok: true, applied, applied_state: this.current.state, applied_expression: this.current.expression, duplicate: false, reason };
  }

  /** Apply an event. `changed` is true when the current state was replaced (caller broadcasts it). */
  apply(evt: SmEvent, now = Date.now()): { res: EventResult; changed: boolean } {
    for (const [id, v] of this.dedupe) { if (now - v.at > DEDUPE_TTL_MS) this.dedupe.delete(id); else break; }
    const cached = this.dedupe.get(evt.event_id);
    if (cached) return { res: { ...cached.res, duplicate: true }, changed: false };
    const before = this.current;
    const res = this.decide(evt, now);
    this.dedupe.set(evt.event_id, { at: now, res });
    while (this.dedupe.size > DEDUPE_MAX) this.dedupe.delete(this.dedupe.keys().next().value as string);
    this.lastEvent = { event_id: evt.event_id, state: evt.state, request_id: evt.request_id, applied: res.applied, reason: res.reason, sender: evt.sender ?? DEFAULT_SENDER, at: new Date(now).toISOString() };
    return { res, changed: this.current !== before };
  }

  private decide(evt: SmEvent, now: number): EventResult {
    const rid = evt.request_id ?? null;
    const req = rid ? this.req(rid) : null;
    let origin = evt.origin || 'unknown';
    let note: string | undefined;
    if (origin === 'robot') { origin = 'unknown'; note = 'origin_downgraded'; }
    let gen = 0;
    if (req) {
      gen = evt.generation ?? req.lastGen + 1;
      if (gen <= req.lastGen) return this.result(false, 'stale_generation');
      if (req.order <= this.watermark) return this.result(false, 'stale_after_timeout');
      if (req.closed) return this.result(false, 'request_closed');
    }
    const active = this.activeRequestId();
    if (active && rid !== active) {
      if (rid === null) return this.result(false, 'active_request_busy');
      const activeReq = this.requests.get(active);
      if (activeReq && req && req.order < activeReq.order) return this.result(false, 'stale_request');
    }
    if (req) {
      req.lastGen = gen;
      if (TERMINAL_STATES.has(evt.state)) req.closed = true;
    }
    this.current = { state: evt.state, expression: evt.expression || 'neutral', origin, request_id: rid, detail: evt.detail || '', since: now, generation: gen, sender: evt.sender ?? DEFAULT_SENDER };
    return this.result(true, note || 'applied');
  }

  /** Watchdog alarm fired: return to idle, close the timed-out request, raise the stale watermark. */
  watchdog(now = Date.now()): boolean {
    if (this.current.state === 'idle') return false;
    const timedOut = this.current.request_id ? this.requests.get(this.current.request_id) : null;
    if (timedOut) { timedOut.closed = true; this.watermark = Math.max(this.watermark, timedOut.order); }
    this.current = { state: 'idle', expression: 'neutral', origin: 'unknown', request_id: null, detail: '', since: now, generation: 0, sender: DEFAULT_SENDER };
    return true;
  }

  snapshot() {
    return { ...this.current, active_request_id: this.activeRequestId() };
  }
}
