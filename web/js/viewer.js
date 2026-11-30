// "Connect to a device" side: shows the remote screen and sends mouse,
// touch and keyboard input to it over a WebRTC data channel.

import { Signal, defaultServerUrl } from './signal.js';
import { Peer, readStats } from './rtc.js';
import { $, formatId, normalizeId, store, localPlatform, copyText } from './util.js';

const KEYS = { name: 'anysystem.viewer.name', recent: 'anysystem.viewer.recent' };
const PLATFORM = localPlatform();
// Present when this page runs inside the desktop agent's viewer window or the
// Android app's "Control another device" screen; they pass the ID to connect to.
const ANDROID_APP = window.AnySystemAndroid || null;
const IN_APP =
  window.anysystemViewer ||
  (ANDROID_APP && { launch: async () => JSON.parse(ANDROID_APP.launch() || 'null') }) ||
  null;
let serverUrl = defaultServerUrl();
// Add ?relay=1 to the address to force the TURN relay (to test that it works).
const RELAY_ONLY = new URLSearchParams(location.search).get('relay') === '1';
const IS_TOUCH = window.matchMedia('(pointer: coarse)').matches || navigator.maxTouchPoints > 0;

const el = {
  home: $('.home-main'),
  hero: $('.hero'),
  topbar: $('.topbar'),
  form: $('#connect-form'),
  remoteId: $('#remote-id'),
  remotePassword: $('#remote-password'),
  viewerName: $('#viewer-name'),
  connectBtn: $('#connect-btn'),
  homeError: $('#home-error'),
  recent: $('#recent'),
  recentList: $('#recent-list'),
  session: $('#session'),
  title: $('#session-title'),
  viewOnly: $('#view-only'),
  stats: $('#session-stats'),
  androidNav: $('#android-nav'),
  kbdBtn: $('#kbd-btn'),
  typeBtn: $('#type-btn'),
  fsBtn: $('#fs-btn'),
  disconnectBtn: $('#disconnect-btn'),
  stage: $('#stage'),
  video: $('#remote-video'),
  overlay: $('#overlay'),
  overlaySpinner: $('#overlay-spinner'),
  overlayTitle: $('#overlay-title'),
  overlayText: $('#overlay-text'),
  overlayBtn: $('#overlay-btn'),
  kbdInput: $('#kbd-input'),
  typeDialog: $('#type-dialog'),
  typeText: $('#type-text'),
  toast: $('#toast'),
};

/** The current connection, or null on the home screen. */
let conn = null;

// ---------------------------------------------------------------------------
// Home screen
// ---------------------------------------------------------------------------

function showHomeError(text) {
  el.homeError.textContent = text || '';
  el.homeError.hidden = !text;
}

function renderRecent() {
  const recent = store.get(KEYS.recent, []);
  el.recent.hidden = recent.length === 0;
  el.recentList.replaceChildren(
    ...recent.map((r) => {
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.type = 'button';
      const id = document.createElement('span');
      id.className = 'mono';
      id.textContent = formatId(r.id);
      const when = document.createElement('span');
      when.className = 'muted small';
      when.textContent = new Date(r.at).toLocaleDateString();
      btn.append(id, when);
      btn.addEventListener('click', () => {
        el.remoteId.value = formatId(r.id);
        el.remotePassword.focus();
      });
      li.append(btn);
      return li;
    }),
  );
}

function saveRecent(id) {
  const recent = store.get(KEYS.recent, []).filter((r) => r.id !== id);
  recent.unshift({ id, at: Date.now() });
  store.set(KEYS.recent, recent.slice(0, 5));
}

el.remoteId.addEventListener('input', () => {
  const digits = normalizeId(el.remoteId.value).slice(0, 9);
  el.remoteId.value = formatId(digits);
});

el.form.addEventListener('submit', (ev) => {
  ev.preventDefault();
  const id = normalizeId(el.remoteId.value);
  if (id.length !== 9) return showHomeError('IDs have 9 digits.');
  const password = el.remotePassword.value.trim();
  if (!password) return showHomeError('Enter the password.');
  const name = el.viewerName.value.trim();
  store.set(KEYS.name, name);
  showHomeError('');
  connect(id, password, name);
});

// ---------------------------------------------------------------------------
// Session view
// ---------------------------------------------------------------------------

