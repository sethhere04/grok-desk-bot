import { describe, it, expect, afterEach } from 'vitest';
import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { workerFetch, S, openDisplay, faceHello, familyHello, tool, uid, inDesk } from './helpers';
import { describeWeather, getFamilyWeather, parseWeather, resetWeatherCache, setWeatherFetch, WEATHER_TTL_MS } from '../src/weather';

const FAMILY_URL = 'https://hooks.example/family/secret-family-path-RRRR';
const FAMILY_KEY = 'secret-family-key-' + 'X'.repeat(32);
const GROK_URL = 'https://hooks.example/routine/secret-routine-path-QQQQ';
const GROK_KEY = 'secret-routine-key-' + 'W'.repeat(30);

const ask = (body: unknown, token: string, headers: Record<string, string> = {}) =>
  workerFetch('/ask', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, ...headers }, body: JSON.stringify(body) });

async function configureBoth(respond: (u: string, i: RequestInit) => Promise<Response> = async () => new Response('ok')) {
  const seen: { u: string; body: any }[] = [];
  await (runInDurableObject as any)(((env as any).DESK as DurableObjectNamespace).get(((env as any).DESK as DurableObjectNamespace).idFromName('desk')), async (inst: any) => {
    inst.env.GROKBOT_WEBHOOK_URL = GROK_URL;
    inst.env.GROKBOT_WEBHOOK_KEY = GROK_KEY;
    inst.env.FAMILY_WEBHOOK_URL = FAMILY_URL;
    inst.env.FAMILY_WEBHOOK_KEY = FAMILY_KEY;
    inst.lastAskAt = 0;
    inst.lastFamilyAskAt = 0;
    inst.askSleep = async () => {};
    inst.askFetch = async (u: string, i: RequestInit) => { seen.push({ u, body: JSON.parse(String(i.body)) }); return respond(u, i); };
  });
  return seen;
}

