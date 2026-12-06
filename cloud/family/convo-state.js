// Kitchen conversation overlay state machine (Nest Hub / Echo Show style).
// Pure logic, no DOM: the family page and Node tests share this file.
// The animated face is shown only during an active "hey grok" call, never on the idle dashboard.
(function (root) {
  'use strict';

  const END_GRACE_MS = 3_000;
  const SAFETY_MS = 120_000;

  // States that keep the full-screen face up. "idle" and "done" end the call (after a short grace).
  const CALL_STATES = [
    'wake', 'listening', 'processing', 'thinking', 'speaking', 'your_turn',
    'confused', 'responding', 'needs_approval', 'error',
  ];

  function isCallState(state) {
    return CALL_STATES.includes(state);
  }

  /** Map a convo/robot_event state onto a GrokFaceEngine state. */
  function faceStateFor(state) {
    if (state === 'wake' || state === 'listening') return 'listening';
    if (state === 'responding') return 'speaking';
    if (state === 'done' || state === 'idle' || !state) return 'idle';
    return state;
  }

  function statusLabel(state) {
    switch (state) {
      case 'wake': return 'Hey Grok';
      case 'listening':
      case 'your_turn': return 'Listening';
      case 'processing':
      case 'thinking': return 'Thinking';
      case 'speaking':
      case 'responding': return 'Speaking';
      case 'confused': return 'Hmm';
      case 'needs_approval': return 'Needs a look';
      case 'error': return 'Something went wrong';
      case 'idle':
      case 'done': return '';
      default: return '';
    }
  }

  function createState() {
    return {
      mode: 'dashboard', // dashboard | call
      visible: false,
      state: 'idle',
      face: 'idle',
      bot: 'Grok Bot',
      you: '',
      reply: '',
      hideAt: null,
      safetyAt: null,
      label: '',
    };
  }

  function apply(prev, event, now) {
    const next = { ...prev };
    const type = event && event.type;
    if (type === 'tick') {
      if (next.hideAt != null && now >= next.hideAt) return createState();
      if (next.mode === 'call' && next.safetyAt != null && now >= next.safetyAt) {
        next.state = 'idle';
        next.face = 'idle';
        next.label = '';
        next.hideAt = now + END_GRACE_MS;
        next.safetyAt = null;
        return next;
      }
      return next;
    }

    if (type === 'snapshot' && !event.convo) return createState();
    const incoming = type === 'snapshot' ? event.convo : event;
    if (!incoming || typeof incoming !== 'object') return next;

    const state = typeof incoming.state === 'string' ? incoming.state : 'idle';
    const active = isCallState(state);

    if (typeof incoming.bot === 'string' && incoming.bot.trim()) next.bot = incoming.bot.trim();
    if (Object.prototype.hasOwnProperty.call(incoming, 'you') && incoming.you != null) {
      next.you = String(incoming.you);
    } else if (active && (state === 'wake' || prev.mode !== 'call')) {
      next.you = '';
    }
    if (Object.prototype.hasOwnProperty.call(incoming, 'reply') && incoming.reply != null) {
      next.reply = String(incoming.reply);
    } else if (active && (state === 'wake' || prev.mode !== 'call')) {
      next.reply = '';
    }

    next.state = state;
    next.face = faceStateFor(state);
    next.label = statusLabel(state);

    if (active) {
      next.mode = 'call';
      next.visible = true;
      next.hideAt = null;
      next.safetyAt = now + SAFETY_MS;
      return next;
    }

    // idle / done: keep the face up briefly, then return to the dashboard.
    if (next.mode === 'call' || next.visible) {
      next.mode = 'call';
      next.visible = true;
      next.hideAt = now + END_GRACE_MS;
      next.safetyAt = null;
      return next;
    }
    return createState();
  }

  root.FamilyConvo = { END_GRACE_MS, SAFETY_MS, CALL_STATES, isCallState, faceStateFor, statusLabel, createState, apply };
})(typeof self !== 'undefined' ? self : globalThis);