function setOverlay({ title, text = '', spinner = false, button = null }) {
  el.overlay.hidden = false;
  el.overlayTitle.textContent = title;
  el.overlayText.textContent = text;
  el.overlaySpinner.hidden = !spinner;
  el.overlayBtn.hidden = !button;
  if (button) el.overlayBtn.textContent = button;
}

function hideOverlay() {
  el.overlay.hidden = true;
}

function showSession(id) {
  el.session.hidden = false;
  el.title.textContent = formatId(id);
  el.stats.textContent = '';
  el.viewOnly.hidden = true;
  el.androidNav.hidden = true;
  el.kbdBtn.hidden = !IS_TOUCH;
  // The Android app's viewer screen is already full size.
  el.fsBtn.hidden = !!ANDROID_APP || !(document.fullscreenEnabled || document.webkitFullscreenEnabled);
  document.title = `${formatId(id)} · AnySystem`;
}

function leaveSession() {
  el.session.hidden = true;
  document.title = 'AnySystem';
  el.remotePassword.value = '';
  renderRecent();
}

let toastTimer = null;
function toast(text) {
  el.toast.textContent = text;
  el.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.toast.hidden = true;
  }, 3000);
}

const ERROR_TEXT = {
  offline: "That device isn't online. Check the ID and make sure AnySystem is open on it.",
  'bad-id': "That ID doesn't look right. IDs have 9 digits.",
  'already-connecting': 'Already connecting.',
};
const REJECT_TEXT = {
  'bad-password': 'Wrong password.',
  declined: 'The other person declined the connection.',
  busy: 'That device is already in a session with someone else.',
  unavailable: "That device can't accept connections right now.",
};
const END_TEXT = {
  timeout: 'No one accepted the request in time.',
  'host-ended': 'The other person ended the session.',
  'peer-disconnected': 'The other device went offline.',
};

// ---------------------------------------------------------------------------
// Connection lifecycle
// ---------------------------------------------------------------------------

function connect(targetId, password, name) {
  if (conn) finish(null);
  showSession(targetId);
  setOverlay({ title: 'Connecting to server…', spinner: true, button: 'Cancel' });

  const c = {
    targetId,
    sig: new Signal(serverUrl),
    sid: null,
    peer: null,
    dc: null,
    iceServers: [],
    control: false,
    remotePlatform: null,
    rtcState: 'new',
    ended: false,
    statsTimer: null,
  };
  conn = c;

  c.sig.on('status', ({ state }) => {
    if (conn !== c || c.ended) return;
    if (state === 'closed' && c.rtcState !== 'connected') {
      finish("Couldn't reach the AnySystem server.", true);
    }
  });

  c.sig.on('hello', (m) => {
    c.iceServers = Array.isArray(m.iceServers) ? m.iceServers : [];
    c.sig.send({ type: 'connect', targetId, password, name: name || defaultName() });
    setOverlay({ title: 'Contacting device…', spinner: true, button: 'Cancel' });
  });

  c.sig.on('error', (m) => {
    if (conn !== c) return;
    const text =
      m.code === 'rate-limited'
        ? `Too many attempts. Try again in ${Math.max(1, Math.ceil((m.retryAfter || 60) / 60))} minute(s).`
        : ERROR_TEXT[m.code] || 'Something went wrong. Please try again.';
    finish(text, true);
  });

  c.sig.on('connect-pending', (m) => {
    c.sid = m.sid;
    setOverlay({
      title: `Waiting for ${formatId(targetId)} to accept…`,
      text: 'The other person needs to click Accept on their screen.',
      spinner: true,
      button: 'Cancel',
    });
  });

  c.sig.on('connect-rejected', (m) => {
    if (conn !== c) return;
    finish(REJECT_TEXT[m.reason] || 'The connection was refused.', true);
  });

  c.sig.on('connect-accepted', () => {
    if (conn !== c) return;
    saveRecent(targetId);
    setOverlay({ title: 'Accepted. Starting video…', spinner: true, button: 'Cancel' });
    if (!c.peer) c.peer = createPeer(c);
  });

  c.sig.on('signal', (m) => {
    if (conn !== c || m.sid !== c.sid) return;
    if (!c.peer) c.peer = createPeer(c);
    c.peer.handleSignal(m.data).catch((err) => console.error('[viewer] signal error', err));
  });

  c.sig.on('session-ended', (m) => {
    if (conn !== c || m.sid !== c.sid) return;
    if (m.reason === 'peer-disconnected' && c.rtcState === 'connected') return; // P2P link still alive
    finish(END_TEXT[m.reason] || 'The session ended.', false);
  });

  c.sig.connect();
}

