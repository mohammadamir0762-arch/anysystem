// "Share this device" side. Runs in two places:
//  - a normal browser tab  -> view-only screen sharing (no install needed)
//  - the AnySystem desktop agent (Electron) -> window.agent is present and
//    remote mouse/keyboard input is applied to this computer.

import { Signal, defaultServerUrl } from './signal.js';
import { Peer } from './rtc.js';
import {
  $, formatId, normalizeId, randomPassword, randomToken, store, sessionStore, copyText, formatDuration, localPlatform, platformFromNode,
} from './util.js';

const agent = window.agent || null;
const KEYS = {
  id: 'anysystem.host.id',
  token: 'anysystem.host.token',
  password: 'anysystem.host.password',
  server: 'anysystem.agent.server',
};

let config = { defaultServer: defaultServerUrl(), platform: localPlatform() };
if (agent) {
  const c = await agent.getConfig();
  config = { defaultServer: c.defaultServer, platform: platformFromNode(c.platform) };
}

const state = {
  id: null,
  password: sessionStore.get(KEYS.password) || randomPassword(),
  iceServers: [],
  signal: null,
  serverState: 'connecting',
  pending: null, // { sid, name, cancelled }
  session: null, // { sid, name, peer, dc, stream, startedAt, rtcState }
  allowControl: true,
};
sessionStore.set(KEYS.password, state.password);

const el = {
  modeBadge: $('#mode-badge'),
  modeNote: $('#mode-note'),
  unsupported: $('#unsupported-card'),
  idCard: $('#id-card'),
  serverDot: $('#server-dot'),
  serverStatus: $('#server-status'),
  myId: $('#my-id'),
  myPassword: $('#my-password'),
  activeCard: $('#active-card'),
  activeName: $('#active-name'),
  activeTimer: $('#active-timer'),
  activeState: $('#active-state'),
  controlRow: $('#control-row'),
  allowControl: $('#allow-control'),
  requestDialog: $('#request-dialog'),
  requestName: $('#request-name'),
  requestDetail: $('#request-detail'),
  settingsCard: $('#settings-card'),
  settingsForm: $('#settings-form'),
  settingsMsg: $('#settings-msg'),
  serverUrl: $('#server-url'),
  permCard: $('#perm-card'),
  toast: $('#toast'),
};

// ---------------------------------------------------------------------------
// UI helpers
// ---------------------------------------------------------------------------

let toastTimer = null;
function toast(text) {
  el.toast.textContent = text;
  el.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.toast.hidden = true;
  }, 3500);
}

function serverHttpUrl() {
  if (!agent) return location.origin;
  try {
    const u = new URL(store.get(KEYS.server, config.defaultServer));
    u.protocol = u.protocol === 'wss:' ? 'https:' : 'http:';
    u.pathname = '/';
    return u.origin;
  } catch {
    return '';
  }
}

function render() {
  const s = state.serverState;
  el.serverDot.className = 'dot ' + (s === 'ready' ? 'ok' : s === 'offline' || s === 'replaced' ? 'bad' : 'wait');
  el.serverStatus.textContent = {
    connecting: 'Connecting to server…',
    ready: 'Ready for connections',
    offline: 'Server unreachable, retrying…',
    replaced: 'Sharing moved to another window. Reload this page to use it here.',
  }[s];
  el.myId.textContent = state.id ? formatId(state.id) : '— — —';
  el.myPassword.textContent = state.password;

  const sess = state.session;
  el.activeCard.hidden = !sess;
  if (sess) {
    el.activeName.textContent = sess.name;
    el.activeState.textContent = sess.rtcState === 'connected' ? 'connected' : sess.rtcState === 'disconnected' ? 'reconnecting…' : 'connecting…';
  }
  el.controlRow.hidden = !agent;
  el.allowControl.checked = state.allowControl;
}

setInterval(() => {
  if (state.session) el.activeTimer.textContent = formatDuration(Date.now() - state.session.startedAt);
}, 1000);

// ---------------------------------------------------------------------------
// Signaling
// ---------------------------------------------------------------------------

function respond(sid, accepted, reason) {
  state.signal.send({ type: 'connect-response', sid, accepted, reason });
}