describe('family mode', () => {
  it('serves /family as a distinct shell and leaves /face unchanged', async () => {
    const face = await workerFetch('/face');
    const html = await face.text();
    expect(html).toContain('Grok Desk Bot face');
    expect(html).not.toContain('data-family="true"');
    expect(html).toContain('Ask Grok Bot');
    const fam = await workerFetch('/family');
    expect(fam.status).toBe(200);
    expect(fam.headers.get('content-security-policy')).toContain("script-src 'self'");
    expect(fam.headers.get('content-security-policy')).toContain("img-src 'self' data: https:");
    const familyHtml = await fam.text();
    expect(familyHtml).toContain('data-family="true"');
    expect(familyHtml).toContain('<title>Family</title>');
    expect(familyHtml).toContain('Ask Family');
    expect(familyHtml).toContain('/family/app.js');
    expect(familyHtml).toContain('/family/family.css');
    expect(familyHtml).toContain('Recent asks');
    expect(familyHtml).toContain('Calendar');
    expect(familyHtml).toContain('Grocery List');
    expect(familyHtml).toContain('id="bot-board"');
    expect(familyHtml).toContain('id="board-alert"');
    expect(familyHtml).toContain('id="show"');
    expect(familyHtml).toContain('id="convo"');
    expect(familyHtml).toContain('id="convo-face"');
    expect(familyHtml).toMatch(/id="convo"[^>]*hidden/);
    expect(familyHtml).toContain('/face/engine.js');
    expect(familyHtml).toContain('/family/convo-state.js');
    expect(familyHtml).not.toContain('Ask Grok Bot');
    expect(familyHtml).not.toContain('/face/app.js');
    const app = await (await workerFetch('/family/app.js')).text();
    expect(app).toContain("const STORE = 'gdb.family.face.v1'");
    expect(app).toContain("const FW = 'family-face-1.16.1'");
    expect(app).toContain("Family isn’t connected yet.");
    expect(app).toContain("m.type === 'show'");
    expect(app).toContain("m.type === 'board'");
    expect(app).toContain("m.type === 'convo'");
    expect(familyHtml).toContain('Bot board');
    // v1.16.1: Hey Grok is the only voice button; the typed ask bar stays.
    expect(familyHtml).not.toContain('id="mic-btn"');
    expect(familyHtml).not.toContain('Ask by voice');
    expect(familyHtml).toContain('id="hey-btn"');
    expect(familyHtml).toContain('id="ask-input"');
    expect(familyHtml).toContain('Tap Hey Grok or type a question.');
    expect(app).not.toContain('SpeechRecognition');
    expect(app).not.toContain("'mic-btn'");
  });

  it('rejects the family token on a workshop face and the face token on a family face', async () => {
    const wrongOnMain = await openDisplay(faceHello({ token: S.family }));
    expect((await wrongOnMain.next((m) => m.type === 'error')).reason).toBe('unauthorized');
    expect((await wrongOnMain.closed).code).toBe(4401);
    const wrongOnFamily = await openDisplay(familyHello({ token: S.face }));
    expect((await wrongOnFamily.next((m) => m.type === 'error')).reason).toBe('unauthorized');
    expect((await wrongOnFamily.closed).code).toBe(4401);
    const asEsp = await openDisplay({ type: 'hello', device_id: 'desk-01', role: 'esp32', token: S.family });
    expect((await asEsp.next((m) => m.type === 'error')).reason).toBe('unauthorized');
    const ok = await openDisplay(familyHello());
    const snap = await ok.next((m) => m.type === 'snapshot');
    expect(snap.lane).toBe('family');
    expect(snap.family_connected).toBe(false);
    expect(snap.chat).toEqual([]);
    expect(snap.history).toEqual([]);
    ok.ws.close();
  });

  it('says the family face is not connected until the Family webhook secrets are set', async () => {
    const r = await ask({ text: 'hi family' }, S.family);
    expect(r.status).toBe(503);
    expect(await r.json()).toEqual({ ok: false, reason: 'not_configured' });
  });

  it('routes family /ask to the Family webhook and workshop /ask to Grok Bot only', async () => {
    const seen = await configureBoth();
    const main = await openDisplay(faceHello());
    const fam = await openDisplay(familyHello());
    await main.next((m) => m.type === 'snapshot');
    await fam.next((m) => m.type === 'snapshot');
    expect((await ask({ text: 'workshop question', device: 'browser-face' }, S.face)).status).toBe(202);
    expect((await ask({ text: 'family question', device: 'family-face' }, S.family)).status).toBe(202);
    expect(seen).toHaveLength(2);
    expect(seen[0]).toMatchObject({ u: GROK_URL, body: { source: 'grok-desk-bot', transcript: 'workshop question', device_id: 'browser-face' } });
    expect(seen[1]).toMatchObject({ u: FAMILY_URL, body: { source: 'grok-desk-bot-family', transcript: 'family question', device_id: 'family-face' } });
    const mainChat = main.msgs.filter((m) => m.type === 'chat');
    const famChat = fam.msgs.filter((m) => m.type === 'chat');
    expect(mainChat).toHaveLength(1);
    expect(mainChat[0].text).toBe('workshop question');
    expect(famChat).toHaveLength(1);
    expect(famChat[0].text).toBe('family question');
    main.ws.close(); fam.ws.close();
  });

  it('keeps Family cards off workshop faces and workshop cards off the family face', async () => {
    const main = await openDisplay(faceHello());
    const fam = await openDisplay(familyHello());
    await main.next((m) => m.type === 'snapshot');
    await fam.next((m) => m.type === 'snapshot');
    await tool('robot_notify', { event_id: uid(), title: 'Deal drop', sender: 'Store Manager' });
    expect(await main.next((m) => m.type === 'notify')).toMatchObject({ title: 'Deal drop' });
    await tool('robot_notify', { event_id: uid(), title: 'Dinner is ready', sender: 'Family' });
    expect(await fam.next((m) => m.type === 'notify')).toMatchObject({ title: 'Dinner is ready' });
    expect(main.msgs.filter((m) => m.type === 'notify').map((m) => m.title)).toEqual(['Deal drop']);
    expect(fam.msgs.filter((m) => m.type === 'notify').map((m) => m.title)).toEqual(['Dinner is ready']);
    await tool('robot_event', { event_id: uid(), state: 'thinking', origin: 'desktop', request_id: null, sender: 'Grok Bot', detail: 'Working…' });
    expect(await main.next((m) => m.type === 'state' && m.state === 'thinking')).toMatchObject({ sender: { name: 'Grok Bot' } });
    expect(fam.msgs.some((m) => m.type === 'state' && m.sender?.name === 'Grok Bot')).toBe(false);
    const main2 = await openDisplay(faceHello({ device_id: 'ipad-face' }));
    const fam2 = await openDisplay(familyHello({ device_id: 'kitchen-ipad' }));
    const snapMain = await main2.next((m) => m.type === 'snapshot');
    const snapFam = await fam2.next((m) => m.type === 'snapshot');
    expect(snapMain.history.some((h: any) => h.title === 'Deal drop')).toBe(true);
    expect(snapMain.history.some((h: any) => h.title === 'Dinner is ready')).toBe(false);
    expect(snapFam.history.some((h: any) => h.title === 'Dinner is ready')).toBe(true);
    expect(snapFam.history.some((h: any) => h.title === 'Deal drop')).toBe(false);
    main.ws.close(); fam.ws.close(); main2.ws.close(); fam2.ws.close();
  });

  it('delivers a card targeted at a family device_id to that family face only', async () => {
    const main = await openDisplay(faceHello());
    const kitchen = await openDisplay(familyHello({ device_id: 'kitchen-ipad' }));
    const other = await openDisplay(familyHello({ device_id: 'playroom-ipad' }));
    await main.next((m) => m.type === 'snapshot');
    await kitchen.next((m) => m.type === 'snapshot');
    await other.next((m) => m.type === 'snapshot');
    await tool('robot_notify', { event_id: uid(), title: 'For the kitchen', sender: 'Grok Bot', device_id: 'kitchen-ipad' });
    expect(await kitchen.next((m) => m.type === 'notify')).toMatchObject({ title: 'For the kitchen' });
    expect(main.msgs.some((m) => m.type === 'notify' && m.title === 'For the kitchen')).toBe(false);
    expect(other.msgs.some((m) => m.type === 'notify' && m.title === 'For the kitchen')).toBe(false);
    main.ws.close(); kitchen.ws.close(); other.ws.close();
  });

  it('does not push Home Assistant face_state to family faces', async () => {
    const main = await openDisplay(faceHello());
    const fam = await openDisplay(familyHello());
    await main.next((m) => m.type === 'snapshot');
    const snap = await fam.next((m) => m.type === 'snapshot');
    expect(snap.convo).toBeNull();
    const r = await inDesk(async (inst: any) => inst.faceState('listening'));
    expect(r).toMatchObject({ ok: true, displays: 1 });
    expect(await main.next((m) => m.type === 'face_state')).toMatchObject({ state: 'listening' });
    expect(fam.msgs.some((m) => m.type === 'face_state' || m.type === 'convo')).toBe(false);
    main.ws.close(); fam.ws.close();
  });

  it('pushes a kitchen-targeted face-state sequence to the family lane as convo frames, in order', async () => {
    const main = await openDisplay(faceHello());
    const fam = await openDisplay(familyHello());
    await main.next((m) => m.type === 'snapshot');
    await fam.next((m) => m.type === 'snapshot');
    const seqBefore = (await tool('robot_status', {})).seq;
    const steps = [
      { state: 'wake', target: 'kitchen', bot: 'Grok Bot' },
      { state: 'listening', target: 'kitchen', you: 'what is on the calendar' },
      { state: 'thinking', target: 'kitchen' },
      { state: 'speaking', target: 'kitchen', reply: 'Soccer is at 5.' },
      { state: 'idle', target: 'kitchen' },
    ];
    for (const step of steps) {
      const r = await inDesk(async (inst: any) => inst.faceState(step));
      expect(r, JSON.stringify(step)).toMatchObject({ ok: true, status: 200, state: step.state, target: 'kitchen' });
    }
    const states = [];
    for (const expected of ['wake', 'listening', 'thinking', 'speaking', 'idle']) {
      const m = await fam.next((x) => x.type === 'convo' && x.state === expected);
      states.push(m.state);
      expect(m.bot).toBe('Grok Bot');
      expect(m.seq).toBeUndefined();
      if (expected === 'listening') expect(m.you).toBe('what is on the calendar');
      if (expected === 'speaking') expect(m.reply).toBe('Soccer is at 5.');
    }
    expect(states).toEqual(['wake', 'listening', 'thinking', 'speaking', 'idle']);
    expect(main.msgs.some((m) => m.type === 'convo' || (m.type === 'face_state' && m.state === 'wake'))).toBe(false);
    expect((await tool('robot_status', {})).seq).toBe(seqBefore);
    const mid = await openDisplay(familyHello({ device_id: 'kitchen-convo' }));
    // last posted state was idle, so a reconnect should not restore a live call
    const snap = await mid.next((m) => m.type === 'snapshot');
    expect(snap.convo).toBeNull();
    mid.ws.close(); main.ws.close(); fam.ws.close();
  });

  it('keeps an in-progress kitchen convo on a family snapshot, and robot_event target kitchen does not move the workshop face', async () => {
    const main = await openDisplay(faceHello());
    const fam = await openDisplay(familyHello());
    await main.next((m) => m.type === 'snapshot');
    await fam.next((m) => m.type === 'snapshot');
    const ev = await tool('robot_event', { event_id: uid(), state: 'listening', origin: 'desktop', request_id: null, sender: 'Grok Bot', target: 'kitchen', you: 'show the grocery list', bot: 'Chef' });
    expect(ev).toMatchObject({ ok: true, applied: true, convo: true });
    const frame = await fam.next((m) => m.type === 'convo');
    expect(frame).toMatchObject({ state: 'listening', bot: 'Chef', you: 'show the grocery list' });
    expect(main.msgs.some((m) => m.type === 'convo' || m.type === 'state')).toBe(false);
    const mid = await openDisplay(familyHello({ device_id: 'kitchen-live' }));
    const snap = await mid.next((m) => m.type === 'snapshot');
    expect(snap.convo).toMatchObject({ state: 'listening', bot: 'Chef', you: 'show the grocery list' });
    expect((await tool('robot_status', {})).convo).toMatchObject({ state: 'listening', bot: 'Chef' });
    mid.ws.close(); main.ws.close(); fam.ws.close();
  });

  it('sends target kitchen cards to the family lane only, and keeps default notifies off it', async () => {
    const main = await openDisplay(faceHello());
    const fam = await openDisplay(familyHello());
    await main.next((m) => m.type === 'snapshot');
    await fam.next((m) => m.type === 'snapshot');
    await tool('robot_notify', { event_id: uid(), title: 'Workshop only', sender: 'Grok Bot' });
    expect(await main.next((m) => m.type === 'notify' && m.title === 'Workshop only')).toMatchObject({ title: 'Workshop only' });
    expect(fam.msgs.some((m) => m.type === 'notify' && m.title === 'Workshop only')).toBe(false);
    await tool('robot_notify', { event_id: uid(), title: 'Kitchen ping', body: 'On the iPad', sender: 'Grok Bot', target: 'kitchen', speak: true });
    const n = await fam.next((m) => m.type === 'notify' && m.title === 'Kitchen ping');
    expect(n).toMatchObject({ title: 'Kitchen ping', body: 'On the iPad', speak: true, sender: { name: 'Grok Bot' } });
    expect(main.msgs.some((m) => m.type === 'notify' && m.title === 'Kitchen ping')).toBe(false);
    const fam2 = await openDisplay(familyHello({ device_id: 'kitchen-ipad' }));
    const snap = await fam2.next((m) => m.type === 'snapshot');
    expect(snap.history.some((h: any) => h.title === 'Kitchen ping')).toBe(true);
    expect(snap.chat.some((c: any) => c.role === 'bot' && /Kitchen ping/.test(c.text))).toBe(true);
    expect(snap.history.some((h: any) => h.title === 'Workshop only')).toBe(false);
    const alias = await tool('robot_notify', { event_id: uid(), title: 'Family alias', sender: 'Grok Bot', target: 'family' });
    expect(alias.ok).toBe(true);
    expect(main.msgs.some((m) => m.type === 'notify' && m.title === 'Family alias')).toBe(false);
    const fam3 = await openDisplay(familyHello({ device_id: 'playroom-ipad' }));
    const snap3 = await fam3.next((m) => m.type === 'snapshot');
    expect(snap3.history.some((h: any) => h.title === 'Family alias')).toBe(true);
    expect(snap3.history.some((h: any) => h.title === 'Kitchen ping')).toBe(true);
    main.ws.close(); fam.ws.close(); fam2.ws.close(); fam3.ws.close();
  });

  it('sends target all cards to both lanes', async () => {
    const main = await openDisplay(faceHello());
    const fam = await openDisplay(familyHello());
    await main.next((m) => m.type === 'snapshot');
    await fam.next((m) => m.type === 'snapshot');
    await tool('robot_notify', { event_id: uid(), title: 'Both screens', sender: 'Grok Bot', target: 'all' });
    expect(await main.next((m) => m.type === 'notify' && m.title === 'Both screens')).toBeTruthy();
    expect(await fam.next((m) => m.type === 'notify' && m.title === 'Both screens')).toBeTruthy();
    main.ws.close(); fam.ws.close();
  });

  it('shows a kitchen list panel and a notify fallback on family displays only', async () => {
    const main = await openDisplay(faceHello());
    const fam = await openDisplay(familyHello());
    await main.next((m) => m.type === 'snapshot');
    await fam.next((m) => m.type === 'snapshot');
    const r = await tool('robot_show', { event_id: uid(), title: 'Grocery list', kind: 'list', items: ['Milk', 'Eggs', 'Bread'], sender: 'Grok Bot' });
    expect(r).toMatchObject({ ok: true, kind: 'list', title: 'Grocery list', body: 'Milk, Eggs, Bread' });
    const show = await fam.next((m) => m.type === 'show');
    expect(show).toMatchObject({ title: 'Grocery list', kind: 'list', items: ['Milk', 'Eggs', 'Bread'], dismissible: true });
    const fallback = await fam.next((m) => m.type === 'notify' && m.title === 'Grocery list');
    expect(fallback).toMatchObject({ body: 'Milk, Eggs, Bread', show_fallback: true, sender: { name: 'Grok Bot' } });
    expect(main.msgs.some((m) => m.type === 'show' || (m.type === 'notify' && m.title === 'Grocery list'))).toBe(false);
    const fam2 = await openDisplay(familyHello({ device_id: 'kitchen-ipad' }));
    const snap = await fam2.next((m) => m.type === 'snapshot');
    expect(snap.show).toMatchObject({ title: 'Grocery list', kind: 'list', items: ['Milk', 'Eggs', 'Bread'] });
    fam2.send({ type: 'dismiss', event_id: show.event_id });
    expect(await fam.next((m) => m.type === 'dismissed' && m.event_id === show.event_id)).toMatchObject({ show: true, reason: 'dismissed' });
    const fam3 = await openDisplay(familyHello({ device_id: 'playroom-ipad' }));
    const snap3 = await fam3.next((m) => m.type === 'snapshot');
    expect(snap3.show).toBeNull();
    main.ws.close(); fam.ws.close(); fam2.ws.close(); fam3.ws.close();
  });

  it('rejects a robot_show with the wrong payload for its kind', async () => {
    const bad = await tool('robot_show', { event_id: uid(), title: 'Nope', kind: 'image', url: 'http://example.com/x.png' });
    expect(bad).toMatchObject({ ok: false, reason: 'invalid_input' });
    const missing = await tool('robot_show', { event_id: uid(), title: 'Nope', kind: 'list' });
    expect(missing).toMatchObject({ ok: false, reason: 'invalid_input' });
    const sched = await tool('robot_show', { event_id: uid(), title: 'Tomorrow', kind: 'schedule', items: [{ time: '3:00 PM', label: 'Soccer' }, { time: '6:00 PM', label: 'Dinner' }], sender: 'Grok Bot' });
    expect(sched).toMatchObject({ ok: true, kind: 'schedule', body: '3:00 PM Soccer · 6:00 PM Dinner' });
  });

  it('posts and persists bot-board tiles, newest first, without touching Family chat', async () => {
    const main = await openDisplay(faceHello());
    const fam = await openDisplay(familyHello());
    await main.next((m) => m.type === 'snapshot');
    const snap0 = await fam.next((m) => m.type === 'snapshot');
    expect(snap0.board).toMatchObject({ tiles: [], stale_ms: 12 * 60 * 60_000, drop_ms: 48 * 60 * 60_000 });
    const first = await tool('robot_board', { event_id: uid(), sender: 'Grok Bot', title: 'Board is live', body: 'The kitchen bot board is ready.' });
    expect(first).toMatchObject({ ok: true, sender: 'Grok Bot', title: 'Board is live', tiles: 1, cleared: false, alert: false });
    const b1 = await fam.next((m) => m.type === 'board');
    expect(b1.tiles).toHaveLength(1);
    expect(b1.tiles[0]).toMatchObject({ title: 'Board is live', body: 'The kitchen bot board is ready.', sender: { name: 'Grok Bot' }, stale: false, priority: 'normal' });
    expect(b1.updated.title).toBe('Board is live');
    expect(b1.alert).toBeNull();
    const second = await tool('robot_board', { event_id: uid(), sender: 'Test', title: 'Test tile', items: ['Alpha', 'Beta'], priority: 'alert' });
    expect(second).toMatchObject({ ok: true, sender: 'Test', tiles: 2, alert: true, priority: 'alert' });
    const b2 = await fam.next((m) => m.type === 'board' && m.updated?.sender?.name === 'Test');
    expect(b2.tiles.map((t: any) => t.sender.name)).toEqual(['Test', 'Grok Bot']);
    expect(b2.tiles[0].items).toEqual(['Alpha', 'Beta']);
    expect(b2.alert).toMatchObject({ title: 'Test tile', sender: { name: 'Test' } });
    expect(main.msgs.some((m) => m.type === 'board')).toBe(false);
    const fam2 = await openDisplay(familyHello({ device_id: 'kitchen-ipad' }));
    const snap = await fam2.next((m) => m.type === 'snapshot');
    expect(snap.board.tiles.map((t: any) => t.sender.name)).toEqual(['Test', 'Grok Bot']);
    expect(snap.chat.some((c: any) => /Board is live|Test tile/.test(c.text || ''))).toBe(false);
    const cleared = await tool('robot_board', { event_id: uid(), sender: 'Test', clear: true });
    expect(cleared).toMatchObject({ ok: true, cleared: true, sender: 'Test', tiles: 1 });
    const b3 = await fam.next((m) => m.type === 'board' && m.cleared?.sender === 'Test');
    expect(b3.tiles.map((t: any) => t.sender.name)).toEqual(['Grok Bot']);
    expect(b3.alert).toBeNull();
    const fam3 = await openDisplay(familyHello({ device_id: 'playroom-ipad' }));
    const snap3 = await fam3.next((m) => m.type === 'snapshot');
    expect(snap3.board.tiles).toHaveLength(1);
    expect(snap3.board.tiles[0].title).toBe('Board is live');
    main.ws.close(); fam.ws.close(); fam2.ws.close(); fam3.ws.close();
  });

  it('updates a kitchen tile when pin is true, but ignores pin on a workshop-only notify', async () => {
    const fam = await openDisplay(familyHello());
    await fam.next((m) => m.type === 'snapshot');
    await tool('robot_notify', { event_id: uid(), title: 'Workshop pin', body: 'Should not land on the board', sender: 'Store Manager', pin: true });
    expect(fam.msgs.some((m) => m.type === 'board')).toBe(false);
    await tool('robot_notify', { event_id: uid(), title: 'Kitchen pin', body: 'On the board', sender: 'Grok Bot', target: 'kitchen', pin: true });
    const b = await fam.next((m) => m.type === 'board');
    expect(b.tiles.some((t: any) => t.title === 'Kitchen pin' && t.body === 'On the board' && t.sender.name === 'Grok Bot')).toBe(true);
    expect(fam.msgs.some((m) => m.type === 'notify' && m.title === 'Kitchen pin')).toBe(true);
    const show = await tool('robot_show', { event_id: uid(), title: 'Pinned list', kind: 'list', items: ['Milk', 'Eggs'], sender: 'Chef', pin: true });
    expect(show.ok).toBe(true);
    const b2 = await fam.next((m) => m.type === 'board' && m.updated?.sender?.name === 'Chef');
    expect(b2.updated).toMatchObject({ title: 'Pinned list', items: ['Milk', 'Eggs'] });
    const fam2 = await openDisplay(familyHello({ device_id: 'kitchen-board' }));
    const snap = await fam2.next((m) => m.type === 'snapshot');
    expect(snap.chat.some((c: any) => /Kitchen pin|Pinned list|Workshop pin/.test(c.text || ''))).toBe(false);
    fam.ws.close(); fam2.ws.close();
  });

  it('rejects a robot_board with no title unless clearing, and drops stale tiles after 48h', async () => {
    const missing = await tool('robot_board', { event_id: uid(), sender: 'Grok Bot' });
    expect(missing).toMatchObject({ ok: false, reason: 'invalid_input' });
    const posted = await tool('robot_board', { event_id: uid(), sender: 'Old Bot', title: 'Stale soon' });
    expect(posted.ok).toBe(true);
    await inDesk(async (inst: any) => {
      const t = inst.board.find((x: any) => x.sender === 'Old Bot');
      expect(t).toBeTruthy();
      t.updated_at = new Date(Date.now() - 49 * 60 * 60_000).toISOString();
      const dropped = inst.pruneBoard(Date.now());
      expect(dropped).toBeGreaterThanOrEqual(1);
      expect(inst.board.some((x: any) => x.sender === 'Old Bot')).toBe(false);
    });
  });
});