function defaultName() {
  return { mac: 'Mac', windows: 'Windows PC', linux: 'Linux PC', android: 'Android phone', ios: 'iPhone/iPad' }[PLATFORM] || 'Someone';
}

function createPeer(c) {
  const peer = new Peer(c.iceServers, (data) => c.sig.send({ type: 'signal', sid: c.sid, data }), { relayOnly: RELAY_ONLY });

  peer.pc.ontrack = (ev) => {
    const stream = ev.streams[0] || new MediaStream([ev.track]);
    el.video.srcObject = stream;
    el.video.play().catch(() => {});
  };

  peer.pc.ondatachannel = (ev) => {
    c.dc = ev.channel;
    c.dc.onmessage = (e) => onHostMessage(c, e.data);
    c.dc.onclose = () => {
      if (conn === c && !c.ended) finish('The session ended.', false);
    };
  };

  peer.pc.onconnectionstatechange = () => {
    if (conn !== c) return;
    const s = peer.pc.connectionState;
    c.rtcState = s;
    if (s === 'connected') {
      if (el.video.readyState >= 2) hideOverlay();
      startStats(c);
    } else if (s === 'disconnected') {
      setOverlay({ title: 'Connection interrupted', text: 'Trying to reconnect…', spinner: true, button: 'Disconnect' });
    } else if (s === 'failed') {
      finish("Couldn't connect to the device directly. If you're on different networks, the server needs a TURN relay (see README).", true);
    }
  };

  return peer;
}

el.video.addEventListener('loadeddata', () => {
  if (conn && conn.rtcState === 'connected') hideOverlay();
});
el.video.addEventListener('playing', () => {
  if (conn && conn.rtcState === 'connected') hideOverlay();
});

function onHostMessage(c, data) {
  let msg;
  try {
    msg = JSON.parse(data);
  } catch {
    return;
  }
  if (msg.t === 'info') {
    const wasControl = c.control;
    const firstInfo = !c.gotInfo;
    c.gotInfo = true;
    c.control = !!msg.control;
    c.remotePlatform = msg.platform || null;
    el.viewOnly.hidden = c.control;
    el.viewOnly.textContent = msg.agent ? 'View only (control paused)' : 'View only';
    el.kbdBtn.hidden = !IS_TOUCH || !c.control;
    el.typeBtn.hidden = !c.control;
    el.androidNav.hidden = !(c.control && c.remotePlatform === 'android');
    el.stage.classList.toggle('controlling', c.control);
    if (!firstInfo && wasControl && !c.control) toast('The other person paused remote control.');
    if (!firstInfo && !wasControl && c.control) toast('The other person allowed remote control again.');
  } else if (msg.t === 'bye') {
    finish('The other person ended the session.', false);
  }
}

function startStats(c) {
  clearInterval(c.statsTimer);
  const tick = async () => {
    if (conn !== c || !c.peer) return;
    try {
      const s = await readStats(c.peer.pc);
      const parts = [];
      if (s.width && s.height) parts.push(`${s.width}×${s.height}`);
      if (s.fps != null) parts.push(`${s.fps} fps`);
      if (s.rttMs != null) parts.push(`${s.rttMs} ms`);
      if (s.route) parts.push(s.route);
      el.stats.textContent = parts.join(' · ');
    } catch {
      /* stats are best-effort */
    }
  };
  tick();
  c.statsTimer = setInterval(tick, 2000);
}

/** Close one connection's network resources. Safe to call more than once. */
function closeConnection(c) {
  c.ended = true;
  clearInterval(c.statsTimer);
  if (c.peer) c.peer.close();
  c.sig.close();
}

/** Tear down the current connection. With a message, show it; otherwise go home. */
function finish(message, isError = false) {
  const c = conn;
  if (!c) return;
  releaseAll();
  closeConnection(c);
  conn = null;
  el.video.srcObject = null;
  exitFullscreen();
  if (el.typeDialog.open) el.typeDialog.close();
  el.kbdInput.blur();
  if (message) {
    setOverlay({ title: isError ? "Couldn't connect" : 'Session ended', text: message, button: 'Back' });
  } else {
    leaveSession();
  }
}

