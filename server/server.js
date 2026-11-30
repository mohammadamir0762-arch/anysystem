'use strict';

/**
 * AnySystem signaling server.
 *
 * - Serves the web app in ../web over HTTP(S).
 * - Runs a WebSocket endpoint at /ws that pairs a "viewer" with a "host"
 *   by 9-digit ID and relays WebRTC offers/answers/ICE candidates.
 *
 * The screen video and the mouse/keyboard events never pass through this
 * server: they go peer-to-peer over WebRTC (encrypted with DTLS-SRTP).
 * The host checks the session password itself and must click "Accept".
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');
const { WebSocketServer } = require('ws');

const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.HOST || '0.0.0.0';
const WEB_DIR = path.resolve(process.env.WEB_DIR || path.join(__dirname, '..', 'web'));
const TRUST_PROXY = process.env.TRUST_PROXY === '1';

const REQUEST_TIMEOUT_MS = 90 * 1000; // host must answer a connect request within this
const ID_RESERVATION_MS = 7 * 24 * 3600 * 1000; // an offline host keeps its ID this long
const MAX_CONNECTS_PER_MIN = 10; // per IP
const MAX_BAD_PASSWORDS = 5; // per IP, within FAILURE_WINDOW_MS
const FAILURE_WINDOW_MS = 15 * 60 * 1000;
const BLOCK_MS = 15 * 60 * 1000;

// ---------------------------------------------------------------------------
// ICE (STUN/TURN) configuration handed to every client
// ---------------------------------------------------------------------------
//
// Clients get it in "hello", and the host gets a fresh copy with every
// "connect-request" (hosts stay connected for days; TURN passwords expire).

function splitList(value) {
  return (value || '').split(',').map((s) => s.trim()).filter(Boolean);
}

/** An env var without stray spaces/newlines (easy to paste into a dashboard by accident). */
function env(name) {
  return (process.env[name] || '').trim();
}

// Hosted TURN relays. The server fetches relay passwords from the provider's
// API and hands them out; the API key/token itself never leaves the server.
//  - Metered Open Relay (free 20 GB/month, no card, hard cap): METERED_TURN_URL =
//    https://<your-app>.metered.live/api/v1/turn/credentials?apiKey=<key>
//  - Cloudflare Realtime TURN (free 1,000 GB/month, needs a card on file):
//    CLOUDFLARE_TURN_KEY_ID + CLOUDFLARE_TURN_API_TOKEN (passwords expire in 24 h)
const TURN_API_TTL_S = 24 * 3600; // Cloudflare: how long handed-out passwords work
const TURN_API_CACHE_MS = 10 * 60 * 1000; // reuse a fetched set this long
const TURN_API_RETRY_MS = 30 * 1000; // after a failed fetch, wait this long
let turnCache = { key: '', list: null, until: 0, pending: null };