function startSignal() {
  if (state.signal) state.signal.close();
  const url = agent ? store.get(KEYS.server, config.defaultServer) : defaultServerUrl();
  const sig = new Signal(url, { reconnect: true });
  state.signal = sig;

  sig.on('status', ({ state: s }) => {
    if (s === 'open') return; // wait for 'host-registered' before saying ready
    state.serverState = s === 'connecting' ? (state.serverState === 'offline' ? 'offline' : 'connecting') : 'offline';
    if (state.pending) {
      // The request can't be answered without the server; drop it.
      el.requestDialog.close();
      state.pending.cancelled = true;
      state.pending = null;
    }
    render();
  });

  sig.on('hello', (m) => {
    state.iceServers = Array.isArray(m.iceServers) ? m.iceServers : [];
    let token = store.get(KEYS.token);
    if (!token) {
      token = randomToken();
      store.set(KEYS.token, token);
    }
    sig.send({ type: 'host-register', preferredId: store.get(KEYS.id), token });
  });

  sig.on('host-registered', (m) => {
    state.id = m.id;
    store.set(KEYS.id, m.id);
    store.set(KEYS.token, m.token);
    state.serverState = 'ready';
    render();
  });

  sig.on('replaced', () => {
    // This ID was claimed by another window/tab of the same device.
    sig.close();
    state.id = null;
    state.serverState = 'replaced';
    render();
  });

  sig.on('connect-request', onConnectRequest);

  sig.on('signal', (m) => {
    const sess = state.session;
    if (!sess || m.sid !== sess.sid) return;
    sess.peer.handleSignal(m.data).catch((err) => console.error('[host] signal error', err));
  });

  sig.on('session-ended', (m) => {
    if (state.pending && state.pending.sid === m.sid) {
      state.pending.cancelled = true;
      state.pending = null;
      el.requestDialog.close();
      toast(m.reason === 'timeout' ? 'Connection request expired.' : 'The request was cancelled.');
      return;
    }
    const sess = state.session;
    if (!sess || sess.sid !== m.sid) return;
    // If only the other side's signaling socket dropped, the direct
    // peer-to-peer link may still be fine; keep going in that case.
    if (m.reason === 'peer-disconnected' && sess.rtcState === 'connected') return;
    endSession('The other side ended the session.', false);
  });

  sig.connect();
}

function onConnectRequest(m) {
  if (typeof m.password !== 'string' || m.password !== state.password) {
    respond(m.sid, false, 'bad-password');
    return;
  }
  if (state.session || state.pending) {
    respond(m.sid, false, 'busy');
    return;
  }
  // Fresh STUN/TURN settings for this session (TURN passwords expire).
  const iceServers = Array.isArray(m.iceServers) && m.iceServers.length ? m.iceServers : state.iceServers;
  state.pending = { sid: m.sid, name: m.name || 'Someone', iceServers, cancelled: false };
  el.requestName.textContent = state.pending.name;
  el.requestDetail.textContent = agent
    ? 'If you accept, they will see your screen and can use your mouse and keyboard. You can switch control off or end the session at any time.'
    : 'If you accept, your browser will ask which screen or window to share. They can see it but cannot control anything.';
  if (!el.requestDialog.open) el.requestDialog.showModal();
  if (agent) agent.attention();
}

el.requestDialog.addEventListener('close', () => {
  const pending = state.pending;
  if (!pending) return;
  if (el.requestDialog.returnValue === 'accept') {
    acceptRequest(pending);
  } else {
    state.pending = null;
    respond(pending.sid, false, 'declined');
  }
  el.requestDialog.returnValue = '';
});

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

async function acceptRequest(pending) {
  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 30, max: 30 }, width: { max: 2560 }, height: { max: 1600 } },
      audio: false,
    });
  } catch (err) {
    console.warn('[host] getDisplayMedia failed', err);
    if (state.pending === pending) {
      state.pending = null;
      respond(pending.sid, false, 'declined');
    }
    toast(agent ? 'Could not capture the screen. Check the Screen Recording permission.' : 'Screen sharing was cancelled.');
    return;
  }
  if (pending.cancelled || state.pending !== pending) {
    stream.getTracks().forEach((t) => t.stop());
    return;
  }
  state.pending = null;
  respond(pending.sid, true);
  startSession(pending, stream);
}