function disconnect() {
  const c = conn;
  if (!c) return leaveSession();
  try {
    if (c.dc && c.dc.readyState === 'open') c.dc.send(JSON.stringify({ t: 'bye' }));
  } catch {
    /* ignore */
  }
  if (c.sid) c.sig.send({ type: 'end', sid: c.sid });
  c.ended = true;
  // Give the "bye" a moment to leave before closing everything, but only
  // tear down this connection (the user may already have started another).
  el.session.hidden = true;
  setTimeout(() => {
    if (conn === c) finish(null);
    else closeConnection(c);
  }, 120);
}

el.disconnectBtn.addEventListener('click', disconnect);

// Android phones: Back / Home / Recent apps buttons.
el.androidNav.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-nav]');
  if (btn) sendCtl({ t: 'nav', a: btn.dataset.nav });
});
el.overlayBtn.addEventListener('click', () => {
  if (conn) disconnect();
  else leaveSession();
});

window.addEventListener('beforeunload', () => {
  if (conn && conn.dc && conn.dc.readyState === 'open') conn.dc.send(JSON.stringify({ t: 'bye' }));
});

// ---------------------------------------------------------------------------
// Input: shared helpers
// ---------------------------------------------------------------------------

const input = {
  pendingMove: null,
  wheel: { dx: 0, dy: 0 },
  buttons: new Set(),
  keys: new Map(), // original KeyboardEvent.code -> code sent to the host
  last: { x: 0.5, y: 0.5 },
  raf: 0,
};

function canControl() {
  return !!(conn && conn.control && conn.dc && conn.dc.readyState === 'open');
}

function sendCtl(msg) {
  if (!canControl()) return;
  try {
    conn.dc.send(JSON.stringify(msg));
  } catch {
    /* channel closing */
  }
}

/** Convert a client point to 0..1 coordinates on the remote screen. */
function toRemote(clientX, clientY, clamp = false) {
  const v = el.video;
  const vw = v.videoWidth;
  const vh = v.videoHeight;
  if (!vw || !vh) return null;
  const r = v.getBoundingClientRect();
  const scale = Math.min(r.width / vw, r.height / vh);
  const dw = vw * scale;
  const dh = vh * scale;
  const left = r.left + (r.width - dw) / 2;
  const top = r.top + (r.height - dh) / 2;
  let x = (clientX - left) / dw;
  let y = (clientY - top) / dh;
  if (clamp) {
    x = Math.min(1, Math.max(0, x));
    y = Math.min(1, Math.max(0, y));
  } else if (x < 0 || x > 1 || y < 0 || y > 1) {
    return null;
  }
  const p = { x: Math.round(x * 10000) / 10000, y: Math.round(y * 10000) / 10000 };
  input.last = p;
  return p;
}

function schedule() {
  if (!input.raf) input.raf = requestAnimationFrame(flush);
}

function flush() {
  if (input.raf) cancelAnimationFrame(input.raf);
  input.raf = 0;
  if (input.pendingMove) {
    sendCtl({ t: 'mm', ...input.pendingMove });
    input.pendingMove = null;
  }
  const dx = Math.trunc(input.wheel.dx);
  const dy = Math.trunc(input.wheel.dy);
  if (dx || dy) {
    sendCtl({ t: 'wh', dx, dy });
    input.wheel.dx -= dx;
    input.wheel.dy -= dy;
  }
}

function releaseAll() {
  if (!conn) return;
  for (const code of input.keys.values()) sendCtl({ t: 'ku', code });
  for (const b of input.buttons) sendCtl({ t: 'mu', b, ...input.last });
  input.keys.clear();
  input.buttons.clear();
  sendCtl({ t: 'rel' });
}

window.addEventListener('blur', releaseAll);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) releaseAll();
});

// ---------------------------------------------------------------------------
// Mouse / pen
// ---------------------------------------------------------------------------

el.stage.addEventListener('pointermove', (e) => {
  if (e.pointerType === 'touch' || !canControl()) return;
  const p = toRemote(e.clientX, e.clientY, input.buttons.size > 0);
  if (!p) return;
  input.pendingMove = p;
  schedule();
});

el.stage.addEventListener('pointerdown', (e) => {
  if (e.pointerType === 'touch') return;
  e.preventDefault();
  el.stage.focus({ preventScroll: true });
  if (!canControl() || e.button > 2) return;
  const p = toRemote(e.clientX, e.clientY);
  if (!p) return;
  input.pendingMove = p;
  flush();
  sendCtl({ t: 'md', b: e.button, ...p });
  input.buttons.add(e.button);
  try {
    el.stage.setPointerCapture(e.pointerId);
  } catch {
    /* ignore */
  }
});