/** Which hosted TURN provider is configured, and how to ask it for passwords. */
function turnApi() {
  const cfKeyId = env('CLOUDFLARE_TURN_KEY_ID');
  const cfToken = env('CLOUDFLARE_TURN_API_TOKEN');
  if (cfKeyId && cfToken) {
    const base = process.env.CLOUDFLARE_TURN_API_BASE || 'https://rtc.live.cloudflare.com';
    return {
      name: 'Cloudflare',
      url: `${base}/v1/turn/keys/${encodeURIComponent(cfKeyId)}/credentials/generate-ice-servers`,
      init: {
        method: 'POST',
        headers: { authorization: `Bearer ${cfToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ ttl: TURN_API_TTL_S }),
      },
    };
  }
  const metered = env('METERED_TURN_URL');
  if (metered) return { name: 'Metered', url: metered, init: { method: 'GET' } };
  return null;
}

async function hostedIceServers() {
  const api = turnApi();
  if (!api) return [];
  if (turnCache.key === api.url) {
    if (Date.now() < turnCache.until) return turnCache.list || [];
    if (turnCache.pending) return turnCache.pending;
  }
  const key = api.url;
  turnCache = { key, list: null, until: 0, pending: null };
  turnCache.pending = (async () => {
    try {
      const res = await fetch(api.url, { ...api.init, signal: AbortSignal.timeout(5000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      // Metered returns a plain array, Cloudflare {iceServers: [...]}.
      const raw = Array.isArray(data) ? data : [].concat(data && data.iceServers);
      const list = [];
      for (const s of raw) {
        if (!s || !s.urls) continue;
        // Browsers time out on port 53, so drop those URLs.
        const urls = [].concat(s.urls).filter((u) => typeof u === 'string' && !/:53(\?|$)/.test(u));
        if (!urls.length) continue;
        list.push(s.username ? { urls, username: s.username, credential: s.credential } : { urls });
      }
      if (!list.some((s) => s.username)) throw new Error('no TURN servers in the response');
      turnCache = { key, list, until: Date.now() + TURN_API_CACHE_MS, pending: null };
      return list;
    } catch (err) {
      console.error(`[turn] ${api.name} TURN credentials failed:`, err.message);
      turnCache = { key, list: null, until: Date.now() + TURN_API_RETRY_MS, pending: null };
      return [];
    }
  })();
  return turnCache.pending;
}

async function iceServers() {
  return [...staticIceServers(), ...(await hostedIceServers())];
}

/**
 * TURN_URLS entries may be full URLs ("turn:host:3478?transport=tcp") or just
 * "host:port" as providers show them. A bare "host:port" becomes both UDP and
 * TCP, so networks that block UDP can still reach the relay.
 */
function turnUrls(value) {
  const out = [];
  for (const entry of splitList(value)) {
    if (/^turns?:/i.test(entry)) out.push(entry);
    else out.push(`turn:${entry}`, `turn:${entry}?transport=tcp`);
  }
  return out;
}

function staticIceServers() {
  // STUN_URLS=none disables STUN (LAN-only use).
  const stun =
    process.env.STUN_URLS === 'none'
      ? []
      : splitList(process.env.STUN_URLS || 'stun:stun.l.google.com:19302,stun:stun1.l.google.com:19302');
  const list = stun.length ? [{ urls: stun }] : [];
  const turn = turnUrls(process.env.TURN_URLS);
  if (turn.length) {
    if (env('TURN_SECRET')) {
      // coturn "use-auth-secret" style time-limited credentials.
      const expiry = Math.floor(Date.now() / 1000) + 12 * 3600;
      const username = `${expiry}:anysystem`;
      const credential = crypto.createHmac('sha1', env('TURN_SECRET')).update(username).digest('base64');
      list.push({ urls: turn, username, credential });
    } else {
      list.push({ urls: turn, username: env('TURN_USERNAME'), credential: env('TURN_CREDENTIAL') });
    }
  }
  return list;
}

// ---------------------------------------------------------------------------
// Static file server for the web app
// ---------------------------------------------------------------------------

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.sh': 'text/plain; charset=utf-8', // install-mac.sh: readable in a browser before running it
};

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  'content-security-policy': [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "media-src 'self' blob:",
    "connect-src 'self' ws: wss:",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join('; '),
};

// ---------------------------------------------------------------------------
// App downloads: /download/<file>
// ---------------------------------------------------------------------------
// Streams the latest release file from GitHub through this server. Some
// networks block GitHub's download host (release-assets.githubusercontent.com),
// so the website's Download buttons point here instead.

const DOWNLOAD_TYPES = {
  'AnySystem-Agent-Setup.exe': 'application/vnd.microsoft.portable-executable',
  'AnySystem-Agent-Portable.exe': 'application/vnd.microsoft.portable-executable',
  'AnySystem-Agent-mac-arm64.dmg': 'application/x-apple-diskimage',
  'AnySystem-Agent-mac-x64.dmg': 'application/x-apple-diskimage',
  'AnySystem-Agent-linux.AppImage': 'application/octet-stream',
  'AnySystem-Android.apk': 'application/vnd.android.package-archive',
};
const MAX_DOWNLOADS_PER_HOUR = 20; // per IP
const downloadLog = new Map(); // ip -> timestamps of recent downloads

function releaseBase() {
  const base = env('RELEASE_BASE') || 'https://github.com/mohammadamir0762-arch/anysystem/releases/latest/download/';
  return base.endsWith('/') ? base : base + '/';
}

async function handleDownload(req, res, name) {
  const type = Object.hasOwn(DOWNLOAD_TYPES, name) ? DOWNLOAD_TYPES[name] : null;
  if (!type) {
    res.writeHead(404, { 'content-type': 'text/plain' });
    return res.end('Not found');
  }
  const ip = clientIp(req);
  const now = Date.now();
  const recent = (downloadLog.get(ip) || []).filter((t) => now - t < 3600 * 1000);
  if (req.method === 'GET') {
    if (recent.length >= MAX_DOWNLOADS_PER_HOUR) {
      res.writeHead(429, { 'content-type': 'text/plain', 'retry-after': '3600' });
      return res.end('Too many downloads from this network. Try again in an hour.');
    }
    recent.push(now);
  }
  downloadLog.set(ip, recent);

  const abort = new AbortController();
  res.on('close', () => abort.abort()); // the visitor cancelled: stop fetching too
  let upstream;
  try {
    upstream = await fetch(releaseBase() + name, { method: req.method, redirect: 'follow', signal: abort.signal });
  } catch (err) {
    if (!res.headersSent && !res.destroyed) {
      res.writeHead(502, { 'content-type': 'text/plain' });
      res.end('The download is unavailable right now. Please try again in a minute.');
    }
    return;
  }
  if (!upstream.ok) {
    if (upstream.body) upstream.body.cancel().catch(() => {});
    res.writeHead(upstream.status === 404 ? 404 : 502, { 'content-type': 'text/plain' });
    return res.end(upstream.status === 404 ? 'Not found' : 'The download is unavailable right now. Please try again in a minute.');
  }
  const headers = {
    'content-type': type,
    'content-disposition': `attachment; filename="${name}"`,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  };
  const length = upstream.headers.get('content-length');
  if (length) headers['content-length'] = length;
  res.writeHead(200, headers);
  if (req.method === 'HEAD' || !upstream.body) {
    if (upstream.body) upstream.body.cancel().catch(() => {});
    return res.end();
  }
  Readable.fromWeb(upstream.body)
    .on('error', () => res.destroy())
    .pipe(res);
}

function handleHttp(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { allow: 'GET, HEAD' });
    return res.end();
  }
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
  } catch {
    res.writeHead(400);
    return res.end('Bad request');
  }
  if (pathname === '/healthz') {
    res.writeHead(200, { 'content-type': 'text/plain' });
    return res.end('ok');
  }
  if (pathname.startsWith('/download/')) {
    handleDownload(req, res, pathname.slice('/download/'.length)).catch(() => res.destroy());
    return;
  }
  if (pathname === '/') pathname = '/index.html';
  if (pathname.includes('\0')) {
    res.writeHead(400);
    return res.end('Bad request');
  }
  const file = path.join(WEB_DIR, path.normalize(pathname));
  if (!file.startsWith(WEB_DIR + path.sep)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      return res.end('Not found');
    }
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'content-length': st.size,
      'cache-control': 'no-cache',
    });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  });
}

// ---------------------------------------------------------------------------
// Signaling state
// ---------------------------------------------------------------------------

/** id -> { token, ws (null when offline), lastSeen } */
const registry = new Map();
/** sid -> { sid, hostId, host, viewer, state: 'pending'|'active', timer } */
const sessions = new Map();
/** ip -> { connects: number[], failures: number[], blockedUntil: number } */
const ipStats = new Map();

function send(ws, msg) {
  if (ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
}

function randomId() {
  // 9 digits, never starting with 0 so it reads well.
  return String(crypto.randomInt(100000000, 1000000000));
}

function isStr(v, max) {
  return typeof v === 'string' && v.length <= max;
}

function clientIp(req) {
  if (TRUST_PROXY) {
    const fwd = req.headers['x-forwarded-for'];
    if (typeof fwd === 'string' && fwd) return fwd.split(',')[0].trim();
  }
  return req.socket.remoteAddress || 'unknown';
}

function statsFor(ip) {
  let s = ipStats.get(ip);
  if (!s) {
    s = { connects: [], failures: [], blockedUntil: 0 };
    ipStats.set(ip, s);
  }
  return s;
}

function sanitizeName(v) {
  if (typeof v !== 'string') return 'Someone';
  // Strip control characters, collapse whitespace, cap length.
  const clean = v.replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 40);
  return clean || 'Someone';
}

function otherSide(session, ws) {
  return session.host === ws ? session.viewer : session.host;
}

function endSession(sid, reason, notifyBoth = true, except = null) {
  const s = sessions.get(sid);
  if (!s) return;
  clearTimeout(s.timer);
  sessions.delete(sid);
  s.host.sessions.delete(sid);
  s.viewer.sessions.delete(sid);
  if (notifyBoth) {
    if (s.host !== except) send(s.host, { type: 'session-ended', sid, reason });
    if (s.viewer !== except) send(s.viewer, { type: 'session-ended', sid, reason });
  }
}

// ---------------------------------------------------------------------------
// Message handlers
// ---------------------------------------------------------------------------

function onHostRegister(ws, msg) {
  if (ws.role) return send(ws, { type: 'error', code: 'already-registered' });
  const token = isStr(msg.token, 128) && msg.token.length >= 16 ? msg.token : crypto.randomBytes(24).toString('hex');
  let id = null;

  if (isStr(msg.preferredId, 9) && /^\d{9}$/.test(msg.preferredId)) {
    const entry = registry.get(msg.preferredId);
    if (!entry) {
      id = msg.preferredId;
    } else if (entry.token === token) {
      // Same device reconnecting (or the same browser in another tab): the
      // newest connection wins. Tell the old one so it stops reconnecting.
      if (entry.ws && entry.ws !== ws) {
        const old = entry.ws;
        entry.ws = null;
        old.hostId = null;
        send(old, { type: 'replaced' });
        old.close(4001, 'replaced');
      }
      id = msg.preferredId;
    }
  }
  if (!id) {
    do id = randomId(); while (registry.has(id));
  }

  registry.set(id, { token, ws, lastSeen: Date.now() });
  ws.role = 'host';
  ws.hostId = id;
  send(ws, { type: 'host-registered', id, token });
}

function onConnect(ws, msg) {
  if (ws.role === 'host') return send(ws, { type: 'error', code: 'bad-role' });
  if (!isStr(msg.targetId, 16) || !/^\d{9}$/.test(msg.targetId)) {
    return send(ws, { type: 'error', code: 'bad-id' });
  }
  if (!isStr(msg.password, 64)) return send(ws, { type: 'error', code: 'bad-request' });
  if (ws.sessions.size > 0) return send(ws, { type: 'error', code: 'already-connecting' });

  const now = Date.now();
  const st = statsFor(ws.ip);
  if (st.blockedUntil > now) {
    return send(ws, { type: 'error', code: 'rate-limited', retryAfter: Math.ceil((st.blockedUntil - now) / 1000) });
  }
  st.connects = st.connects.filter((t) => now - t < 60 * 1000);
  if (st.connects.length >= MAX_CONNECTS_PER_MIN) {
    return send(ws, { type: 'error', code: 'rate-limited', retryAfter: 60 });
  }
  st.connects.push(now);

  const entry = registry.get(msg.targetId);
  if (!entry || !entry.ws || entry.ws.readyState !== entry.ws.OPEN) {
    return send(ws, { type: 'error', code: 'offline' });
  }

  ws.role = 'viewer';
  const sid = crypto.randomUUID();
  const session = { sid, hostId: msg.targetId, host: entry.ws, viewer: ws, state: 'pending', timer: null };
  session.timer = setTimeout(() => endSession(sid, 'timeout'), REQUEST_TIMEOUT_MS);
  sessions.set(sid, session);
  ws.sessions.add(sid);
  entry.ws.sessions.add(sid);

  const name = sanitizeName(msg.name);
  const password = msg.password;
  send(ws, { type: 'connect-pending', sid });
  iceServers().then((list) => {
    if (sessions.get(sid) !== session) return; // cancelled meanwhile
    send(entry.ws, { type: 'connect-request', sid, name, password, iceServers: list });
  });
}

const REJECT_REASONS = new Set(['bad-password', 'declined', 'busy', 'unavailable']);

function onConnectResponse(ws, msg) {
  const s = sessions.get(msg.sid);
  if (!s || s.host !== ws || s.state !== 'pending') return;
  if (msg.accepted === true) {
    clearTimeout(s.timer);
    s.state = 'active';
    send(s.viewer, { type: 'connect-accepted', sid: s.sid });
    return;
  }
  const reason = REJECT_REASONS.has(msg.reason) ? msg.reason : 'declined';
  if (reason === 'bad-password') {
    const now = Date.now();
    const st = statsFor(s.viewer.ip);
    st.failures = st.failures.filter((t) => now - t < FAILURE_WINDOW_MS);
    st.failures.push(now);
    if (st.failures.length >= MAX_BAD_PASSWORDS) {
      st.blockedUntil = now + BLOCK_MS;
      st.failures = [];
    }
  }
  send(s.viewer, { type: 'connect-rejected', sid: s.sid, reason });
  endSession(s.sid, reason, false);
}

function onSignal(ws, msg) {
  const s = sessions.get(msg.sid);
  if (!s || s.state !== 'active' || (s.host !== ws && s.viewer !== ws)) return;
  if (!msg.data || typeof msg.data !== 'object') return;
  send(otherSide(s, ws), { type: 'signal', sid: s.sid, data: msg.data });
}

function onEnd(ws, msg) {
  const s = sessions.get(msg.sid);
  if (!s || (s.host !== ws && s.viewer !== ws)) return;
  endSession(s.sid, s.host === ws ? 'host-ended' : 'viewer-ended', true, ws);
}

function onClose(ws) {
  for (const sid of [...ws.sessions]) {
    endSession(sid, 'peer-disconnected', true, ws);
  }
  if (ws.role === 'host' && ws.hostId) {
    const entry = registry.get(ws.hostId);
    if (entry && entry.ws === ws) {
      entry.ws = null;
      entry.lastSeen = Date.now();
    }
  }
}

const HANDLERS = {
  'host-register': onHostRegister,
  connect: onConnect,
  'connect-response': onConnectResponse,
  signal: onSignal,
  end: onEnd,
};

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

function createServer() {
  if (process.env.TLS_CERT && process.env.TLS_KEY) {
    return https.createServer(
      { cert: fs.readFileSync(process.env.TLS_CERT), key: fs.readFileSync(process.env.TLS_KEY) },
      handleHttp,
    );
  }
  return http.createServer(handleHttp);
}

const server = createServer();
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 256 * 1024 });

wss.on('connection', (ws, req) => {
  ws.ip = clientIp(req);
  ws.alive = true;
  ws.role = null;
  ws.hostId = null;
  ws.sessions = new Set();

  ws.on('pong', () => {
    ws.alive = true;
  });
  ws.on('message', (raw, isBinary) => {
    if (isBinary) return;
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return;
    const handler = HANDLERS[msg.type];
    if (handler) handler(ws, msg);
  });
  ws.on('close', () => onClose(ws));
  ws.on('error', () => {});

  iceServers().then((list) => send(ws, { type: 'hello', iceServers: list }));
});

// Drop dead connections and expire stale state.
const housekeeping = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.alive) {
      ws.terminate();
      continue;
    }
    ws.alive = false;
    ws.ping();
  }
  const now = Date.now();
  for (const [id, entry] of registry) {
    if (!entry.ws && now - entry.lastSeen > ID_RESERVATION_MS) registry.delete(id);
  }
  for (const [ip, times] of downloadLog) {
    if (times.every((t) => now - t > 3600 * 1000)) downloadLog.delete(ip);
  }
  for (const [ip, st] of ipStats) {
    if (st.blockedUntil < now && st.connects.every((t) => now - t > 60 * 1000) && st.failures.every((t) => now - t > FAILURE_WINDOW_MS)) {
      ipStats.delete(ip);
    }
  }
}, 30 * 1000);
wss.on('close', () => clearInterval(housekeeping));

/** Start listening; resolves with the actual port (useful with port 0 in tests). */
function start(port = PORT, host = HOST) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve(server.address().port));
  });
}

function stop() {
  clearInterval(housekeeping);
  for (const ws of wss.clients) ws.terminate();
  return new Promise((resolve) => wss.close(() => server.close(() => resolve())));
}

if (require.main === module) {
  start().then((port) => {
    const scheme = server instanceof https.Server ? 'https' : 'http';
    console.log(`AnySystem server listening on ${scheme}://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${port}`);
    console.log(`Serving web app from ${WEB_DIR}`);
    const api = turnApi();
    if (api) {
      console.log(`TURN relay: ${api.name}`);
    } else if (splitList(process.env.TURN_URLS).length) {
      console.log('TURN relay: ' + splitList(process.env.TURN_URLS).join(', '));
    } else {
      console.log('No TURN relay configured. Connections between different networks may fail; see README.');
    }
  });
}

module.exports = { server, wss, start, stop };