const SAMPLE = {
  current: { time: '2026-11-12T18:00', temperature_2m: 48.2, weather_code: 3, is_day: 0 },
  daily: { time: ['2026-11-12'], temperature_2m_max: [55.4], temperature_2m_min: [36.1] },
};

describe('family weather', () => {
  afterEach(() => { resetWeatherCache(); setWeatherFetch(fetch); });

  it('parses Open-Meteo current temp plus today high and low in °F', () => {
    const d = parseWeather(SAMPLE, Date.parse('2026-11-12T23:00:00Z'));
    expect(d).toMatchObject({ ok: true, place: 'New York, NY', temp_f: 48, high_f: 55, low_f: 36, code: 3, summary: 'Overcast', is_day: false });
    expect(describeWeather(0, true).icon).toBe('☀️');
    expect(parseWeather({ current: {}, daily: {} })).toBeNull();
  });

  it('GET /family/weather is same-origin JSON and caches a successful fetch', async () => {
    let calls = 0;
    setWeatherFetch(async () => { calls += 1; return new Response(JSON.stringify(SAMPLE), { status: 200, headers: { 'content-type': 'application/json' } }); });
    const r = await workerFetch('/family/weather');
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('public, max-age=600');
    expect(await r.json()).toMatchObject({ ok: true, temp_f: 48, high_f: 55, low_f: 36, summary: 'Overcast' });
    expect((await workerFetch('/family/weather')).status).toBe(200);
    expect(calls).toBe(1);
  });

  it('serves stale weather if a refresh fails, otherwise 502', async () => {
    const first = await getFamilyWeather(1_000, async () => new Response(JSON.stringify(SAMPLE), { status: 200 }));
    expect(first.ok).toBe(true);
    const stale = await getFamilyWeather(1_000 + WEATHER_TTL_MS + 1, async () => new Response('nope', { status: 500 }));
    expect(stale).toMatchObject({ ok: true, temp_f: 48 });
    resetWeatherCache();
    const miss = await getFamilyWeather(1, async () => { throw new Error('offline'); });
    expect(miss).toEqual({ ok: false, error: 'weather_unavailable' });
    setWeatherFetch(async () => { throw new Error('offline'); });
    const r = await workerFetch('/family/weather');
    expect(r.status).toBe(502);
    expect(await r.json()).toEqual({ ok: false, error: 'weather_unavailable' });
  });
});