el.stage.addEventListener('pointerup', (e) => {
  if (e.pointerType === 'touch' || !input.buttons.has(e.button)) return;
  const p = toRemote(e.clientX, e.clientY, true) || input.last;
  input.pendingMove = p;
  flush();
  sendCtl({ t: 'mu', b: e.button, ...p });
  input.buttons.delete(e.button);
});

el.stage.addEventListener('contextmenu', (e) => e.preventDefault());

el.stage.addEventListener(
  'wheel',
  (e) => {
    e.preventDefault();
    if (!canControl()) return;
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? el.stage.clientHeight : 1;
    input.wheel.dx += e.deltaX * unit;
    input.wheel.dy += e.deltaY * unit;
    schedule();
  },
  { passive: false },
);

// ---------------------------------------------------------------------------
// Touch: tap = click, drag = drag, long-press = right click,
// two-finger drag = scroll
// ---------------------------------------------------------------------------

const TAP_SLOP = 10;
const LONG_PRESS_MS = 550;
let touch = null;

function midpoint(touches) {
  return { x: (touches[0].clientX + touches[1].clientX) / 2, y: (touches[0].clientY + touches[1].clientY) / 2 };
}

function onLongPress() {
  if (!touch || touch.mode !== 'one' || touch.moved || !touch.p) return;
  touch.long = true;
  sendCtl({ t: 'md', b: 2, ...touch.p });
  sendCtl({ t: 'mu', b: 2, ...touch.p });
  if (navigator.vibrate) navigator.vibrate(15);
}

el.stage.addEventListener(
  'touchstart',
  (e) => {
    e.preventDefault();
    if (!canControl()) return;
    if (e.touches.length === 1) {
      const t = e.touches[0];
      const p = toRemote(t.clientX, t.clientY);
      touch = { mode: 'one', sx: t.clientX, sy: t.clientY, p, last: p, moved: false, dragging: false, long: false, timer: 0 };
      if (p) {
        sendCtl({ t: 'mm', ...p });
        touch.timer = setTimeout(onLongPress, LONG_PRESS_MS);
      }
    } else if (e.touches.length === 2) {
      if (touch && touch.mode === 'one') {
        clearTimeout(touch.timer);
        if (touch.dragging) sendCtl({ t: 'mu', b: 0, ...touch.last });
      }
      const m = midpoint(e.touches);
      touch = { mode: 'two', lx: m.x, ly: m.y };
    }
  },
  { passive: false },
);

el.stage.addEventListener(
  'touchmove',
  (e) => {
    e.preventDefault();
    if (!touch || !canControl()) return;
    if (touch.mode === 'two' && e.touches.length >= 2) {
      const m = midpoint(e.touches);
      input.wheel.dx += (touch.lx - m.x) * 2;
      input.wheel.dy += (touch.ly - m.y) * 2;
      touch.lx = m.x;
      touch.ly = m.y;
      schedule();
      return;
    }
    if (touch.mode !== 'one' || !touch.p) return;
    const t = e.touches[0];
    if (!touch.moved && Math.hypot(t.clientX - touch.sx, t.clientY - touch.sy) > TAP_SLOP) {
      touch.moved = true;
      clearTimeout(touch.timer);
      if (!touch.long) {
        touch.dragging = true;
        sendCtl({ t: 'md', b: 0, ...touch.p });
      }
    }
    if (touch.dragging) {
      const p = toRemote(t.clientX, t.clientY, true);
      if (p) {
        touch.last = p;
        input.pendingMove = p;
        schedule();
      }
    }
  },
  { passive: false },
);

function onTouchEnd(e) {
  e.preventDefault();
  if (!touch) return;
  if (touch.mode === 'one') {
    clearTimeout(touch.timer);
    if (touch.dragging) {
      flush();
      sendCtl({ t: 'mu', b: 0, ...touch.last });
    } else if (e.type === 'touchend' && !touch.long && !touch.moved && touch.p) {
      sendCtl({ t: 'md', b: 0, ...touch.p });
      sendCtl({ t: 'mu', b: 0, ...touch.p });
    }
    touch = null;
  } else if (e.touches.length === 0) {
    touch = null;
  }
}

