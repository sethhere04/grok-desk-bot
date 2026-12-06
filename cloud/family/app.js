// Family kitchen dashboard: talk to Family, clock, weather, recent asks.
// v1.15.0 hub mode: carousel, timers + alarms, answer cards during calls, ambient clock, night mode, Echo talk button.
// Settings stay in gdb.family.face.v1 so an already-set-up iPad keeps working.
(() => {
  const $ = (id) => document.getElementById(id);
  const STORE = 'gdb.family.face.v1';
  const CHAT_STORE = 'gdb.family.face.chat.v1';
  const MUTE_KEY = 'gdb.family.face.mute';
  const FW = 'family-face-1.16.1';
  const DEFAULT_DEVICE = 'family-face';
  const PING = '{"type":"ping"}';
  const PING_MS = 30_000;
  const DEAD_MS = 75_000;
  const CHAT_MAX = 30;
  const TZ = 'America/New_York';

  let settings = null, ws = null, lastSeq = 0, attempt = 0, lastMsgAt = 0;
  let reconnectTimer = null, fatal = false, replaced = false;
  let sending = false, unlocked = false, pendingId = null, muted = localStorage.getItem(MUTE_KEY) === '1';
  let chat = loadChat(), speakingAudio = null;
  let talkState = 'idle', talkTimer = null, bridgeOnline = null; // v1.15.0 talk button (idle | calling | in-call | ending)
  let ipad = null, ipadCallId = null; // v1.16.0 a call using this iPad's own mic + speaker (IpadCall session)
  let lastShowMsg = null;

  function load() { try { const s = JSON.parse(localStorage.getItem(STORE) || 'null'); return s && s.host && s.token ? s : null; } catch { return null; } }
  function loadChat() {
    try {
      const rows = JSON.parse(localStorage.getItem(CHAT_STORE) || '[]');
      return Array.isArray(rows) ? rows.filter(isChat).slice(-CHAT_MAX) : [];
    } catch { return []; }
  }
  function saveChat() {
    try { localStorage.setItem(CHAT_STORE, JSON.stringify(chat.slice(-CHAT_MAX))); } catch { /* quota */ }
  }
  const isChat = (c) => c && (c.role === 'you' || c.role === 'bot') && typeof c.text === 'string';
  const isCard = (c) => c && typeof c === 'object' && typeof c.event_id === 'string';

  function setConn(kind, label) {
    $('conn').className = 'conn-' + kind;
    $('conn-label').textContent = label;
    $('app').classList.toggle('disconnected', kind !== 'up');
  }
  function setStatus(text, kind) {
    const el = $('status');
    el.hidden = !text;
    el.className = kind || '';
    el.textContent = text || '';
  }

  // ---- clock + night theme ----
  function tickClock() {
    const now = new Date();
    const timeFmt = new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour: 'numeric', minute: '2-digit' });
    const dateFmt = new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'long', month: 'long', day: 'numeric' });
    const clockText = timeFmt.format(now);
    $('clock').textContent = clockText;
    $('date').textContent = dateFmt.format(now);
    const convoClock = $('convo-clock');
    if (convoClock) convoClock.textContent = clockText;
    const amb = $('ambient-clock');
    if (amb) { amb.textContent = clockText; $('ambient-date').textContent = dateFmt.format(now); }
  }
  function applyTheme(night) {
    document.documentElement.setAttribute('data-theme', night ? 'night' : 'day');
    const meta = $('theme-color');
    if (meta) meta.setAttribute('content', night ? '#1A1511' : '#F3E8D8');
  }
  function hourInTz(d = new Date()) {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour: 'numeric', hourCycle: 'h23' }).formatToParts(d);
    return Number((parts.find((p) => p.type === 'hour') || {}).value);
  }
  let weatherIsDay = null;
  let weather = null;
  function refreshTheme() {
    if (weatherIsDay === true) applyTheme(false);
    else if (weatherIsDay === false) applyTheme(true);
    else { const h = hourInTz(); applyTheme(h >= 19 || h < 7); }
  }
  tickClock();
  refreshTheme();
  setInterval(() => { tickClock(); refreshTheme(); }, 1000);

  // ---- weather (worker-proxied Open-Meteo, same-origin so CSP stays 'self') ----
  async function loadWeather() {
    try {
      const r = await fetch('/family/weather', { headers: { accept: 'application/json' } });
      const d = await r.json();
      if (!d || !d.ok) return;
      weatherIsDay = d.is_day === true;
      weather = d;
      renderAmbientWeather();
      rebuildSlides();
      refreshTheme();
      $('weather-icon').textContent = d.icon || '';
      $('weather-temp').textContent = `${Math.round(d.temp_f)}°`;
      $('weather-summary').textContent = d.summary || '';
      $('weather-range').textContent = `High ${Math.round(d.high_f)}°  Low ${Math.round(d.low_f)}°`;
      $('weather-place').textContent = d.place || 'Weather';
      $('weather').hidden = false;
    } catch { /* leave hidden */ }
  }
  loadWeather();
  setInterval(loadWeather, 10 * 60 * 1000);

  // ---- chat list ----
  function relTime(iso) {
    const t = Date.parse(iso); if (!t) return '';
    return new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour: 'numeric', minute: '2-digit' }).format(new Date(t));
  }
  function deviceLabel(id) {
    if (!id) return 'You';
    const s = String(id);
    if (/kitchen/i.test(s)) return 'Kitchen iPad';
    if (/playroom/i.test(s)) return 'Playroom iPad';
    if (s === 'family-face' || s === DEFAULT_DEVICE) return 'You';
    return s;
  }
  function el(tag, cls, text) { const x = document.createElement(tag); if (cls) x.className = cls; if (text !== undefined) x.textContent = text; return x; }
  function bubble(kind, who, time, text, pending) {
    const b = el('div', 'bubble ' + kind + (pending ? ' pending' : ''));
    const meta = el('div', 'meta');
    meta.append(el('span', 'who', who));
    if (time) meta.append(el('span', 'time', time));
    b.append(meta, el('div', 'text', text));
    return b;
  }
  function renderChat() {
    const list = $('ask-list');
    const turns = [];
    let current = null;
    for (const c of chat.slice(-CHAT_MAX)) {
      if (c.role === 'you') {
        current = el('div', 'turn');
        current.append(bubble('you', deviceLabel(c.device), relTime(c.at), c.text));
        if (pendingId && c.request_id === pendingId) current.append(bubble('bot', 'Family', '', 'Asking Family…', true));
        turns.push(current);
      } else {
        const b = bubble('bot', c.sender || 'Family', relTime(c.at), c.text);
        if (current) current.append(b);
        else { current = el('div', 'turn'); current.append(b); turns.push(current); }
      }
    }
    if (pendingId && !chat.some((c) => c.role === 'you' && c.request_id === pendingId)) {
      const t = el('div', 'turn');
      t.append(bubble('bot', 'Family', '', 'Asking Family…', true));
      turns.push(t);
    }
    list.replaceChildren(...turns);
    list.scrollTop = list.scrollHeight;
  }
  function upsert(entry) {
    if (!isChat(entry)) return;
    const same = (x) =>
      (entry.request_id && x.request_id === entry.request_id && x.role === entry.role) ||
      (entry.event_id && x.event_id === entry.event_id);
    if (chat.some(same)) {
      chat = chat.map((x) => (same(x) ? { ...x, ...entry } : x));
    } else chat = [...chat, entry].slice(-CHAT_MAX);
    if (entry.role === 'bot') pendingId = null;
    saveChat();
    renderChat();
  }
  renderChat();

  // ---- bot board (shared tiles, one per sender; never mixed into Recent asks) ----
  const STALE_MS = 12 * 60 * 60_000;
  const DROP_MS = 48 * 60 * 60_000;
  let boardTiles = [];
  let boardStaleMs = STALE_MS;
  let boardDropMs = DROP_MS;
  let alertTimer = null;

  function tileTime(iso) {
    const t = Date.parse(iso); if (!t) return '';
    return new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour: 'numeric', minute: '2-digit' }).format(new Date(t));
  }
  function hideBoardAlert() {
    clearTimeout(alertTimer);
    alertTimer = null;
    $('board-alert').hidden = true;
    $('board-alert-sender').textContent = '';
    $('board-alert-title').textContent = '';
    $('board-alert-body').textContent = '';
  }
  function showBoardAlert(a) {
    if (!a || typeof a !== 'object' || !a.title) return;
    clearTimeout(alertTimer);
    $('board-alert-sender').textContent = (a.sender && a.sender.name) || '';
    $('board-alert-title').textContent = a.title;
    $('board-alert-body').textContent = a.body || '';
    $('board-alert').hidden = false;
    const ms = Number(a.duration_ms) > 0 ? Number(a.duration_ms) : 8000;
    alertTimer = setTimeout(hideBoardAlert, ms);
  }
  function renderBoard() {
    const now = Date.now();
    const live = boardTiles.filter((t) => t && t.updated_at && now - Date.parse(t.updated_at) < boardDropMs);
    if (live.length !== boardTiles.length) boardTiles = live;
    const nodes = live.map((t) => {
      const age = now - Date.parse(t.updated_at);
      const stale = t.stale === true || age >= boardStaleMs;
      const color = (t.sender && t.sender.color) || '';
      const name = (t.sender && t.sender.name) || 'Bot';
      const mono = (t.sender && t.sender.monogram) || name.slice(0, 2);
      const tile = el('article', 'bot-tile' + (stale ? ' stale' : '') + (t.priority === 'alert' && age < 60_000 ? ' alert' : ''));
      if (color) tile.style.setProperty('--tile-color', color);
      const top = el('div', 'bot-tile-top');
      const who = el('div', 'bot-tile-who');
      who.append(el('span', 'bot-mono', mono), el('span', 'bot-name', name));
      top.append(who, el('span', 'bot-time', tileTime(t.updated_at)));
      tile.append(top, el('h3', 'bot-title', t.title || ''));
      if (Array.isArray(t.items) && t.items.length) {
        const ul = el('ul', 'bot-items');
        for (const it of t.items) {
          const text = typeof it === 'string' ? it : (it && it.label) || '';
          if (text) ul.append(el('li', '', text));
        }
        tile.append(ul);
      } else if (t.body) tile.append(el('div', 'bot-body', t.body));
      return tile;
    });
    $('bot-tiles').replaceChildren(...nodes);
  }
  function applyBoard(m) {
    if (!m || typeof m !== 'object') return;
    if (Number.isFinite(m.stale_ms)) boardStaleMs = m.stale_ms;
    if (Number.isFinite(m.drop_ms)) boardDropMs = m.drop_ms;
    if (Array.isArray(m.tiles)) {
      boardTiles = m.tiles.filter((t) => t && typeof t === 'object' && t.title && t.updated_at);
      renderBoard();
      rebuildSlides();
    }
    if (m.alert) { wake('board-alert'); showBoardAlert(m.alert); }
  }
  renderBoard();
  setInterval(renderBoard, 60_000);
  $('board-alert').addEventListener('click', hideBoardAlert);

  // ---- spoken replies ----
  function renderMute() {
    $('mute-btn').classList.toggle('muted', muted);
    $('mute-btn').setAttribute('aria-pressed', String(muted));
    $('mute-btn').title = muted ? 'Spoken replies are muted' : 'Mute spoken replies';
  }
  function stopSpeech() {
    try { if (speakingAudio) { speakingAudio.pause(); speakingAudio.src = ''; } } catch {}
    speakingAudio = null;
    try { if (window.speechSynthesis) speechSynthesis.cancel(); } catch {}
  }
  function unlockSpeech() {
    if (unlocked) return;
    unlocked = true;
    try { if (window.speechSynthesis) { const u = new SpeechSynthesisUtterance(''); u.volume = 0; speechSynthesis.speak(u); } } catch {}
  }
  function ttsUrl() { return settings && settings.host !== location.host ? `https://${settings.host}/tts` : '/tts'; }
  function reportSpoken(eventId) {
    if (!eventId || !ws || ws.readyState !== 1) return;
    try { ws.send(JSON.stringify({ type: 'spoken', event_id: eventId })); } catch { /* closed */ }
  }
  async function speakReply(text, eventId) {
    if (muted || !text) return false;
    unlockSpeech();
    stopSpeech();
    settings = settings || load();
    if (settings) {
      try {
        const r = await fetch(ttsUrl(), { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${settings.token}` }, body: JSON.stringify({ text: String(text).slice(0, 400) }) });
        if (r.ok && /audio\//.test(r.headers.get('content-type') || '')) {
          const buf = await r.arrayBuffer();
          const url = URL.createObjectURL(new Blob([buf], { type: r.headers.get('content-type') || 'audio/mpeg' }));
          const audio = new Audio(url);
          speakingAudio = audio;
          await audio.play();
          await new Promise((res) => { audio.onended = () => res(true); audio.onerror = () => res(false); });
          URL.revokeObjectURL(url);
          if (speakingAudio === audio) speakingAudio = null;
          reportSpoken(eventId);
          return true;
        }
      } catch { /* fall through to browser voice */ }
    }
    if (!window.speechSynthesis) return false;
    const ok = await new Promise((res) => {
      const u = new SpeechSynthesisUtterance(String(text).slice(0, 400));
      u.onend = () => res(true);
      u.onerror = () => res(false);
      speechSynthesis.speak(u);
    });
    if (ok) reportSpoken(eventId);
    return ok;
  }
  $('mute-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    muted = !muted;
    localStorage.setItem(MUTE_KEY, muted ? '1' : '0');
    renderMute();
    if (muted) stopSpeech();
    else unlockSpeech();
  });
  renderMute();
  document.addEventListener('pointerdown', unlockSpeech, { capture: true, passive: true });

  // ---- kitchen show panel (list / schedule / image) ----
  let showTimer = null, showId = null;
  function hideShow() {
    clearTimeout(showTimer);
    showTimer = null;
    showId = null;
    $('show').hidden = true;
    $('show-body').replaceChildren();
    $('show-title').textContent = '';
    $('show-sender').textContent = '';
  }
  function dismissShow() {
    const id = showId;
    hideShow();
    if (id && ws && ws.readyState === 1) {
      try { ws.send(JSON.stringify({ type: 'dismiss', event_id: id })); } catch { /* closed */ }
    }
  }
  function renderShow(m) {
    if (!m || typeof m !== 'object' || typeof m.event_id !== 'string' || !m.title) return;
    // v1.15.0: during a hey-grok call the panel sits beside the face instead of covering it.
    if (convo && convo.visible) { setAnswer({ ...m, kind: m.kind || 'text' }); return; }
    wake('show');
    lastShowMsg = m;
    clearTimeout(showTimer);
    showId = m.event_id;
    $('show-sender').textContent = (m.sender && m.sender.name) || '';
    $('show-title').textContent = m.title;
    const body = $('show-body');
    body.replaceChildren();
    if (m.kind === 'list' && Array.isArray(m.items)) {
      const ul = el('ul', '', undefined);
      ul.id = 'show-list';
      for (const it of m.items) {
        const text = typeof it === 'string' ? it : (it && it.label) || '';
        if (text) ul.append(el('li', '', text));
      }
      body.append(ul);
    } else if (m.kind === 'schedule' && Array.isArray(m.items)) {
      const ul = el('ul', '', undefined);
      ul.id = 'show-schedule';
      for (const it of m.items) {
        if (!it || typeof it !== 'object') continue;
        const li = el('li', '');
        li.append(el('span', 'time', it.time || ''), el('span', 'label', it.label || ''));
        ul.append(li);
      }
      body.append(ul);
    } else if (m.kind === 'text') {
      body.append(el('p', 'show-text', m.body || ''));
    } else if (m.kind === 'image' && typeof m.url === 'string' && /^https:/.test(m.url)) {
      const img = el('img', '');
      img.id = 'show-image';
      img.alt = m.title;
      img.src = m.url;
      img.onerror = () => { body.replaceChildren(el('div', 'hint', 'Picture couldn’t be loaded.')); };
      body.append(img);
    }
    $('show').hidden = false;
    const ms = Number(m.remaining_ms ?? m.duration_ms ?? 0);
    if (ms > 0) showTimer = setTimeout(hideShow, ms);
  }
  $('show-dismiss').addEventListener('click', (e) => { e.stopPropagation(); dismissShow(); });
  $('show').addEventListener('click', (e) => { if (e.target === $('show')) dismissShow(); });

  // ---- hey-grok conversation face (hidden unless FamilyConvo says the call is up) ----
  const Convo = window.FamilyConvo;
  const Engine = window.GrokFaceEngine;
  let convo = Convo ? Convo.createState() : null;
  let convoAnim = null;
  let convoRaf = 0;
  let lastConvoFrame = 0;
  const convoCanvas = $('convo-face');
  if (Engine && convoCanvas && convoCanvas.getContext) {
    convoAnim = new Engine.Animator();
    convoAnim.setTarget('idle', 'neutral');
  }
  function renderConvo() {
    if (!convo) return;
    $('convo').hidden = !convo.visible;
    $('app').hidden = !!convo.visible;
    $('convo-bot').textContent = convo.visible ? (convo.bot || '') : '';
    $('convo-status').textContent = convo.visible ? (convo.label || '') : '';
    const you = $('convo-you');
    you.textContent = convo.you || '';
    you.hidden = !convo.you;
    const reply = $('convo-reply');
    reply.textContent = convo.reply || '';
    reply.hidden = !convo.reply;
    if (convoAnim) convoAnim.setTarget(convo.face || 'idle', 'neutral');
    renderTalk();
    if (convo.visible && !convoRaf) convoRaf = requestAnimationFrame(paintConvo);
    if (!convo.visible && convoRaf) { cancelAnimationFrame(convoRaf); convoRaf = 0; }
  }
  function paintConvo(ts) {
    convoRaf = 0;
    if (!convo || !convo.visible || !convoAnim || !convoCanvas) return;
    const dt = lastConvoFrame ? Math.min(50, ts - lastConvoFrame) : 16;
    lastConvoFrame = ts;
    const pose = convoAnim.update(dt);
    Engine.render(convoCanvas.getContext('2d'), pose);
    convoRaf = requestAnimationFrame(paintConvo);
  }
  function applyConvoEvent(event) {
    if (!Convo || !convo) return;
    const wasVisible = convo.visible;
    convo = Convo.apply(convo, event, Date.now());
    if (convo.visible && !wasVisible) onCallStart();
    if (!convo.visible && wasVisible) onCallEnd();
    if (convo.visible && talkState === 'calling') setTalkState('in-call');
    renderConvo();
  }
  setInterval(() => {
    if (!Convo || !convo || convo.mode !== 'call') return;
    applyConvoEvent({ type: 'tick' });
  }, 250);
  renderConvo();


  // ======================================================================= v1.15.0 kitchen hub
  const Hub = window.FamilyHub;
  let kitchenCfg = Hub ? Hub.settingsOf(null) : { night_start: '21:00', night_end: '06:30', night_mode: 'auto', idle_minutes: 3 };
  let clockOffset = 0; // server_now - Date.now()
  let lastActivity = Date.now();
  let ambientOn = false;
  let nightOn = false;

  // ---- sounds (Web Audio; iOS needs one touch first, so we unlock on the first tap) ----
  let actx = null;
  function audioCtx() {
    if (!actx) { const AC = window.AudioContext || window.webkitAudioContext; if (AC) { try { actx = new AC(); } catch { actx = null; } } }
    return actx;
  }
  function unlockAudio() {
    const c = audioCtx();
    if (c && c.state === 'suspended') { try { c.resume(); } catch {} }
    if (c) { try { const o = c.createOscillator(), g = c.createGain(); g.gain.value = 0; o.connect(g).connect(c.destination); o.start(); o.stop(c.currentTime + 0.01); } catch {} }
  }
  const audioReady = () => !!(actx && actx.state === 'running');
  function tone(freq, start, dur, vol = 0.22) {
    const c = audioCtx(); if (!c || c.state !== 'running') return;
    const o = c.createOscillator(), g = c.createGain();
    o.type = 'sine'; o.frequency.value = freq;
    const t0 = c.currentTime + start;
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(vol, t0 + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    o.connect(g).connect(c.destination); o.start(t0); o.stop(t0 + dur + 0.05);
  }
  const beepHigh = () => { tone(880, 0, 0.12); tone(1320, 0.13, 0.16); };
  const beepLow = () => { tone(660, 0, 0.12); tone(440, 0.13, 0.18); };
  const chime = () => { tone(1046, 0, 0.25, 0.3); tone(1318, 0.28, 0.25, 0.3); tone(1568, 0.56, 0.45, 0.3); };

  // ---- activity, ambient clock, night mode ----
  function overlayOpen() {
    return !$('show').hidden || !$('setup').hidden || !$('board-alert').hidden || !$('timer-alert').hidden || !!answer;
  }
  function wake() { lastActivity = Date.now(); if (ambientOn) exitAmbient(); }
  function enterAmbient() {
    ambientOn = true;
    $('ambient').hidden = false;
    document.body.classList.add('ambient-on');
    renderAmbient();
  }
  function exitAmbient() {
    ambientOn = false;
    $('ambient').hidden = true;
    document.body.classList.remove('ambient-on');
  }
  function renderAmbientWeather() {
    if (!weather || !weather.ok) { $('ambient-weather').hidden = true; return; }
    $('ambient-weather-icon').textContent = weather.icon || '';
    $('ambient-weather-temp').textContent = `${Math.round(weather.temp_f)}°`;
    $('ambient-weather-summary').textContent = `${weather.summary || ''} · H ${Math.round(weather.high_f)}° L ${Math.round(weather.low_f)}°`;
    $('ambient-weather').hidden = false;
  }
  let shiftN = 0;
  function renderAmbient() {
    const now = new Date();
    $('ambient').classList.toggle('night', nightOn);
    if (Hub) $('ambient').setAttribute('data-pal', Hub.palette(now));
    // Nudge the clock a little every minute so nothing burns into the screen.
    const n = Math.floor(Date.now() / 60_000);
    if (n !== shiftN) { shiftN = n; const dx = ((n * 37) % 41) - 20, dy = ((n * 53) % 31) - 15; $('ambient-inner').style.transform = `translate(${dx}px, ${dy}px)`; }
  }
  function hubTick() {
    const now = Date.now();
    if (Hub) {
      document.documentElement.setAttribute('data-pal', Hub.palette(new Date())); // wallpaper tint by time of day (1.15.1)
      const night = Hub.isNight(kitchenCfg, new Date());
      if (night !== nightOn) { nightOn = night; document.body.classList.toggle('night-mode', night); }
      const ring = Hub.ringingTimers(timers, now, clockOffset, dismissedTimers);
      if (!ambientOn && Hub.shouldAmbient({ ambient: ambientOn, callVisible: !!(convo && convo.visible), overlayOpen: overlayOpen(), ringing: ring.length > 0, calling: talkState !== 'idle', now, lastActivity, idleMs: Hub.idleMs(kitchenCfg, nightOn) })) enterAmbient();
      if (ambientOn) renderAmbient();
      renderTimers(now);
      updateRinging(ring);
    }
  }
  ['pointerdown', 'keydown', 'wheel'].forEach((ev) => document.addEventListener(ev, () => { unlockAudio(); lastActivity = Date.now(); }, { capture: true, passive: true }));
  $('ambient').addEventListener('click', (e) => { e.stopPropagation(); wake(); });

  // ---- timers + alarms (server is the source of truth; countdowns use the server clock offset) ----
  let timers = [];
  const dismissedTimers = new Set();
  let ringIds = '';
  let chimeTimer = null;
  function applyTimers(list) {
    if (!Array.isArray(list)) return;
    timers = list.filter((t) => t && typeof t.id === 'string' && Number.isFinite(t.ends_at));
    for (const id of [...dismissedTimers]) if (!timers.some((t) => t.id === id)) dismissedTimers.delete(id);
    rebuildSlides();
    hubTick();
  }
  function sendDismiss(id) {
    if (ws && ws.readyState === 1) { try { ws.send(JSON.stringify({ type: 'dismiss', event_id: id })); } catch {} }
  }
  function chip(t, now, withX) {
    const left = Hub.remaining(t, now, clockOffset);
    const ringing = t.ringing || left <= 0;
    const c = el('div', 'timer-chip' + (ringing ? ' ringing' : ''));
    const icon = t.kind === 'alarm' ? '⏰' : '⏲️';
    c.append(el('span', 't-label', `${icon} ${t.label}`), el('span', 't-left', ringing ? 'Done' : (t.kind === 'alarm' && left > 3600_000 ? alarmAt(t.ends_at) : Hub.formatRemaining(left))));
    if (withX) {
      const x = el('button', 't-x', '✕');
      x.type = 'button';
      x.setAttribute('aria-label', `Cancel ${t.label}`);
      x.addEventListener('click', (e) => { e.stopPropagation(); dismissedTimers.add(t.id); sendDismiss(t.id); timers = timers.filter((y) => y.id !== t.id); rebuildSlides(); hubTick(); });
      c.append(x);
    }
    return c;
  }
  function alarmAt(ms) { return new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour: 'numeric', minute: '2-digit' }).format(new Date(ms)); }
  let lastTimerPaint = '';
  function renderTimers(now) {
    const live = timers.filter((t) => !dismissedTimers.has(t.id));
    const sig = live.map((t) => t.id + ':' + Math.ceil(Hub.remaining(t, now, clockOffset) / 1000) + (t.ringing ? 'r' : '')).join('|') + (nightOn ? 'n' : '');
    if (sig === lastTimerPaint) return;
    lastTimerPaint = sig;
    for (const [id, withX] of [['timer-strip', true], ['convo-timers', false], ['ambient-timers', false]]) {
      const box = $(id);
      box.replaceChildren(...live.map((t) => chip(t, now, withX)));
      box.hidden = live.length === 0;
    }
    const slideTimers = document.querySelector('.slide-timers');
    if (slideTimers) slideTimers.replaceChildren(...live.map((t) => chip(t, now, false)));
  }
  function updateRinging(ring) {
    const ids = ring.map((t) => t.id).join(',');
    if (ids === ringIds) return;
    ringIds = ids;
    if (!ring.length) { $('timer-alert').hidden = true; clearInterval(chimeTimer); chimeTimer = null; return; }
    wake();
    $('timer-alert-kind').textContent = ring.some((t) => t.kind === 'alarm') ? (ring.length > 1 ? 'Alarms' : 'Alarm') : (ring.length > 1 ? 'Timers done' : 'Timer done');
    $('timer-alert-title').textContent = ring.map((t) => t.label).join(' · ');
    $('timer-alert-hint').textContent = audioReady() ? 'Tap anywhere to stop' : 'Tap anywhere to stop · tap the screen once after loading so timers can chime';
    $('timer-alert').hidden = false;
    clearInterval(chimeTimer);
    chime();
    chimeTimer = setInterval(() => { chime(); lastActivity = Date.now(); }, 2200);
  }
  $('timer-alert').addEventListener('click', (e) => {
    e.stopPropagation();
    for (const t of Hub.ringingTimers(timers, Date.now(), clockOffset, dismissedTimers)) { dismissedTimers.add(t.id); sendDismiss(t.id); }
    timers = timers.filter((t) => !dismissedTimers.has(t.id));
    hubTick();
    rebuildSlides();
  });

  // ---- carousel (Show-style, 10 s per card, swipeable) ----
  let slides = [], slideIdx = 0, slideTimer = null, pauseUntil = 0, slideSig = '';
  function tileSlide(t, kicker) {
    const d = el('div', 'slide');
    const color = (t.sender && t.sender.color) || '';
    if (color) d.style.setProperty('--slide-color', color);
    const k = el('div', 'slide-kicker');
    const name = (t.sender && t.sender.name) || 'Bot';
    const mono = el('span', 'bot-mono', (t.sender && t.sender.monogram) || name.slice(0, 2));
    if (color) mono.style.setProperty('--tile-color', color);
    k.append(mono, el('span', '', kicker ? `${kicker} · ${name}` : name), el('span', 'bot-time', tileTime(t.updated_at)));
    d.append(k, el('h3', 'slide-title', t.title || ''));
    if (Array.isArray(t.items) && t.items.length) {
      const ul = el('ul', 'slide-items');
      for (const it of t.items) { const tx = typeof it === 'string' ? it : (it && it.label) || ''; if (tx) ul.append(el('li', '', tx)); }
      d.append(ul);
    } else if (t.body) d.append(el('div', 'slide-body', t.body));
    return d;
  }
  function dayName(iso, i) {
    if (i === 0) return 'Today';
    const t = Date.parse(iso + 'T12:00:00Z');
    return Number.isFinite(t) ? new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short' }).format(new Date(t)) : '';
  }
  function slideNode(s) {
    if (s.kind === 'tile') return tileSlide(s.tile, '');
    if (s.kind === 'upnext') return tileSlide(s.tile, 'Up next');
    if (s.kind === 'weather') {
      const w = s.weather;
      const d = el('div', 'slide');
      d.style.setProperty('--slide-color', '#3fa7d6');
      d.append(el('div', 'slide-kicker', `Weather · ${w.place || 'Local'}`), el('h3', 'slide-title', `${w.icon || ''} ${Math.round(w.temp_f)}° ${w.summary || ''}`));
      if (Array.isArray(w.days) && w.days.length) {
        const g = el('div', 'wx-days');
        w.days.forEach((x, i) => {
          const c = el('div', 'wx-day');
          c.append(el('span', 'd', dayName(x.date, i)), el('span', 'i', x.icon || ''), el('span', 'r', `${Math.round(x.high_f)}° / ${Math.round(x.low_f)}°`));
          if (Number.isFinite(x.precip_pct)) c.append(el('span', 'p', `💧 ${Math.round(x.precip_pct)}%`));
          g.append(c);
        });
        d.append(g);
      } else d.append(el('div', 'slide-body', `High ${Math.round(w.high_f)}°  Low ${Math.round(w.low_f)}°`));
      return d;
    }
    if (s.kind === 'timers') {
      const d = el('div', 'slide');
      d.append(el('div', 'slide-kicker', 'Timers'), el('h3', 'slide-title', s.timers.length === 1 ? s.timers[0].label : `${s.timers.length} running`));
      const box = el('div', 'slide-timers');
      const now = Date.now();
      box.append(...s.timers.filter((t) => !dismissedTimers.has(t.id)).map((t) => chip(t, now, false)));
      d.append(box);
      return d;
    }
    const d = el('div', 'slide');
    d.append(el('div', 'slide-kicker', 'Kitchen'), el('h3', 'slide-title', 'Say “hey grok” to the Echo'), el('div', 'slide-body', 'Bot updates, the forecast and timers will rotate here.'));
    return d;
  }
  function rebuildSlides() {
    if (!Hub) return;
    const next = Hub.buildSlides({ weather, tiles: boardTiles, timers: timers.filter((t) => !dismissedTimers.has(t.id)), now: Date.now(), staleMs: boardStaleMs });
    const sig = JSON.stringify(next.map((s) => [s.key, s.tile && s.tile.updated_at, s.timers && s.timers.map((t) => t.id), s.weather && s.weather.as_of]));
    if (sig === slideSig) return;
    slideSig = sig;
    slideIdx = Hub.nextIndex(slides, slideIdx, next);
    slides = next;
    $('slides').replaceChildren(...slides.map(slideNode));
    lastTimerPaint = '';
    showSlide(slideIdx, false);
  }
  function showSlide(i, user) {
    if (!slides.length) return;
    slideIdx = (i + slides.length) % slides.length;
    $('slides').style.transform = `translateX(${-100 * slideIdx}%)`;
    $('slide-dots').replaceChildren(...slides.map((_, j) => el('span', j === slideIdx ? 'on' : '')));
    if (user) pauseUntil = Date.now() + 20_000;
  }
  slideTimer = setInterval(() => {
    if (ambientOn || Date.now() < pauseUntil || slides.length < 2) return;
    showSlide(slideIdx + 1, false);
  }, Hub ? Hub.SLIDE_MS : 10_000);
  (() => {
    let x0 = null, y0 = 0;
    const car = $('carousel');
    car.addEventListener('pointerdown', (e) => { x0 = e.clientX; y0 = e.clientY; });
    car.addEventListener('pointerup', (e) => {
      if (x0 === null) return;
      const dx = e.clientX - x0, dy = e.clientY - y0;
      x0 = null;
      if (Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy)) showSlide(slideIdx + (dx < 0 ? 1 : -1), true);
      else if (Math.abs(dx) < 10 && Math.abs(dy) < 10) showSlide(slideIdx + 1, true);
    });
    car.addEventListener('pointercancel', () => { x0 = null; });
  })();

  // ---- answer cards: beside the face during a call, then full screen ~45 s after it ends ----
  const ANSWER_HOLD_MS = 45_000;
  let answer = null; // {event_id, kind, title, sender, items?, url?, body?, duration_ms?}
  function setAnswer(m) {
    answer = { ...m, at: Date.now() };
    const sender = (m.sender && m.sender.name) || '';
    $('convo-card-sender').textContent = sender;
    $('convo-card-title').textContent = m.title || '';
    const body = $('convo-card-body');
    body.replaceChildren();
    if ((m.kind === 'list' || m.kind === 'schedule') && Array.isArray(m.items)) {
      const ul = el('ul', '');
      for (const it of m.items) {
        const li = el('li', '');
        if (typeof it === 'string') li.textContent = it;
        else if (it && typeof it === 'object') li.append(el('span', 'time', it.time || ''), el('span', '', it.label || ''));
        ul.append(li);
      }
      body.append(ul);
    } else if (m.kind === 'image' && typeof m.url === 'string' && /^https:/.test(m.url)) {
      const img = el('img', ''); img.alt = m.title || ''; img.src = m.url;
      img.onerror = () => body.replaceChildren(el('p', '', 'Picture couldn’t be loaded.'));
      body.append(img);
    } else if (m.body) body.append(el('p', '', m.body));
    $('convo-card').hidden = false;
    $('convo').classList.add('with-card');
  }
  function clearAnswer() {
    answer = null;
    $('convo-card').hidden = true;
    $('convo').classList.remove('with-card');
  }
  $('convo-card').addEventListener('click', (e) => { e.stopPropagation(); clearAnswer(); });
  function onCallStart() {
    wake();
    clearAnswer();
    hideToast();
    // A panel already up when the call starts moves beside the face.
    if (!$('show').hidden && lastShowMsg && lastShowMsg.event_id === showId) { const m = lastShowMsg; hideShow(); setAnswer(m); }
  }
  function onCallEnd() {
    if (talkState !== 'idle') setTalkState('idle');
    if (ipad && ipad.sending) { const s = ipad; setTimeout(() => { if (ipad === s) endIpadCall('call_over'); }, 4000); } // backstop if the bridge's "ended" is lost
    if (!answer) return;
    const a = answer;
    clearAnswer();
    const hold = Math.max(ANSWER_HOLD_MS, Number(a.remaining_ms || a.duration_ms || 0) - (Date.now() - a.at));
    renderShow({ ...a, remaining_ms: hold, duration_ms: hold });
    lastActivity = Date.now();
  }

  // ---- notify toast (kitchen cards; show panels have their own view) ----
  let toastTimer = null;
  function hideToast() { clearTimeout(toastTimer); $('toast').hidden = true; }
  function showNotifyCard(m) {
    if (!m || m.show_fallback || !m.title) return;
    if (convo && convo.visible) { setAnswer({ event_id: m.event_id, kind: 'text', title: m.title, body: m.body || '', sender: m.sender || null, duration_ms: m.duration_ms || 0 }); return; }
    wake();
    $('toast-sender').textContent = (m.sender && m.sender.name) || '';
    $('toast-title').textContent = m.title;
    $('toast-body').textContent = m.body || '';
    const c = m.sender && m.sender.color;
    if (c) $('toast').style.setProperty('--toast-color', c); else $('toast').style.removeProperty('--toast-color');
    $('toast').hidden = false;
    clearTimeout(toastTimer);
    toastTimer = m.urgent ? null : setTimeout(hideToast, Math.max(3000, Math.min(15_000, Number(m.duration_ms) || 6000)));
  }
  $('toast').addEventListener('click', (e) => {
    e.stopPropagation();
    hideToast();
  });

  // ---- talk button: asks the worker to have the Mac bridge ring the Echo Dot (same path as "hey grok") ----
  function setTalkState(st) {
    talkState = st;
    clearTimeout(talkTimer);
    if (st === 'calling') talkTimer = setTimeout(() => {
      if (talkState !== 'calling') return;
      if (ipad) { endIpadCall('timeout'); setTalkState('idle'); setStatus('Grok Bot on the Mac didn’t pick up. Try again.', 'err'); return; }
      setTalkState('idle'); setStatus('The Echo didn’t pick up. Try again or say “hey grok”.', 'err');
    }, ipad ? 20_000 : 12_000);
    if (st === 'ending') talkTimer = setTimeout(() => { if (talkState === 'ending') setTalkState('idle'); }, 8_000);
    renderTalk();
  }
  function renderTalk() {
    const btn = $('hey-btn');
    const inCall = !!(convo && convo.visible && convo.mode === 'call') || talkState === 'in-call';
    btn.classList.toggle('in-call', inCall);
    btn.classList.toggle('calling', talkState === 'calling');
    btn.classList.toggle('offline', bridgeOnline === false);
    $('hey-label').textContent = inCall ? 'End' : talkState === 'calling' ? 'Calling…' : talkState === 'ending' ? 'Ending…' : 'Hey Grok';
    btn.title = bridgeOnline === false ? 'The Echo bridge on the Mac is offline' : inCall ? 'End the call' : useIpadAudio() ? 'Talk to Grok on this iPad' : 'Talk to Grok through the Echo';
    btn.classList.toggle('ipad-audio', !!ipad);
    const src = $('talk-src');
    if (src) {
      src.hidden = !ipadCapable() || inCall || talkState !== 'idle';
      const v = talkAudioPref();
      for (const b of src.querySelectorAll('button')) { const on = b.dataset.v === v; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); }
    }
  }
  // ---- v1.16.0: the call can use this iPad's mic + speaker (same Grok Bot call on the Mac as the Echo Dot's) ----
  // Function declarations (hoisted): renderTalk runs from renderConvo before this block, and before kitchenCfg exists.
  function talkAudioPref() { try { return kitchenCfg && kitchenCfg.talk_audio === 'dot' ? 'dot' : 'ipad'; } catch { return 'ipad'; } }
  function ipadCapable() { return !!(window.IpadCall && window.IpadCall.supported()); }
  function useIpadAudio() { return talkAudioPref() === 'ipad' && ipadCapable(); }
  function wsSend(obj) { if (ws && ws.readyState === 1) { try { ws.send(JSON.stringify(obj)); return true; } catch {} } return false; }
  async function startIpadCall() {
    if (!ws || ws.readyState !== 1) { setTalkState('idle'); setStatus('Offline: couldn’t reach the desk.', 'err'); return; }
    const s = window.IpadCall.create({
      onFrame: (ab) => { if (ws && ws.readyState === 1 && ws.bufferedAmount < 64_000) { try { ws.send(ab); } catch {} } },
      onEnded: (why) => { if (ipad === s) { endIpadCall(why); setTalkState('idle'); setStatus('The iPad mic stopped, so the call ended.', 'err'); } },
    });
    ipad = s; ipadCallId = null;
    s.prepare(); // still inside the tap: iOS only starts audio from a gesture
    renderTalk();
    try {
      await s.start(); // the mic permission prompt appears here the first time
    } catch (e) {
      if (ipad !== s) return;
      ipad = null; s.stop();
      const denied = e && (e.name === 'NotAllowedError' || e.name === 'SecurityError');
      setStatus(denied ? 'The iPad mic is blocked (Safari: aA › Website Settings › Microphone › Allow). Using the Echo Dot.' : 'Couldn’t open the iPad mic. Using the Echo Dot.', 'err');
      sendTalk('start');
      return;
    }
    if (ipad !== s) { s.stop(); return; } // End was tapped while the prompt was up
    setTalkState('calling'); // restart the pick-up timer now the mic is open
    if (!wsSend({ type: 'call', action: 'start' })) { endIpadCall('offline', false); setTalkState('idle'); setStatus('Offline: couldn’t reach the desk.', 'err'); }
  }
  function endIpadCall(reason, tell = true) {
    const s = ipad;
    ipad = null; ipadCallId = null;
    if (s) s.stop();
    if (tell) wsSend({ type: 'call', action: 'end' });
    renderTalk();
  }
  function onCallMessage(m) {
    if (m.status === 'ringing') { if (ipad) ipadCallId = m.call_id || null; return; }
    if (m.call_id && ipadCallId && m.call_id !== ipadCallId) return; // an older call
    if (m.status === 'live') {
      if (ipad) { ipad.sending = true; setTalkState('in-call'); }
      return;
    }
    const had = !!ipad;
    if (had) endIpadCall(m.reason || m.status, false);
    if (m.status === 'busy') { setTalkState('idle'); setStatus(m.reason === 'another_screen' ? 'Another screen is already on the call.' : 'Grok Bot is already on a call (the Echo Dot has it).', 'err'); }
    else if (m.status === 'error') {
      if (m.reason === 'bridge_needs_update') { setStatus('The Mac bridge needs the 1.16 update. Using the Echo Dot.', 'err'); sendTalk('start'); return; }
      setTalkState('idle');
      setStatus(m.reason === 'bridge_offline' ? 'The Echo bridge on the Mac is offline.' : m.reason === 'rate_limited' ? 'One moment…' : 'Couldn’t start the call on the Mac.', 'err');
    } else if (m.status === 'ended' && had && talkState === 'calling') setTalkState('idle');
  }
  for (const b of document.querySelectorAll('#talk-src button')) {
    b.addEventListener('click', (e) => {
      e.preventDefault(); e.stopPropagation(); wake();
      const v = b.dataset.v === 'dot' ? 'dot' : 'ipad';
      kitchenCfg = Object.assign({}, kitchenCfg, { talk_audio: v });
      wsSend({ type: 'kitchen_pref', talk_audio: v });
      renderTalk();
    });
  }
  document.addEventListener('visibilitychange', () => { if (document.hidden && ipad) { endIpadCall('screen_hidden'); setTalkState('idle'); } });
  window.addEventListener('pagehide', () => { if (ipad) endIpadCall('page_closed'); });
  function talkUrl() { return settings && settings.host !== location.host ? `https://${settings.host}/family/talk` : '/family/talk'; }
  async function sendTalk(action) {
    settings = settings || load();
    if (!settings) { openSetup(); return; }
    try {
      const r = await fetch(talkUrl(), { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${settings.token}` }, body: JSON.stringify({ action }) });
      let b = {}; try { b = await r.json(); } catch {}
      if (r.status === 503 && b.reason === 'bridge_offline') { bridgeOnline = false; setTalkState('idle'); setStatus('The Echo bridge on the Mac is offline.', 'err'); }
      else if (r.status === 401) { setTalkState('idle'); setStatus('The desk rejected this token.', 'err'); }
      else if (r.status === 429) { setStatus('One moment…', 'wait'); }
      else if (!r.ok) { setTalkState('idle'); setStatus('Couldn’t reach the Echo.', 'err'); }
      else { bridgeOnline = true; renderTalk(); }
    } catch { setTalkState('idle'); setStatus('Offline: couldn’t reach the desk.', 'err'); }
  }
  $('hey-btn').addEventListener('click', (e) => {
    e.preventDefault(); e.stopPropagation();
    unlockAudio(); unlockSpeech(); wake();
    const inCall = !!(convo && convo.visible && convo.mode === 'call') || talkState === 'in-call' || talkState === 'calling';
    if (inCall) { beepLow(); setTalkState('ending'); if (ipad) endIpadCall('ended_on_ipad'); else sendTalk('end'); }
    else { beepHigh(); setStatus('', ''); setTalkState('calling'); if (useIpadAudio()) startIpadCall(); else sendTalk('start'); }
  });
  renderTalk();
  setInterval(hubTick, 1000);

  // ---- setup (same storage key + token handoff as the previous family face) ----
  function openSetup(msg) {
    const s = load() || {};
    $('setup-host').value = s.host || location.host;
    $('setup-token').value = '';
    $('setup-token').placeholder = s.token ? '(saved; leave empty to keep)' : '';
    $('setup-device').value = s.device_id || DEFAULT_DEVICE;
    $('setup-error').textContent = msg || '';
    $('setup').hidden = false;
    $('setup-host').focus();
  }
  $('setup-btn').addEventListener('click', (e) => { e.stopPropagation(); openSetup(); });
  $('setup-forget').addEventListener('click', () => { localStorage.removeItem(STORE); settings = null; if (ws) try { ws.close(); } catch {} openSetup('Forgotten.'); });
  $('setup-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const old = load() || {};
    const host = $('setup-host').value.trim().replace(/^wss?:\/\//, '').replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    const token = $('setup-token').value.trim() || old.token;
    const device_id = $('setup-device').value.trim() || DEFAULT_DEVICE;
    if (!/^[A-Za-z0-9.-]+(:\d+)?$/.test(host)) { $('setup-error').textContent = 'Enter a host name like desk.example.com'; return; }
    if (!token) { $('setup-error').textContent = 'Enter the display token'; return; }
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(device_id)) { $('setup-error').textContent = 'Device id: letters, digits, - and _'; return; }
    settings = { host, token, device_id };
    localStorage.setItem(STORE, JSON.stringify(settings));
    $('setup').hidden = true;
    fatal = false; attempt = 0;
    if (ws) { try { ws.close(); } catch {} } else connect();
  });

  // ---- ask ----
  function askUrl() { return settings && settings.host !== location.host ? `https://${settings.host}/ask` : '/ask'; }
  async function sendAsk(text) {
    text = String(text || '').trim().slice(0, 500);
    if (!text || sending) return;
    settings = settings || load();
    if (!settings) { openSetup(); return; }
    unlockSpeech();
    stopSpeech();
    sending = true; $('ask-send').disabled = true;
    $('ask-input').value = '';
    setStatus('Asking Family…', 'wait');
    let msg = '';
    try {
      const r = await fetch(askUrl(), {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${settings.token}` },
        body: JSON.stringify({ text, device: settings.device_id, voice: false }),
      });
      let body = {};
      try { body = await r.json(); } catch { body = {}; }
      if (r.status === 429) msg = 'Slow down a moment, then try again.';
      else if (r.status === 401) msg = 'The desk rejected this token.';
      else if (r.status === 503) msg = 'Family isn’t connected yet.';
      else if (!r.ok) msg = r.status === 502 ? 'Could not reach Family.' : 'Could not reach Family.';
      else if (body.request_id) {
        pendingId = body.request_id;
        upsert({ role: 'you', text, at: new Date().toISOString(), device: settings.device_id, request_id: body.request_id });
      }
    } catch { msg = 'Offline: message not sent.'; }
    if (msg) {
      setStatus(msg, 'err');
      if (!$('ask-input').value) $('ask-input').value = text;
    }
    setTimeout(() => { sending = false; $('ask-send').disabled = false; }, 3000);
  }
  $('askbar').addEventListener('submit', (e) => { e.preventDefault(); sendAsk($('ask-input').value); });

  // ---- websocket ----
  function onMessage(ev) {
    lastMsgAt = Date.now();
    if (typeof ev.data !== 'string') { if (ipad && ev.data instanceof ArrayBuffer) ipad.play(ev.data); return; } // v1.16.0 Grok's voice
    let m;
    try { m = JSON.parse(ev.data); } catch { return; }
    if (m.type === 'pong') return;
    if (m.type === 'snapshot') {
      lastSeq = m.seq;
      if (Array.isArray(m.chat)) {
        chat = m.chat.filter(isChat).slice(-CHAT_MAX);
        saveChat();
        renderChat();
      }
      setConn('up', 'connected');
      attempt = 0;
      if (m.show) renderShow(m.show);
      else hideShow();
      if (m.board) applyBoard(m.board);
      else { boardTiles = []; renderBoard(); }
      applyConvoEvent({ type: 'snapshot', convo: m.convo || null });
      if (Number.isFinite(m.server_now)) clockOffset = m.server_now - Date.now();
      if (m.kitchen) kitchenCfg = Hub ? Hub.settingsOf(m.kitchen) : m.kitchen;
      if (typeof m.bridge_connected === 'boolean') { bridgeOnline = m.bridge_connected; renderTalk(); }
      applyTimers(Array.isArray(m.timers) ? m.timers : []);
      if (m.family_connected === false) setStatus('Family isn’t connected yet.', 'err');
      else if ($('status').textContent === 'Family isn’t connected yet.') setStatus('', '');
    } else if (m.type === 'convo') {
      applyConvoEvent(m);
    } else if (m.type === 'state') {
      if (typeof m.seq === 'number' && m.seq <= lastSeq) return;
      lastSeq = m.seq;
      if (m.detail && /Asking Family/.test(m.detail)) setStatus('Asking Family…', 'wait');
      else if (m.state === 'error' && m.detail) setStatus(m.detail, 'err');
    } else if (m.type === 'notify') {
      if (typeof m.seq === 'number' && m.seq > lastSeq) lastSeq = m.seq;
      if (isCard(m)) {
        const text = m.body ? `${m.title}${/[.!?:]$/.test(m.title) ? '' : '.'} ${m.body}` : String(m.title || '');
        const who = (m.sender && m.sender.name) || 'Family';
        // Only spoken replies belong in Recent asks. Other bots' cards and show fallbacks stay off the Family chat.
        if (m.speak && text) {
          upsert({ role: 'bot', text, at: m.received_at || new Date().toISOString(), event_id: m.event_id, sender: who });
          speakReply(text, m.event_id);
          setStatus('', '');
        }
        showNotifyCard(m);
      }
    } else if (m.type === 'timers') {
      if (typeof m.seq === 'number' && m.seq > lastSeq) lastSeq = m.seq;
      if (Number.isFinite(m.server_now)) clockOffset = m.server_now - Date.now();
      applyTimers(m.timers);
    } else if (m.type === 'timer_fired') {
      if (typeof m.seq === 'number' && m.seq > lastSeq) lastSeq = m.seq;
      if (m.timer && typeof m.timer.id === 'string') { const t = { ...m.timer, ringing: true }; applyTimers([...timers.filter((x) => x.id !== t.id), t]); }
    } else if (m.type === 'kitchen') {
      if (typeof m.seq === 'number' && m.seq > lastSeq) lastSeq = m.seq;
      if (m.kitchen) { kitchenCfg = Hub ? Hub.settingsOf(m.kitchen) : m.kitchen; hubTick(); renderTalk(); }
    } else if (m.type === 'call') {
      onCallMessage(m);
    } else if (m.type === 'bridge') {
      if (typeof m.seq === 'number' && m.seq > lastSeq) lastSeq = m.seq;
      bridgeOnline = m.connected === true;
      renderTalk();
    } else if (m.type === 'board') {
      if (typeof m.seq === 'number' && m.seq > lastSeq) lastSeq = m.seq;
      applyBoard(m);
    } else if (m.type === 'show') {
      if (typeof m.seq === 'number' && m.seq > lastSeq) lastSeq = m.seq;
      renderShow(m);
    } else if (m.type === 'dismissed') {
      if (typeof m.seq === 'number' && m.seq > lastSeq) lastSeq = m.seq;
      if (m.event_id && m.event_id === showId) hideShow();
      if (m.event_id && answer && answer.event_id === m.event_id && m.reason !== 'expired') clearAnswer();
    } else if (m.type === 'chat') {
      if (typeof m.seq === 'number' && m.seq > lastSeq) lastSeq = m.seq;
      if (isChat(m)) upsert({ role: m.role, text: m.text, at: m.at, device: m.device, request_id: m.request_id, event_id: m.event_id });
      if (m.role === 'you') setStatus('Asking Family…', 'wait');
    } else if (m.type === 'error') {
      if (m.reason === 'unauthorized' || m.reason === 'bad_hello') { fatal = true; setConn('down', 'rejected'); openSetup('The desk rejected this token.'); }
    }
    if (typeof m.seq === 'number' && ws && ws.readyState === 1) ws.send(JSON.stringify({ type: 'ack', seq: lastSeq }));
  }
  function connect() {
    clearTimeout(reconnectTimer);
    settings = settings || load();
    if (!settings) { setConn('down', 'not set up'); openSetup(); return; }
    setConn('wait', attempt ? 'reconnecting' : 'connecting');
    const scheme = location.protocol === 'http:' && settings.host === location.host ? 'ws' : 'wss';
    const sock = new WebSocket(`${scheme}://${settings.host}/display`);
    sock.binaryType = 'arraybuffer';
    ws = sock;
    sock.onopen = () => {
      lastMsgAt = Date.now();
      sock.send(JSON.stringify({ type: 'hello', device_id: settings.device_id, role: 'face', token: settings.token, fw: FW, last_seq: lastSeq }));
    };
    sock.onmessage = onMessage;
    sock.onclose = (ev) => {
      if (ws !== sock) return;
      ws = null;
      if (ipad) { endIpadCall('connection_lost', false); setTalkState('idle'); setStatus('Lost the connection, so the call ended.', 'err'); }
      if (ev.code === 4401) { fatal = true; setConn('down', 'rejected'); openSetup('The desk rejected this token.'); return; }
      if (ev.code === 4409) { replaced = true; setConn('down', 'open elsewhere · tap to use here'); return; }
      setConn('down', 'offline');
      if (!fatal) schedule();
    };
    sock.onerror = () => { try { sock.close(); } catch {} };
  }
  function schedule() {
    attempt++;
    const base = Math.min(30_000, 1000 * 2 ** Math.min(attempt - 1, 5));
    reconnectTimer = setTimeout(connect, base / 2 + Math.random() * base / 2);
  }
  setInterval(() => {
    if (ws && ws.readyState === 1) {
      ws.send(PING);
      if (Date.now() - lastMsgAt > DEAD_MS) { try { ws.close(); } catch {} }
    }
  }, PING_MS);
  document.addEventListener('visibilitychange', () => { if (!document.hidden && !ws && settings && !fatal && !replaced) { attempt = 0; connect(); } });
  $('app').addEventListener('click', () => { if (replaced) { replaced = false; attempt = 0; connect(); } });

  try {
    const qs = new URLSearchParams(location.search);
    const qToken = (qs.get('token') || '').trim();
    if (qToken) {
      const prev = load() || {};
      settings = { host: prev.host || location.host, token: qToken, device_id: prev.device_id || DEFAULT_DEVICE };
      localStorage.setItem(STORE, JSON.stringify(settings));
      const u = new URL(location.href);
      u.searchParams.delete('token');
      history.replaceState({}, '', u.pathname + u.search + u.hash);
    }
  } catch { /* ignore */ }
  connect();
})();