async function startSession({ sid, name, iceServers }, stream) {
  const peer = new Peer(iceServers || state.iceServers, (data) => state.signal.send({ type: 'signal', sid, data }));
  const track = stream.getVideoTracks()[0];
  if ('contentHint' in track) track.contentHint = 'detail';
  const sender = peer.pc.addTrack(track, stream);
  const dc = peer.pc.createDataChannel('control', { ordered: true });

  const sess = { sid, name, peer, dc, stream, startedAt: Date.now(), rtcState: 'new' };
  state.session = sess;
  state.allowControl = true;

  track.addEventListener('ended', () => {
    if (state.session === sess) endSession('Screen sharing stopped.');
  });

  dc.onopen = () => sendInfo();
  dc.onmessage = (ev) => onControlMessage(ev.data);

  peer.pc.onconnectionstatechange = () => {
    if (state.session !== sess) return;
    const s = peer.pc.connectionState;
    sess.rtcState = s;
    if (s === 'connected') tuneSender(sender);
    if (s === 'failed') endSession('Connection failed. A TURN server may be needed for this network (see README).');
    render();
  };

  if (agent) agent.setSession(true);
  render();
  el.activeTimer.textContent = '0:00';

  try {
    await peer.createOffer();
  } catch (err) {
    console.error('[host] offer failed', err);
    endSession('Could not start the session.');
  }
}

async function tuneSender(sender) {
  try {
    const params = sender.getParameters();
    if (!params.encodings || !params.encodings.length) params.encodings = [{}];
    params.encodings[0].maxBitrate = 8_000_000;
    params.encodings[0].maxFramerate = 30;
    params.degradationPreference = 'maintain-resolution';
    await sender.setParameters(params);
  } catch (err) {
    console.warn('[host] could not tune encoder', err);
  }
}

function sendInfo() {
  const sess = state.session;
  if (!sess || sess.dc.readyState !== 'open') return;
  sess.dc.send(JSON.stringify({ t: 'info', control: !!agent && state.allowControl, agent: !!agent, platform: config.platform }));
}

function onControlMessage(data) {
  if (typeof data !== 'string' || data.length > 20000) return;
  let msg;
  try {
    msg = JSON.parse(data);
  } catch {
    return;
  }
  if (!msg || typeof msg !== 'object') return;
  if (msg.t === 'bye') {
    endSession('The other side ended the session.', false);
    return;
  }
  if (agent && state.allowControl) agent.input(msg);
}

function endSession(message, notify = true) {
  const sess = state.session;
  if (!sess) return;
  state.session = null;
  if (notify) {
    try {
      if (sess.dc.readyState === 'open') sess.dc.send(JSON.stringify({ t: 'bye' }));
    } catch {
      /* ignore */
    }
    state.signal.send({ type: 'end', sid: sess.sid });
  }
  sess.stream.getTracks().forEach((t) => t.stop());
  setTimeout(() => sess.peer.close(), 250); // let the "bye" flush first
  if (agent) agent.setSession(false);
  render();
  if (message) toast(message);
}

// ---------------------------------------------------------------------------
// Controls
// ---------------------------------------------------------------------------

$('#end-session').addEventListener('click', () => endSession('Session ended.'));

el.allowControl.addEventListener('change', () => {
  state.allowControl = el.allowControl.checked;
  if (!state.allowControl && agent) agent.input({ t: 'rel' });
  sendInfo();
  toast(state.allowControl ? 'Remote control allowed.' : 'Remote control off. They can still see your screen.');
});

$('#copy-id').addEventListener('click', async () => {
  if (state.id && (await copyText(formatId(state.id)))) toast('ID copied.');
});

$('#copy-password').addEventListener('click', async () => {
  if (await copyText(state.password)) toast('Password copied.');
});

$('#new-password').addEventListener('click', () => {
  state.password = randomPassword();
  sessionStore.set(KEYS.password, state.password);
  render();
  toast('New password generated. The old one no longer works.');
});