el.stage.addEventListener('touchend', onTouchEnd, { passive: false });
el.stage.addEventListener('touchcancel', onTouchEnd, { passive: false });

// ---------------------------------------------------------------------------
// Keyboard
// ---------------------------------------------------------------------------

/** Swap Cmd and Ctrl between Apple and non-Apple machines so shortcuts like copy/paste feel native. */
function mapCode(code) {
  if (!code) return null;
  const localApple = PLATFORM === 'mac' || PLATFORM === 'ios';
  const remoteApple = conn && conn.remotePlatform === 'mac';
  if (conn && conn.remotePlatform && localApple !== remoteApple) {
    const swap = { MetaLeft: 'ControlLeft', MetaRight: 'ControlRight', ControlLeft: 'MetaLeft', ControlRight: 'MetaRight' };
    if (swap[code]) return swap[code];
  }
  return code;
}

function isTypingTarget(target) {
  return target === el.typeText;
}

/** Keys that the on-screen keyboard field handles itself via beforeinput. */
function handledByKbdInput(e) {
  return e.isComposing || e.key === 'Unidentified' || e.key === 'Process' || e.key.length === 1 || e.key === 'Backspace' || e.key === 'Enter';
}

window.addEventListener(
  'keydown',
  (e) => {
    if (!conn || el.session.hidden || el.typeDialog.open || isTypingTarget(e.target)) return;
    if (e.target === el.kbdInput && handledByKbdInput(e)) return;
    if (!canControl() || !e.code) return;
    e.preventDefault();
    const code = input.keys.get(e.code) || mapCode(e.code);
    input.keys.set(e.code, code);
    sendCtl({ t: 'kd', code });
  },
  true,
);

window.addEventListener(
  'keyup',
  (e) => {
    if (!conn || !input.keys.has(e.code)) return;
    e.preventDefault();
    const code = input.keys.get(e.code);
    input.keys.delete(e.code);
    sendCtl({ t: 'ku', code });
  },
  true,
);

// On-screen keyboard for phones/tablets. A hidden textarea receives the
// virtual keyboard's input; we forward it as text or key taps.
const SENTINEL = '  ';
let composing = false;

function resetKbdInput() {
  el.kbdInput.value = SENTINEL;
  try {
    el.kbdInput.setSelectionRange(SENTINEL.length, SENTINEL.length);
  } catch {
    /* not focusable yet */
  }
}

function tapKey(code) {
  sendCtl({ t: 'kd', code });
  sendCtl({ t: 'ku', code });
}

function sendText(text) {
  if (text) sendCtl({ t: 'tx', s: String(text).slice(0, 5000) });
}

el.kbdBtn.addEventListener('click', () => {
  resetKbdInput();
  el.kbdInput.focus();
});

el.kbdInput.addEventListener('beforeinput', (e) => {
  switch (e.inputType) {
    case 'insertText':
      sendText(e.data);
      e.preventDefault();
      break;
    case 'insertLineBreak':
    case 'insertParagraph':
      tapKey('Enter');
      e.preventDefault();
      break;
    case 'deleteContentBackward':
      if (!composing) tapKey('Backspace');
      if (!composing) e.preventDefault();
      break;
    case 'deleteContentForward':
      tapKey('Delete');
      e.preventDefault();
      break;
    case 'insertFromPaste':
      sendText(e.data || (e.dataTransfer && e.dataTransfer.getData('text/plain')));
      e.preventDefault();
      break;
    default:
      break;
  }
});

el.kbdInput.addEventListener('compositionstart', () => {
  composing = true;
});
el.kbdInput.addEventListener('compositionend', (e) => {
  composing = false;
  sendText(e.data);
  resetKbdInput();
});
el.kbdInput.addEventListener('input', () => {
  if (!composing) resetKbdInput();
});

// "Type text" dialog: paste longer text and have it typed remotely.
el.typeBtn.addEventListener('click', () => {
  el.typeText.value = '';
  el.typeDialog.showModal();
});
el.typeDialog.addEventListener('close', () => {
  if (el.typeDialog.returnValue === 'send' && el.typeText.value) {
    sendText(el.typeText.value);
    toast('Text sent.');
  }
  el.typeDialog.returnValue = '';
  el.stage.focus({ preventScroll: true });
});

// ---------------------------------------------------------------------------
// Full screen (+ keyboard lock so shortcuts reach the remote side)
// ---------------------------------------------------------------------------

