// Browser face client for the cloud desk: display-protocol transport + DOM. All motion lives in engine.js.
// Display protocol: it sends hello, ack and ping only. Optional wake word lives in wake.js.
(() => {
  const E = window.GrokFaceEngine;
  const $ = (id) => document.getElementById(id);
  const canvas = $('face');
  const ctx = canvas.getContext('2d');
  const animator = new E.Animator();
  const FAMILY_MODE = document.documentElement.getAttribute('data-family') === 'true';
  const STORE = FAMILY_MODE ? 'gdb.family.face.v1' : 'gdb.face.v1';
  const FW = FAMILY_MODE ? 'family-face-1.16.1' : 'face-cloud-1.16.1';
  const DEFAULT_DEVICE = FAMILY_MODE ? 'family-face' : 'browser-face';
  const LOCAL_TTS_KEY = 'gdb.face.localtts'; // optional loopback voice server (e.g. a Mac reached through an SSH tunnel)
  const LOCAL_TTS_RE = /^http:\/\/(127\.0\.0\.1|localhost):\d{2,5}\/[A-Za-z0-9_\/.-]*$/;
  function localTtsUrl() { const u = (localStorage.getItem(LOCAL_TTS_KEY) || '').trim(); return LOCAL_TTS_RE.test(u) ? u : null; }
  const PING = '{"type":"ping"}'; // exact frame: answered by the Durable Object without waking it
  const PING_MS = 30_000;
  const DEAD_MS = 75_000; // no message (incl. pong) for this long -> reconnect
  let replaced = false;
  let ws = null, lastSeq = 0, attempt = 0, lastMsgAt = 0, reconnectTimer = null, notifyTimer = null, settings = null, fatal = false;

  function resize() {
    const r = canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.max(1, Math.round(r.width * dpr));
    canvas.height = Math.max(1, Math.round(r.height * dpr));
    ctx.setTransform(canvas.width / E.W, 0, 0, canvas.height / E.H, 0, 0);
  }
  window.addEventListener('resize', resize);
  resize();
  let prev = performance.now();
  function frame(now) { const pose = animator.update(now - prev); prev = now; E.render(ctx, pose); requestAnimationFrame(frame); }
  requestAnimationFrame(frame);

  function setConn(kind, label) {
    $('conn').className = 'conn-' + kind;
    $('conn-label').textContent = label;
    $('stage').classList.toggle('disconnected', kind !== 'up');
  }
  // Sender style comes from the desk; validate before use (color must be #RRGGBB).
  function senderOf(m) {
    const s = m && m.sender && typeof m.sender === 'object' ? m.sender : {};
    const name = typeof s.name === 'string' && s.name ? s.name.slice(0, 24) : 'Grok Bot';
    const color = typeof s.color === 'string' && /^#[0-9A-Fa-f]{6}$/.test(s.color) ? s.color : '#7EF9FF';
    const monogram = typeof s.monogram === 'string' && s.monogram ? s.monogram.slice(0, 2) : name.slice(0, 1).toUpperCase();
    return { name, color, monogram };
  }
  // ---- live face states (Home Assistant -> POST /api/face-state -> face_state frames) ----
  // A live state is shown instead of the desk state. A newer non-idle desk state, or Grok Bot speaking,
  // takes over (states arriving during speech are shown when it ends). No newer state within 60 s
  // -> back to idle; confused is a one-shot tilt that returns to idle by itself.
  let live = null, liveTimer = null;
  function clearLive() { clearTimeout(liveTimer); live = null; }
  function setLive(state, holdMs) {
    clearLive();
    if (state && state !== 'idle') {
      live = { state };
      const ms = Math.min(holdMs > 0 ? holdMs : Infinity, E.liveHoldMs(state));
      liveTimer = setTimeout(() => { live = null; if (!speakingNow) applyState(serverState); }, ms);
    }
    if (!speakingNow) applyState(serverState);
  }
  function applyState(m) {
    if (m !== serverState) {
      const prev = serverState.state;
      serverState = m;
      if (m.state !== 'idle') clearLive(); // the newer desk state wins
      if (m.state !== 'thinking') A.thinking(false); else if (prev !== 'thinking') A.thinking(true);
      if (m.state === 'error' && prev !== 'error') A.play('error');
      if (speakingNow) return; // keep the speaking face until the reply finishes
    }
    const lv = live ? live.state : null;
    const state = lv || (E.STATES.includes(m.state) ? m.state : 'error');
    const expression = lv ? 'neutral' : E.EXPRESSIONS.includes(m.expression) ? m.expression : 'neutral';
    const origin = lv ? 'unknown' : ['robot', 'phone', 'desktop', 'unknown'].includes(m.origin) ? m.origin : 'unknown';
    animator.setTarget(state, expression);
    $('state-label').textContent = state.replace('_', ' ');
    $('expr-label').textContent = expression;
    // Badge only for a known origin; "unknown" (idle, watchdog, fresh connect) shows nothing.
    $('origin').textContent = origin === 'unknown' ? '' : origin;
    $('origin').className = 'origin-' + origin;
    $('origin').hidden = origin === 'unknown';
    $('caption').textContent = lv ? '' : m.detail || '';
    const snd = senderOf(m);
    $('sender-name').textContent = snd.name;
    $('sender-caption').style.color = snd.color;
    $('sender-caption').classList.toggle('hidden', !!lv || (state === 'idle' && !m.detail));
  }
  // ---- cards ----
  // normal: timed card (closes on its own, or locally on tap). pinned: urgent cards, oldest first,
  // shown whenever no normal card is up; a tap sends dismiss and every display clears it.
  let normal = null; // { card, until, total }
  let pinned = [];
  let history = []; // newest first, max 20
  let chat = []; // oldest first: {role: 'you'|'bot', text, at, request_id?}, max 20 (~10 exchanges)
  const isChat = (c) => c && (c.role === 'you' || c.role === 'bot') && typeof c.text === 'string';
  const isCard = (c) => c && typeof c === 'object' && typeof c.event_id === 'string';
  function chipInto(el, c) {
    const snd = senderOf(c);
    el.hidden = !(c.sender && typeof c.sender === 'object'); // no sender -> no chip
    el.style.color = snd.color;
    return snd;
  }
  function fillCard(c, more) {
    const snd = chipInto($('notify-sender'), c);
    const mono = document.createElement('span'); mono.textContent = snd.monogram;
    $('notify-mono').replaceChildren(mono);
    $('notify-sender-name').textContent = snd.name;
    $('notify-more').textContent = more;
    $('notify-title').textContent = c.title || '';
    $('notify-body').textContent = c.body || '';
  }
  function hideOverlay() {
    const el = $('notify');
    el.classList.remove('show');
    setTimeout(() => { if (!el.classList.contains('show')) el.hidden = true; }, 260);
  }
  function renderCard() {
    const el = $('notify'), card = $('notify-card'), bar = $('notify-progress');
    clearTimeout(notifyTimer);
    const now = Date.now();
    if (normal && now < normal.until) {
      const c = normal.card, ms = normal.until - now, q = Number(c.queued) || 0;
      fillCard(c, q > 0 ? `+${q} more` : '');
      card.classList.remove('urgent');
      $('notify-hint').hidden = true; $('notify-bar').hidden = false;
      bar.style.transition = 'none'; bar.style.transform = `scaleX(${Math.min(1, ms / normal.total)})`;
      requestAnimationFrame(() => requestAnimationFrame(() => { bar.style.transition = `transform ${ms}ms linear`; bar.style.transform = 'scaleX(0)'; }));
      notifyTimer = setTimeout(() => { normal = null; renderCard(); }, ms);
    } else if (pinned.length) {
      normal = null;
      fillCard(pinned[0], pinned.length > 1 ? `+${pinned.length - 1}` : '');
      card.classList.add('urgent');
      $('notify-hint').hidden = false; $('notify-bar').hidden = true;
    } else { normal = null; hideOverlay(); return; }
    el.hidden = false;
    requestAnimationFrame(() => el.classList.add('show'));
  }
  function remember(c) {
    history = [c, ...history.filter((h) => h.event_id !== c.event_id)].slice(0, 20);
    if (!$('history').hidden) renderHistory();
  }
  function markDismissed(id) {
    pinned = pinned.filter((p) => p.event_id !== id);
    history = history.map((h) => (h.event_id === id ? { ...h, dismissed: true } : h));
    if (!$('history').hidden) renderHistory();
  }
  function cardFromMessage(m) {
    return { event_id: m.event_id, sender: m.sender || null, title: String(m.title || ''), body: String(m.body || ''), urgent: !!m.urgent, received_at: m.received_at || new Date().toISOString(), dismissed: false, speak: !!m.speak, mood: typeof m.mood === 'string' ? m.mood : null };
  }
  // Tap on the card: urgent -> dismiss everywhere; normal -> close here only.
  $('notify-card').addEventListener('click', (e) => {
    e.stopPropagation();
    if (normal && Date.now() < normal.until) { normal = null; renderCard(); return; }
    const top = pinned[0];
    if (top && ws && ws.readyState === 1) {
      ws.send(JSON.stringify({ type: 'dismiss', event_id: top.event_id }));
      markDismissed(top.event_id); // optimistic; the desk broadcasts "dismissed" to every display
      renderCard();
    }
  });

  // ---- history panel (tap outside a card) ----
  let historyTimer = null;
  const HISTORY_IDLE_MS = 30_000;
  function relTime(iso) {
    const t = Date.parse(iso); if (!t) return '';
    const s = Math.max(0, (Date.now() - t) / 1000);
    if (s < 45) return 'now';
    if (s < 3600) return `${Math.round(s / 60)}m ago`;
    if (s < 12 * 3600) return `${Math.round(s / 3600)}h ago`;
    const d = new Date(t);
    return d.toDateString() === new Date().toDateString() ? d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : d.toLocaleDateString([], { month: 'short', day: 'numeric' });
  }
  function el(tag, cls, text) { const x = document.createElement(tag); if (cls) x.className = cls; if (text !== undefined) x.textContent = text; return x; }
  function renderChat() {
    const rows = chat.slice(-20).map((c) => {
      const li = el('li', 'c-row ' + (c.role === 'you' ? 'c-you' : 'c-bot'));
      if (c.role === 'bot') li.append(el('b', '', 'Grok Bot: '));
      li.append(document.createTextNode(c.text));
      return li;
    });
    $('chat-list').replaceChildren(...rows);
    $('chat-wrap').hidden = rows.length === 0;
    $('chat-list').scrollTop = $('chat-list').scrollHeight;
  }
  function renderHistory() {
    renderChat();
    const list = $('history-list');
    const rows = history.slice(0, 10).map((c) => {
      const row = el('li', 'h-row' + (c.urgent ? ' h-urgent' : '') + (c.dismissed ? ' h-dismissed' : ''));
      const snd = senderOf(c);
      const chip = el('span', 'h-chip', c.sender ? snd.monogram : '·');
      if (c.sender) chip.style.background = snd.color; else chip.classList.add('h-chip-none');
      chip.title = c.sender ? snd.name : 'no sender';
      const text = el('div', 'h-text');
      const head = el('div', 'h-title');
      if (c.sender) { const n = el('span', 'h-name', snd.name); n.style.color = snd.color; head.append(n); }
      head.append(el('span', '', c.title));
      text.append(head);
      if (c.body) text.append(el('div', 'h-body', c.body));
      const meta = el('span', 'h-time', relTime(c.received_at));
      row.append(chip, text, meta);
      return row;
    });
    list.replaceChildren(...rows);
    $('history-empty').hidden = rows.length > 0;
  }
  function bumpHistoryTimer() { clearTimeout(historyTimer); historyTimer = setTimeout(closeHistory, HISTORY_IDLE_MS); }
  function openHistory() { renderHistory(); $('history').hidden = false; $('stage').classList.add('history-open'); bumpHistoryTimer(); }
  function closeHistory() { clearTimeout(historyTimer); $('history').hidden = true; $('stage').classList.remove('history-open'); }
  $('history-close').addEventListener('click', (e) => { e.stopPropagation(); closeHistory(); });
  for (const ev of ['pointerdown', 'wheel', 'scroll', 'keydown']) $('history').addEventListener(ev, bumpHistoryTimer, { passive: true, capture: true });
  $('stage').addEventListener('click', (e) => {
    if (replaced) { replaced = false; attempt = 0; connect(); e.stopPropagation(); return; } // take over from the other tab/device
    if (e.target.closest('#setup, #setup-btn, #askbar, #mute-btn, #you, #audio-ctl')) return;
    if (!$('history').hidden) { closeHistory(); return; } // any tap on the panel closes it (scroll drags are not taps)
    if (e.target.closest('#notify-card')) return;
    if (!$('setup').hidden) return;
    if ($('history').hidden) openHistory(); else closeHistory();
  });
  setInterval(() => { if (!$('history').hidden) renderHistory(); }, 30_000); // refresh "5m ago"

  // ---- settings (host + token in localStorage) ----
  function load() { try { const s = JSON.parse(localStorage.getItem(STORE) || 'null'); return s && s.host && s.token ? s : null; } catch { return null; } }
  function openSetup(msg) {
    const s = load() || {};
    $('setup-host').value = s.host || location.host;
    $('setup-token').value = '';
    $('setup-token').placeholder = s.token ? '(saved; leave empty to keep)' : '';
    $('setup-device').value = s.device_id || DEFAULT_DEVICE;
    $('setup-localtts').value = localStorage.getItem(LOCAL_TTS_KEY) || '';
    renderWakeSetup();
    $('setup-error').textContent = msg || '';
    $('setup').hidden = false;
    $('setup-host').focus();
  }
  $('setup-btn').addEventListener('click', (e) => { e.stopPropagation(); closeHistory(); openSetup(); });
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
    const ltts = $('setup-localtts').value.trim();
    if (ltts && !LOCAL_TTS_RE.test(ltts)) { $('setup-error').textContent = 'Local voice URL must be http://127.0.0.1:PORT/path or http://localhost:PORT/path'; return; }
    if (ltts) localStorage.setItem(LOCAL_TTS_KEY, ltts); else localStorage.removeItem(LOCAL_TTS_KEY);
    settings = { host, token, device_id };
    localStorage.setItem(STORE, JSON.stringify(settings));
    if (SR) localStorage.setItem(FOLLOW_KEY, $('setup-followup').checked ? '1' : '0');
    localStorage.setItem(BARGE_KEY, $('setup-barge').checked ? '1' : '0');
    localStorage.setItem(TRANSCRIPT_KEY, $('setup-transcript').checked ? '1' : '0');
    setWakePref($('setup-wake').checked); // a tap on Connect is the user gesture iOS needs to open the mic
    $('setup').hidden = true;
    fatal = false; attempt = 0;
    if (ws) { try { ws.close(); } catch {} } else connect();
  });

  // ---- audio: procedural sounds + robot voices (audio.js) ----
  const A = window.GrokFaceAudio;
  const VOICES = { ai: '✨ AI', retro: '📟 Retro', off: '🔈 Off' };
  const VOICE_KEY = 'gdb.face.voice', SOUNDS_KEY = 'gdb.face.sounds';
  A.prefs.voice = VOICES[localStorage.getItem(VOICE_KEY)] ? localStorage.getItem(VOICE_KEY) : 'ai'; // old 'robot' setting -> AI
  A.prefs.sounds = localStorage.getItem(SOUNDS_KEY) !== '0';
  let serverState = { state: 'idle', expression: 'neutral', origin: 'unknown' }, speakingNow = false;
  function renderAudioCtl() {
    $('voice-btn').textContent = VOICES[A.prefs.voice];
    $('voice-btn').title = `Voice: ${{ ai: 'AI (Jenny, via Home Assistant Cloud)', retro: 'Retro beep-speak', off: 'Off (text only)' }[A.prefs.voice]}. Tap to change.`;
    $('sounds-btn').classList.toggle('off', !A.prefs.sounds);
    $('sounds-btn').setAttribute('aria-pressed', String(A.prefs.sounds));
    $('sounds-btn').title = A.prefs.sounds ? 'Sounds on' : 'Sounds off';
  }
  $('voice-btn').addEventListener('click', (e) => {
    e.stopPropagation(); A.unlock();
    const order = ['ai', 'retro', 'off'];
    A.prefs.voice = order[(order.indexOf(A.prefs.voice) + 1) % order.length];
    localStorage.setItem(VOICE_KEY, A.prefs.voice); A.stop(); renderAudioCtl();
    if (A.prefs.voice !== 'off' && !muted) A.say(A.prefs.voice === 'retro' ? 'Beep boop. Retro mode.' : 'AI voice.', speakHooks('happy'), { fetchClip });
  });
  $('sounds-btn').addEventListener('click', (e) => {
    e.stopPropagation(); A.unlock();
    A.prefs.sounds = !A.prefs.sounds; localStorage.setItem(SOUNDS_KEY, A.prefs.sounds ? '1' : '0'); renderAudioCtl();
    A.play('neutral');
  });
  document.addEventListener('pointerdown', () => A.unlock(), { capture: true, passive: true });
  document.addEventListener('keydown', () => A.unlock(), { capture: true });
  const MOODS = ['neutral', 'happy', 'amused', 'curious', 'skeptical', 'concerned', 'sleepy'];
  // AI voice clip. 1) Optional local voice server (loopback only, never sent the face token): played clean.
  // 2) The desk (POST /tts, face token): played with the sample-A treatment. Any failure -> null -> browser voice.
  async function fetchFrom(url, headers, ms, text) {
    const ac = new AbortController(); const t = setTimeout(() => ac.abort(), ms);
    try {
      const r = await fetch(url, { method: 'POST', signal: ac.signal, headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ text: String(text ?? '').slice(0, 400) }) });
      if (!r.ok || !/audio\//.test(r.headers.get('content-type') || '')) return null;
      return await r.arrayBuffer();
    } catch { return null; } finally { clearTimeout(t); }
  }
  async function fetchClip(text) {
    settings = settings || load();
    if (!settings) return null;
    const local = localTtsUrl();
    if (local) {
      const bytes = await timedLocal(local, text);
      if (bytes) return { bytes, fx: false };
    }
    const url = settings.host !== location.host ? `https://${settings.host}/tts` : '/tts';
    const bytes = await fetchFrom(url, { authorization: `Bearer ${settings.token}` }, 8000, text);
    return bytes ? { bytes, fx: true } : null;
  }
  // v1.6.7: tell the desk whether the local voice server answers, for Home Assistant's chain alerts. Real clips
  // count; when idle, a tiny clip every 3 min checks the whole path (SSH tunnel, proxy, voice model).
  let localVoice = null, localBusy = 0; // localVoice: {status, ms, at}
  async function timedLocal(local, text) {
    const t0 = Date.now(); localBusy++;
    try {
      const bytes = await fetchFrom(local, {}, 12000, text);
      localVoice = { status: bytes ? 'ok' : 'down', ms: Math.min(60000, Date.now() - t0), at: Date.now() };
      reportHealth();
      return bytes;
    } finally { localBusy--; }
  }
  function reportHealth() {
    if (!localVoice || !ws || ws.readyState !== 1) return;
    try { ws.send(JSON.stringify({ type: 'health', local_voice: localVoice.status, ms: localVoice.ms })); } catch { /* closed */ }
  }
  function checkLocalVoice() {
    const local = localTtsUrl();
    const busy = localBusy > 0 || sending || convoState !== 'off' || (A.isSpeaking && A.isSpeaking());
    if (A.voiceCheckDue && A.voiceCheckDue({ now: Date.now(), lastAt: localVoice && localVoice.at, configured: !!local, busy })) timedLocal(local, 'OK.');
  }
  setTimeout(checkLocalVoice, 15_000);
  setInterval(checkLocalVoice, 30_000);
  function speakHooks(mood) {
    return {
      start: () => { speakingNow = true; clearLive(); animator.setTarget('speaking', mood); $('state-label').textContent = 'speaking'; $('expr-label').textContent = mood; },
      word: () => animator.talk(0.6 + Math.random() * 0.4),
      level: (l) => animator.talk(0.25 + 0.75 * l), // AI voice: mouth follows the clip's amplitude
      end: () => { speakingNow = false; applyState(serverState); },
    };
  }
  function speakReply(c) {
    A.thinking(false);
    const mood = MOODS.includes(c.mood) ? c.mood : 'neutral';
    if (c.mood) { animator.setTarget(serverState.state, mood); A.play(mood); }
    else A.play('reply');
    const text = c.body ? `${c.title}${/[.!?:]$/.test(c.title) ? '' : '.'} ${c.body}` : c.title;
    const followUp = convoState === 'awaiting';
    if (followUp) convoEvent({ type: 'reply_start' });
    setTimeout(() => {
      Promise.resolve(sayReply(text, mood)).catch(() => false).then((spoke) => {
        if (spoke === true) reportSpoken(c.event_id);
        if (followUp && !bargedIn) convoEvent({ type: 'reply_end' });
        bargedIn = false;
      });
    }, c.mood ? 450 : 250);
  }
  // v1.6.6: speak a longer reply sentence by sentence so the first audio starts sooner. The next clip is
  // requested only once the current one has arrived (the local voice server handles one request at a time),
  // so it is generated while the current sentence plays. Short replies go through A.say unchanged.
  let speakGen = 0;
  async function sayReply(text, mood) {
    const gen = ++speakGen;
    const parts = A.speechChunks ? A.speechChunks(text) : [text];
    if (parts.length < 2) return A.say(text, speakHooks(mood), { fetchClip });
    const clips = [];
    const fetchAt = (i) => { if (!clips[i]) clips[i] = Promise.resolve(fetchClip(parts[i])).catch(() => null); return clips[i]; };
    let spoke = false;
    for (let i = 0; i < parts.length; i++) {
      const clip = fetchAt(i);
      const ok = await A.say(parts[i], speakHooks(mood), {
        chirp: i === 0,
        fetchClip: async () => { const c = await clip; if (c && i + 1 < parts.length) fetchAt(i + 1); return c; },
      });
      spoke = spoke || ok;
      if (!ok || gen !== speakGen || bargedIn) break; // failed, superseded by a newer reply, or barged in
    }
    return spoke;
  }
  // v1.6.5: tell the desk this face finished saying a reply out loud (only if it actually spoke: not muted,
  // voice not off), so Home Assistant waits for the speech, not just the text, before reopening its mic.
  function reportSpoken(eventId) {
    if (!eventId || !ws || ws.readyState !== 1) return;
    try { ws.send(JSON.stringify({ type: 'spoken', event_id: eventId })); } catch { /* closed */ }
  }
  renderAudioCtl();

  // ---- talk to Grok Bot: text box, push-to-talk mic, spoken replies ----
  const MUTE_KEY = 'gdb.face.mute';
  let muted = localStorage.getItem(MUTE_KEY) === '1';
  let youTimer = null, sending = false, unlocked = false;
  function renderMute() {
    $('mute-btn').textContent = muted ? '🔇' : '🔊';
    $('mute-btn').classList.toggle('muted', muted);
    $('mute-btn').setAttribute('aria-pressed', String(muted));
    $('mute-btn').title = muted ? 'Spoken replies are muted' : 'Mute spoken replies';
  }
  $('mute-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    muted = !muted; localStorage.setItem(MUTE_KEY, muted ? '1' : '0'); renderMute();
    A.prefs.muted = muted;
    if (muted) A.stop(); else { A.unlock(); A.play('neutral'); }
  });
  A.prefs.muted = muted;
  renderMute();
  // iOS/Safari only allow speech after a user gesture: speak an empty utterance on the first tap.
  function unlockSpeech() {
    if (unlocked || !window.speechSynthesis) return;
    unlocked = true;
    try { const u = new SpeechSynthesisUtterance(''); u.volume = 0; speechSynthesis.speak(u); } catch {}
  }
  function showYou(text, interim) {
    clearTimeout(youTimer);
    $('you-text').textContent = text;
    $('you').classList.toggle('interim', !!interim);
    $('you').hidden = !text;
    if (!interim && text) youTimer = setTimeout(() => { $('you').hidden = true; }, 20_000);
  }
  function onSpokenReply(c) {
    chat = [...chat.filter((x) => x.event_id !== c.event_id), { role: 'bot', text: c.body ? `${c.title}${/[.!?:]$/.test(c.title) ? '' : '.'} ${c.body}` : c.title, at: c.received_at, event_id: c.event_id }].slice(-20);
    renderChat();
    $('you').hidden = true;
    speakReply(c);
  }
  function askUrl() {
    return settings && settings.host !== location.host ? `https://${settings.host}/ask` : '/ask';
  }
  async function sendAsk(text, voice, convo) {
    text = String(text || '').trim().slice(0, 500);
    if (!text || sending) return;
    settings = settings || load();
    if (!settings) { openSetup(); return; }
    unlockSpeech();
    sending = true; $('ask-send').disabled = true;
    if (!voice || transcriptOn()) showYou(text, false); else showYou('', false); // voice mode: face states, no dictation bubble
    A.stop(); A.play('sent'); A.thinking(true);
    animator.setTarget('thinking', 'neutral'); animator.poke();
    $('state-label').textContent = 'thinking';
    $('caption').textContent = FAMILY_MODE ? 'Asking Family…' : 'Asking Grok Bot…';
    $('ask-input').value = '';
    let msg = '';
    try {
      const r = await fetch(askUrl(), { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${settings.token}` }, body: JSON.stringify({ text, device: settings.device_id, voice: !!voice, ...(voice && convo && W ? W.voiceAskFields(convo === 'followup') : {}) }) });
      if (r.status === 429) msg = 'Slow down a moment, then try again.';
      else if (r.status === 401) msg = 'The desk rejected this token.';
      else if (r.status === 503) msg = FAMILY_MODE ? 'Family isn’t connected yet.' : 'Grok Bot link is not set up on the desk yet.';
      else if (!r.ok) msg = FAMILY_MODE ? 'Could not reach Family.' : 'Could not reach Grok Bot.';
    } catch { msg = 'Offline: message not sent.'; }
    convoEvent(msg ? { type: 'cancel' } : { type: 'sent', voice: !!voice });
    if (msg) {
      A.thinking(false); A.play('error');
      animator.setTarget('error', 'concerned'); $('state-label').textContent = 'error'; $('caption').textContent = msg;
      if (!$('ask-input').value) $('ask-input').value = text;
    }
    setTimeout(() => { sending = false; $('ask-send').disabled = false; }, 3000); // the desk allows one message per 3 s
  }
  $('askbar').addEventListener('submit', (e) => { e.preventDefault(); e.stopPropagation(); sendAsk($('ask-input').value, false); });
  $('askbar').addEventListener('click', (e) => e.stopPropagation());

  // Push-to-talk with the browser's speech recognition (Chrome/Edge/Safari). Hidden when unavailable: text only.
  // The wake word (wake.js) starts the same recognition hands-free (auto: ends on its own after a pause).
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  let rec = null, holding = false, recAuto = false, lastHeard = '', bargedIn = false;
  const stopRec = () => { holding = false; $('mic-btn').classList.remove('live'); if (rec) try { rec.stop(); } catch {} };
  // auto: false = 🎤 hold, true = after the wake word, 'followup' = conversation mode after a reply.
  // End of speech: recognizer results + a short pause (endPauseMs), not a fixed timer; maxMs is only a safety cap.
  function startRecognition(auto, retried, since) {
    if (!SR || rec) return false;
    const follow = auto === 'followup', t0 = since || Date.now(), F = W ? W.FOLLOWUP : { silenceMs: 8000, endPauseMs: 1200, maxMs: 30000 };
    const quiet = !transcriptOn() && (!!auto || followOn()); // conversation feel: no live dictation bubble
    let finalText = '', autoTimer = null, failed = '', heard = false, pauseTimer = null;
    recAuto = !!auto; holding = !auto;
    rec = new SR();
    const me = rec;
    rec.lang = navigator.language || 'en-US';
    rec.interimResults = true; rec.continuous = !auto || follow; rec.maxAlternatives = 1;
    rec.onresult = (ev) => {
      let interim = '';
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        const t = ev.results[i][0].transcript;
        if (ev.results[i].isFinal) finalText += t; else interim += t;
      }
      const shown = (finalText + interim).trim();
      if (quiet) { if (shown) { animator.poke && animator.poke(); $('caption').textContent = 'Listening…'; } }
      else { $('ask-input').value = shown; showYou(shown, true); }
      lastHeard = shown;
      if (auto && shown) { heard = true; clearTimeout(autoTimer); clearTimeout(pauseTimer); pauseTimer = setTimeout(() => { try { me.stop(); } catch {} }, F.endPauseMs); }
    };
    rec.onerror = (ev) => {
      failed = ev.error;
      if (ev.error === 'not-allowed' || ev.error === 'service-not-allowed') { $('caption').textContent = 'Microphone blocked: type instead.'; if (!auto) $('mic-btn').hidden = true; }
    };
    rec.onend = () => {
      clearTimeout(autoTimer); clearTimeout(pauseTimer);
      const t = (finalText || lastHeard || '').trim(); lastHeard = '';
      rec = null; $('mic-btn').classList.remove('live'); $('stage').classList.remove('followup');
      // iOS can refuse a second capture while the wake mic is open: free it and try once more.
      if (auto && !t && failed === 'audio-capture' && !retried && wake) { wake.releaseMic(); startRecognition(auto, true, t0); return; }
      // Follow-up: recognizers end early on a pause; keep the window open until ~8 s of silence.
      if (follow && !t && !heard && !/not-allowed|service-not-allowed|audio-capture/.test(failed) && Date.now() - t0 < F.silenceMs - 500 && convoState === 'listening') { startRecognition('followup', retried, t0); return; }
      A.play('listenStop');
      animator.setTarget('idle', 'neutral'); $('state-label').textContent = 'idle';
      $('ask-input').value = '';
      const kind = follow ? 'followup' : (auto || followOn()) ? 'conversation' : null;
      if (follow) {
        const r = convoEvent({ type: 'heard', text: t });
        if (r.action === 'ask') sendAsk(t, true, kind);
        else { showYou('', false); endConversation(r.action === 'end_ok'); }
        return;
      }
      if (auto && t && W && W.isStopPhrase(t)) { showYou('', false); endConversation(true); return; } // "never mind" after the wake word
      if (t) sendAsk(t, true, kind); else showYou('', false);
      if (auto) wakeAfterTurn();
    };
    try {
      rec.start(); if (!follow) { A.stop(); A.play('listenStart'); } $('mic-btn').classList.add('live');
      animator.setTarget('listening', 'curious'); $('state-label').textContent = 'listening'; if (!quiet) showYou('…', true); else showYou('', false);
      if (follow) {
        if (!since) { A.stop(); A.play('followUp'); }
        $('stage').classList.add('followup'); setWakeInd('followup');
        $('caption').textContent = 'Go ahead… (say “that’s all” to stop)';
        autoTimer = setTimeout(() => { try { me.stop(); } catch {} }, Math.max(1000, F.silenceMs - (Date.now() - t0))); // ~8 s silence window
      } else if (auto) { $('caption').textContent = 'Listening…'; autoTimer = setTimeout(() => { try { me.stop(); } catch {} }, F.silenceMs); }
      if (auto) setTimeout(() => { if (rec === me) try { me.stop(); } catch {} }, F.maxMs); // safety cap only
      return true;
    } catch { rec = null; holding = false; if (follow) endConversation(false); else if (auto) wakeAfterTurn(); return false; }
  }
  if (!SR) $('mic-btn').hidden = true;
  else {
    $('mic-btn').addEventListener('pointerdown', (e) => {
      e.preventDefault(); e.stopPropagation();
      if (rec) return;
      unlockSpeech();
      if (wake) wake.pause();
      startRecognition(false);
    });
    for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) $('mic-btn').addEventListener(ev, (e) => { e.stopPropagation(); if (holding) { stopRec(); wakeAfterTurn(); } });
    $('mic-btn').addEventListener('click', (e) => e.stopPropagation());
  }

  // ---- conversation mode (v1.6.4): after a spoken reply ends, reopen the mic for a follow-up ----
  const FOLLOW_KEY = 'gdb.face.followup', BARGE_KEY = 'gdb.face.bargein', TRANSCRIPT_KEY = 'gdb.face.transcript';
  let convoState = 'off', convoTimer = null;
  // Default ON when the wake word is on; an explicit choice in settings wins. Applies to 🎤 turns too.
  function followOn() { const v = localStorage.getItem(FOLLOW_KEY); return !!SR && (v === null ? localStorage.getItem('gdb.face.wake') === '1' : v === '1'); }
  function bargeOn() { return localStorage.getItem(BARGE_KEY) === '1'; }          // default off until proven on each device
  function transcriptOn() { return localStorage.getItem(TRANSCRIPT_KEY) === '1'; } // default off: voice-assistant feel
  const barge = window.GrokWake ? window.GrokWake.makeBargeIn() : null;
  function convoEvent(ev) {
    if (!window.GrokWake) return { state: 'off', action: 'none' };
    const r = window.GrokWake.convoStep(convoState, ev, followOn());
    convoState = r.state;
    clearTimeout(convoTimer);
    const F = window.GrokWake.FOLLOWUP;
    if (convoState === 'awaiting') convoTimer = setTimeout(() => convoEvent({ type: 'timeout' }), F.replyTimeoutMs);
    if (convoState === 'gap') convoTimer = setTimeout(function tryOpen() {
      // never reopen over our own voice: wait until playback (and the browser fallback voice) has finished
      if ((A.isSpeaking && A.isSpeaking()) || (window.speechSynthesis && speechSynthesis.speaking)) { convoTimer = setTimeout(tryOpen, 300); return; }
      const g = convoEvent({ type: 'gap_done' });
      if (g.action === 'listen' && !startRecognition('followup')) endConversation(false);
    }, F.gapMs);
    if (r.action === 'end' && ev.type !== 'heard') endConversation(false);
    return r;
  }
  function endConversation(sayOk) {
    convoState = 'off'; clearTimeout(convoTimer);
    $('stage').classList.remove('followup');
    if ($('caption').textContent.startsWith('Go ahead')) $('caption').textContent = '';
    if (sayOk && !muted) A.say('Okay.', speakHooks('neutral'), { fetchClip });
    setWakeInd(wake && wake.running ? 'paused' : 'off');
    wakeAfterTurn();
  }

  // ---- wake word (v1.6.3): off by default, toggle in settings, saved in localStorage ----
  const WAKE_KEY = 'gdb.face.wake';
  const W = window.GrokWake;
  const wakeWhyNot = !W ? 'wake word script missing' : W.unsupportedReason();
  let wake = null;
  function wakeOn() { return localStorage.getItem(WAKE_KEY) === '1'; }
  function renderWakeSetup() {
    $('setup-wake').checked = wakeOn() && !wakeWhyNot;
    $('setup-wake-row').hidden = !!wakeWhyNot;
    $('setup-wake-note').hidden = !wakeWhyNot;
    $('setup-followup').checked = followOn(); $('setup-followup-row').hidden = !SR;
    $('setup-barge').checked = bargeOn(); $('setup-barge-row').hidden = !!wakeWhyNot;
    $('setup-transcript').checked = transcriptOn();
    $('setup-wake-note').textContent = wakeWhyNot ? `Wake word not available in this browser (${wakeWhyNot}). Use the 🎤 button.` : '';
  }
  function setWakeInd(kind) {
    $('wake-ind').hidden = kind === 'off';
    $('wake-ind').classList.toggle('paused', kind === 'paused');
    $('wake-ind').textContent = kind === 'followup' ? '💬' : '👂';
  }
  function wakeAfterTurn() {
    if (!wake || !wakeOn()) return;
    // short cooldown so the reply sound or a trailing word does not re-trigger
    setTimeout(() => { if (rec) return; if (wake.running) { wake.resume(2000); setWakeInd('on'); } else startWake(); }, 1500);
  }
  function onWake() {
    if (rec || sending) return;
    wake.pause(); setWakeInd('paused');
    unlockSpeech();
    if (!startRecognition(true)) wakeAfterTurn();
  }
  async function startWake() {
    if (wakeWhyNot || !wakeOn()) return;
    if (!wake) wake = W.createListener({
      threshold: 0.5, cooldownMs: 2500,
      suppressed: () => !!rec || sending || convoState !== 'off' || (A.isSpeaking && A.isSpeaking()),
      onLevel: (rms, dt) => {
        // Barge-in (setting, default off): the user talks over a reply -> stop the voice and listen.
        if (!bargeOn() || !barge) return;
        const speaking = !!(A.isSpeaking && A.isSpeaking()) && !rec;
        if (barge.feed(rms, dt, speaking)) {
          bargedIn = true; A.stop(); convoState = 'gap'; clearTimeout(convoTimer);
          const g = convoEvent({ type: 'gap_done' });
          if (!(g.action === 'listen' && startRecognition('followup'))) { convoState = 'off'; startRecognition(true); }
        }
      },
      onWake,
      onState: (st, d) => {
        if (st === 'listening') { setWakeInd('on'); if ($('caption').textContent.startsWith('Wake word') || $('caption').textContent.startsWith('Loading wake')) $('caption').textContent = d; }
        else if (st === 'loading') $('caption').textContent = d;
        else if (st === 'error' || st === 'unsupported') { setWakeInd('off'); $('caption').textContent = String(d || 'Wake word unavailable'); }
        else if (st === 'off') setWakeInd('off');
      },
    });
    const ok = await wake.start();
    // Browsers (iOS especially) only open the mic or audio after a tap: arm a one-time tap to start.
    if (!ok && wakeOn()) document.addEventListener('pointerdown', () => { if (wakeOn() && !wake.running) startWake(); }, { once: true, capture: true });
  }
  function setWakePref(on) {
    if (wakeWhyNot) on = false;
    localStorage.setItem(WAKE_KEY, on ? '1' : '0');
    if (on) startWake(); else if (wake) { wake.stop(); setWakeInd('off'); }
  }
  if (!wakeWhyNot && wakeOn()) {
    $('caption').textContent = 'Wake word: tap the screen once to start listening.';
    const arm = () => { if (wakeOn() && (!wake || !wake.running)) startWake(); };
    document.addEventListener('pointerdown', arm, { once: true, capture: true });
    // Chromium kiosks with mic permission already granted can start without a tap.
    if (navigator.permissions && navigator.permissions.query) navigator.permissions.query({ name: 'microphone' }).then((p) => { if (p.state === 'granted') startWake(); }).catch(() => {});
  }
  document.addEventListener('visibilitychange', () => { if (wake && document.hidden) wake.pause(); else if (wake && wake.running && !rec) wake.resume(1500); });

  // ---- protocol ----
  function onMessage(ev) {
    lastMsgAt = Date.now();
    let m;
    try { m = JSON.parse(ev.data); } catch { return; }
    if (m.type === 'pong') return;
    animator.poke();
    if (m.type === 'snapshot') {
      lastSeq = m.seq; // jump to the present
      applyState(m);
      reportHealth(); // the desk forgets it with the old socket
      const fs = m.face_state && typeof m.face_state === 'object' ? m.face_state : null;
      setLive(fs && E.LIVE_STATES.includes(fs.state) ? fs.state : null, fs ? Number(fs.remaining_ms) || 1 : 0);
      pinned = Array.isArray(m.pinned) ? m.pinned.filter(isCard).slice(-10) : [];
      history = Array.isArray(m.history) ? m.history.filter(isCard).slice(0, 20) : history;
      chat = Array.isArray(m.chat) ? m.chat.filter(isChat).slice(-20) : chat;
      const ms = m.notify && typeof m.notify === 'object' ? Math.max(300, Math.min(10000, Number(m.notify.remaining_ms) || 0)) : 0;
      normal = ms ? { card: m.notify, until: Date.now() + ms, total: Math.max(ms, Number(m.notify.duration_ms) || ms) } : null;
      renderCard();
      if (!$('history').hidden) renderHistory();
      setConn('up', 'connected');
      attempt = 0;
      if (FAMILY_MODE) setFamilyConnected(m.family_connected === true);
    } else if (m.type === 'state') {
      if (typeof m.seq === 'number' && m.seq <= lastSeq) return; // duplicate / out of order
      lastSeq = m.seq;
      applyState(m);
    } else if (m.type === 'face_state') {
      // Not sequenced (no seq, no ack): applied the moment it arrives.
      if (E.LIVE_STATES.includes(m.state)) setLive(m.state);
    } else if (m.type === 'notify') {
      if (m.seq > lastSeq) lastSeq = m.seq;
      if (isCard(m)) {
        const c = cardFromMessage(m);
        remember(c);
        if (c.speak) onSpokenReply(c);
        else if (c.urgent) A.play('urgent');
        else A.play('neutral');
        if (c.urgent) { if (!pinned.some((p) => p.event_id === c.event_id)) pinned = [...pinned, c].slice(-10); }
        else { const ms = Math.max(500, Math.min(10000, Number(m.duration_ms) || 4000)); normal = { card: m, until: Date.now() + ms, total: ms }; }
        renderCard();
      }
    } else if (m.type === 'chat') {
      if (m.seq > lastSeq) lastSeq = m.seq;
      if (isChat(m) && !chat.some((x) => x.request_id && x.request_id === m.request_id)) { chat = [...chat, { role: m.role, text: m.text, at: m.at, request_id: m.request_id }].slice(-20); renderChat(); }
    } else if (m.type === 'dismissed') {
      if (m.seq > lastSeq) lastSeq = m.seq;
      if (typeof m.event_id === 'string') { markDismissed(m.event_id); renderCard(); }
    } else if (m.type === 'cue') {
      if (m.seq > lastSeq) lastSeq = m.seq; // reserved: no sounds on this display
    } else if (m.type === 'error') {
      if (m.reason === 'unauthorized' || m.reason === 'bad_hello') { fatal = true; setConn('down', 'rejected'); openSetup('The desk rejected this token.'); }
    }
    $('seq').textContent = String(lastSeq);
    if (typeof m.seq === 'number' && ws && ws.readyState === 1) ws.send(JSON.stringify({ type: 'ack', seq: lastSeq }));
  }

  function connect() {
    clearTimeout(reconnectTimer);
    settings = settings || load();
    if (!settings) { setConn('down', 'not set up'); openSetup(); return; }
    setConn('wait', attempt ? 'reconnecting' : 'connecting');
    const scheme = location.protocol === 'http:' && settings.host === location.host ? 'ws' : 'wss';
    const sock = new WebSocket(`${scheme}://${settings.host}/display`);
    ws = sock;
    sock.onopen = () => {
      lastMsgAt = Date.now();
      sock.send(JSON.stringify({ type: 'hello', device_id: settings.device_id, role: 'face', token: settings.token, fw: FW, last_seq: lastSeq }));
    };
    sock.onmessage = onMessage;
    sock.onclose = (ev) => {
      if (ws !== sock) return;
      ws = null;
      if (ev.code === 4401) { fatal = true; setConn('down', 'rejected'); openSetup('The desk rejected this token.'); return; }
      // 4409: another tab or device with the same device id connected and took over. Reconnecting
      // automatically would kick that one off, which would kick us off again (an endless loop), so
      // wait for a tap here instead.
      if (ev.code === 4409) { replaced = true; setConn('down', 'open elsewhere · tap to use here'); return; }
      setConn('down', 'offline');
      if (!fatal) schedule();
    };
    sock.onerror = () => { try { sock.close(); } catch {} };
  }
  function schedule() {
    attempt++;
    const base = Math.min(30_000, 1000 * 2 ** Math.min(attempt - 1, 5));
    reconnectTimer = setTimeout(connect, base / 2 + Math.random() * base / 2); // jittered 0.5 s .. 30 s
  }
  setInterval(() => {
    if (ws && ws.readyState === 1) {
      ws.send(PING);
      if (Date.now() - lastMsgAt > DEAD_MS) { try { ws.close(); } catch {} }
    }
  }, PING_MS);
  document.addEventListener('visibilitychange', () => { if (!document.hidden && !ws && settings && !fatal && !replaced) { attempt = 0; connect(); } });

  let familyConnected = true;
  function setFamilyConnected(ok) {
    familyConnected = !!ok;
    if (FAMILY_MODE && !familyConnected) {
      $('caption').textContent = 'Family isn’t connected yet.';
      $('state-label').textContent = 'idle';
    }
  }

  applyState({ state: 'idle', expression: 'neutral', origin: 'unknown' });
  if (FAMILY_MODE) {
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
  }
  connect();
})();