$('#copy-invite').addEventListener('click', async () => {
  if (!state.id) return;
  const base = serverHttpUrl();
  const link = base ? `\n${base}/#id=${state.id}` : '';
  const text = `Connect to my computer with AnySystem.\nID: ${formatId(state.id)}\nPassword: ${state.password}${link}`;
  if (await copyText(text)) toast('Invite copied. Send it only to someone you trust.');
});

// ---------------------------------------------------------------------------
// Agent-only: settings & macOS permissions
// ---------------------------------------------------------------------------

export function normalizeServerUrl(input) {
  let u = String(input || '').trim();
  if (!u) throw new Error('Enter a server address.');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) {
    const local = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(u);
    u = (local ? 'ws://' : 'wss://') + u;
  }
  const url = new URL(u);
  if (url.protocol === 'http:') url.protocol = 'ws:';
  if (url.protocol === 'https:') url.protocol = 'wss:';
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') throw new Error('Use a ws://, wss://, http:// or https:// address.');
  if (url.pathname === '/' || url.pathname === '') url.pathname = '/ws';
  return url.toString();
}

function setupAgentUi() {
  el.modeBadge.textContent = 'Full control';
  el.modeBadge.classList.add('full');
  el.settingsCard.hidden = false;
  el.serverUrl.value = store.get(KEYS.server, config.defaultServer);
  $('#brand-link').removeAttribute('href');

  el.settingsForm.addEventListener('submit', (ev) => {
    ev.preventDefault();
    let url;
    try {
      url = normalizeServerUrl(el.serverUrl.value);
    } catch (err) {
      el.settingsMsg.textContent = err.message;
      return;
    }
    if (state.session) {
      el.settingsMsg.textContent = 'End the current session first.';
      return;
    }
    store.set(KEYS.server, url);
    el.serverUrl.value = url;
    el.settingsMsg.textContent = 'Saved. Reconnecting…';
    state.id = null;
    state.serverState = 'connecting';
    render();
    startSignal();
  });

  setupRemoteCard();

  $('#perm-screen-btn').addEventListener('click', () => agent.openPermissionSettings('screen'));
  $('#perm-access-btn').addEventListener('click', () => agent.openPermissionSettings('accessibility'));

  const checkPermissions = async () => {
    const p = await agent.permissions();
    const screenOk = p.screen === 'granted';
    const accessOk = p.accessibility === true;
    $('#perm-screen-dot').className = 'dot ' + (screenOk ? 'ok' : 'bad');
    $('#perm-access-dot').className = 'dot ' + (accessOk ? 'ok' : 'bad');
    $('#perm-screen-btn').hidden = screenOk;
    $('#perm-access-btn').hidden = accessOk;
    el.permCard.hidden = screenOk && accessOk;
  };
  checkPermissions();
  setInterval(checkPermissions, 3000);
}

/** "Control another device": opens a viewer window connected to that ID. */
function setupRemoteCard() {
  const card = $('#remote-card');
  const idInput = $('#remote-id');
  const passInput = $('#remote-password');
  const error = $('#remote-error');
  const showError = (text) => {
    error.textContent = text;
    error.hidden = !text;
  };
  card.hidden = false;

  idInput.addEventListener('input', () => {
    idInput.value = formatId(normalizeId(idInput.value).slice(0, 9));
  });

  $('#remote-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const id = normalizeId(idInput.value);
    if (id.length !== 9) return showError('IDs have 9 digits.');
    if (id === state.id) return showError("That's this device's own ID. Enter the other device's ID.");
    const password = passInput.value.trim();
    if (!password) return showError('Enter the password.');
    showError('');
    try {
      await agent.openViewer({ id, password, server: store.get(KEYS.server, config.defaultServer) });
      passInput.value = '';
    } catch {
      showError("Couldn't open the connection window.");
    }
  });
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

if (agent) {
  setupAgentUi();
} else {
  el.modeNote.textContent =
    "View only: they can see what you share but can't control it. For full control, install the AnySystem agent. You'll be asked to accept every connection.";
}

if (!agent && !(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia)) {
  el.unsupported.hidden = false;
  el.idCard.hidden = true;
  el.modeBadge.hidden = true;
  $('#android-app-note').hidden = localPlatform() !== 'android';
} else {
  render();
  startSignal();
}

window.addEventListener('beforeunload', () => {
  if (state.session) endSession(null);
});