function isFullscreen() {
  return !!(document.fullscreenElement || document.webkitFullscreenElement);
}

function exitFullscreen() {
  if (!isFullscreen()) return;
  const result = (document.exitFullscreen || document.webkitExitFullscreen).call(document);
  if (result && result.catch) result.catch(() => {});
}

el.fsBtn.addEventListener('click', async () => {
  if (isFullscreen()) return exitFullscreen();
  const req = el.session.requestFullscreen || el.session.webkitRequestFullscreen;
  try {
    await req.call(el.session);
    if (navigator.keyboard && navigator.keyboard.lock) await navigator.keyboard.lock().catch(() => {});
  } catch {
    /* fullscreen refused */
  }
  el.stage.focus({ preventScroll: true });
});

function onFullscreenChange() {
  el.fsBtn.querySelector('.lg').textContent = isFullscreen() ? 'Exit full screen' : 'Full screen';
  el.fsBtn.querySelector('.sm').textContent = isFullscreen() ? 'Exit' : 'Full';
  el.fsBtn.setAttribute('aria-pressed', String(isFullscreen()));
  if (!isFullscreen() && navigator.keyboard && navigator.keyboard.unlock) navigator.keyboard.unlock();
}
document.addEventListener('fullscreenchange', onFullscreenChange);
document.addEventListener('webkitfullscreenchange', onFullscreenChange);

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

// Point the main Download button at the right installer for this computer.
async function setupDownloadButton() {
  // Served through our own server: some networks block GitHub's download host.
  const base = 'download/';
  const btn = $('#dl-primary');
  const set = (file, label) => {
    btn.href = base + file;
    btn.querySelector('.dl-label').textContent = label; // keeps the icon
  };
  if (PLATFORM === 'windows') set('AnySystem-Agent-Setup.exe', 'Download for Windows');
  else if (PLATFORM === 'linux') set('AnySystem-Agent-linux.AppImage', 'Download for Linux');
  else if (PLATFORM === 'android') set('AnySystem-Android.apk', 'Download for Android');
  else if (PLATFORM === 'mac') {
    // Browsers report Intel even on Apple-chip Macs; ask Chromium for the real
    // architecture when possible, otherwise assume Apple chip (all Macs since 2020).
    let intel = false;
    try {
      const ua = navigator.userAgentData && (await navigator.userAgentData.getHighEntropyValues(['architecture']));
      intel = !!ua && ua.architecture === 'x86';
    } catch {
      /* not available (Safari/Firefox) */
    }
    if (intel) set('AnySystem-Agent-mac-x64.dmg', 'Download for Mac (Intel)');
    else set('AnySystem-Agent-mac-arm64.dmg', 'Download for Mac (Apple chip)');
    // The Terminal installer avoids macOS's "Apple could not verify" block for
    // unsigned apps (it also picks the right chip by itself).
    const cmd = `curl -fsSL ${location.origin}/install-mac.sh | bash`;
    $('#mac-install-cmd').textContent = cmd;
    $('#mac-install-copy').addEventListener('click', async () => {
      if (await copyText(cmd)) toast('Copied. Paste it into Terminal and press Return.');
    });
    $('#mac-install').hidden = false;
  } else {
    // iPhone/iPad can't be controlled; keep the version list visible.
    btn.hidden = true;
    $('#dl-phone-note').hidden = false;
  }
}
setupDownloadButton();

if (!(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia)) {
  // Phones/tablets can't share their screen from a browser: don't offer it.
  $('#share-link').hidden = true;
  $('#share-unsupported').hidden = false;
}

el.viewerName.value = store.get(KEYS.name, '') || '';
const hashId = new URLSearchParams(location.hash.slice(1)).get('id') || new URLSearchParams(location.search).get('id');
if (hashId && /^\d{9}$/.test(hashId)) {
  el.remoteId.value = formatId(hashId);
  el.remotePassword.focus();
}
renderRecent();

if (IN_APP) {
  // The app already covers sharing this device; drop the website extras.
  document.body.classList.add('in-app');
  $('#share-card').hidden = true;
  el.hero.hidden = true;
  IN_APP.launch().then((l) => {
    if (!l) return;
    serverUrl = l.server;
    el.remoteId.value = formatId(l.id);
    connect(l.id, l.password, el.viewerName.value.trim());
  });
}
