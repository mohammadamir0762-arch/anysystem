'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const WebSocket = require('ws');

process.env.STUN_URLS = 'none';
const { start, stop } = require('../server');

let base;

before(async () => {
  const port = await start(0, '127.0.0.1');
  base = `127.0.0.1:${port}`;
});

after(() => stop());

/** Opens a socket and lets tests await the next message of a given type. */
function client() {
  const ws = new WebSocket(`ws://${base}/ws`);
  const inbox = [];
  const waiters = [];
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    const i = waiters.findIndex((w) => w.type === msg.type);
    if (i >= 0) waiters.splice(i, 1)[0].resolve(msg);
    else inbox.push(msg);
  });
  return {
    ws,
    send: (msg) => ws.send(JSON.stringify(msg)),
    next(type, ms = 2000) {
      const i = inbox.findIndex((m) => m.type === type);
      if (i >= 0) return Promise.resolve(inbox.splice(i, 1)[0]);
      return new Promise((resolve, reject) => {
        const waiter = { type, resolve: (m) => (clearTimeout(timer), resolve(m)) };
        const timer = setTimeout(() => {
          waiters.splice(waiters.indexOf(waiter), 1);
          reject(new Error(`timed out waiting for "${type}"`));
        }, ms);
        waiters.push(waiter);
      });
    },
    /** Resolves true if no message of this type arrives within ms. */
    async none(type, ms = 300) {
      try {
        await this.next(type, ms);
        return false;
      } catch {
        return true;
      }
    },
    close: () => new Promise((r) => (ws.readyState === WebSocket.CLOSED ? r() : (ws.once('close', r), ws.close()))),
  };
}

async function host(extra = {}) {
  const h = client();
  const hello = await h.next('hello');
  h.send({ type: 'host-register', token: 'test-token-' + Math.random().toString(36).slice(2, 12), ...extra });
  const reg = await h.next('host-registered');
  return { h, hello, reg };
}

function get(path) {
  return new Promise((resolve, reject) => {
    http.get(`http://${base}${path}`, (res) => {
      let body = '';
      res.on('data', (d) => (body += d));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    }).on('error', reject);
  });
}

test('serves the web app and blocks path traversal', async () => {
  const home = await get('/');
  assert.equal(home.status, 200);
  assert.match(home.headers['content-type'], /text\/html/);
  assert.match(home.body, /AnySystem/);
  assert.ok(home.headers['content-security-policy']);

  const js = await get('/js/viewer.js');
  assert.equal(js.status, 200);
  assert.match(js.headers['content-type'], /javascript/);

  const traversal = await get('/..%2fserver%2fserver.js');
  assert.ok([403, 404].includes(traversal.status), `got ${traversal.status}`);
  assert.equal((await get('/nope.html')).status, 404);
});

test('host gets a 9-digit ID and keeps it when reconnecting with its token', async () => {
  const token = 'stable-token-1234567890';
  const { h, hello, reg } = await host({ token });
  assert.deepEqual(hello.iceServers, []);
  assert.match(reg.id, /^\d{9}$/);
  await h.close();

  const again = await host({ token, preferredId: reg.id });
  assert.equal(again.reg.id, reg.id, 'same device should keep its ID');

  // A second window of the same device takes the ID over; the first is told.
  const second = await host({ token, preferredId: reg.id });
  assert.equal(second.reg.id, reg.id);
  await again.h.next('replaced');
  await new Promise((r) => again.h.ws.once('close', r));
  await second.h.close();
  const again2 = await host({ token, preferredId: reg.id });
  assert.equal(again2.reg.id, reg.id);
  Object.assign(again, again2);

  // Someone else asking for that ID (wrong token) gets a different one.
  const thief = await host({ token: 'another-token-123456789', preferredId: reg.id });
  assert.notEqual(thief.reg.id, reg.id);

  await again.h.close();
  await thief.h.close();
});

test('connecting to an unknown ID reports offline', async () => {
  const v = client();
  await v.next('hello');
  v.send({ type: 'connect', targetId: '999999999', password: 'x' });
  const err = await v.next('error');
  assert.equal(err.code, 'offline');
  await v.close();
});

test('full handshake: request, accept, relay signals, end', async () => {
  const { h, reg } = await host();
  const v = client();
  await v.next('hello');

  v.send({ type: 'connect', targetId: reg.id, password: 'secret123', name: '  Test\u0007 Viewer  ' });
  const pending = await v.next('connect-pending');
  const req = await h.next('connect-request');
  assert.equal(req.sid, pending.sid);
  assert.equal(req.password, 'secret123');
  assert.equal(req.name, 'Test Viewer', 'name is sanitised');

  // Signals are not relayed before the host accepts.
  v.send({ type: 'signal', sid: req.sid, data: { early: true } });
  assert.ok(await h.none('signal'));

  h.send({ type: 'connect-response', sid: req.sid, accepted: true });
  await v.next('connect-accepted');

  h.send({ type: 'signal', sid: req.sid, data: { sdp: { type: 'offer', sdp: 'v=0' } } });
  const offer = await v.next('signal');
  assert.equal(offer.data.sdp.type, 'offer');

  v.send({ type: 'signal', sid: req.sid, data: { candidate: { candidate: 'c' } } });
  const cand = await h.next('signal');
  assert.equal(cand.data.candidate.candidate, 'c');

  // A third party can't inject into the session.
  const intruder = client();
  await intruder.next('hello');
  intruder.send({ type: 'signal', sid: req.sid, data: { evil: true } });
  assert.ok(await h.none('signal'));
  assert.ok(await v.none('signal'));

  v.send({ type: 'end', sid: req.sid });
  const ended = await h.next('session-ended');
  assert.equal(ended.reason, 'viewer-ended');

  await Promise.all([h.close(), v.close(), intruder.close()]);
});

test('declined request and host disconnect are reported to the viewer', async () => {
  const { h, reg } = await host();
  const v = client();
  await v.next('hello');

  v.send({ type: 'connect', targetId: reg.id, password: 'pw' });
  let req = await h.next('connect-request');
  h.send({ type: 'connect-response', sid: req.sid, accepted: false, reason: 'declined' });
  assert.equal((await v.next('connect-rejected')).reason, 'declined');

  v.send({ type: 'connect', targetId: reg.id, password: 'pw' });
  req = await h.next('connect-request');
  h.send({ type: 'connect-response', sid: req.sid, accepted: true });
  await v.next('connect-accepted');
  await h.close();
  assert.equal((await v.next('session-ended')).reason, 'peer-disconnected');
  await v.close();
});

test('Cloudflare TURN: short-lived passwords in hello and in every connect-request', async () => {
  let calls = 0;
  let last = null;
  const api = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      calls++;
      last = { path: req.url, auth: req.headers.authorization, body: JSON.parse(body) };
      if (req.url.includes('broken-key')) {
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end('{"error":"unauthorized"}');
      }
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        iceServers: [
          { urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.cloudflare.com:53'] },
          {
            urls: [
              'turn:turn.cloudflare.com:3478?transport=udp',
              'turn:turn.cloudflare.com:53?transport=udp',
              'turns:turn.cloudflare.com:443?transport=tcp',
            ],
            username: 'short-lived-user',
            credential: 'short-lived-pass',
          },
        ],
      }));
    });
  });
  await new Promise((r) => api.listen(0, '127.0.0.1', r));
  process.env.CLOUDFLARE_TURN_API_BASE = `http://127.0.0.1:${api.address().port}`;
  process.env.CLOUDFLARE_TURN_KEY_ID = 'key-1';
  process.env.CLOUDFLARE_TURN_API_TOKEN = 'long-term-api-token';
  const sockets = [];
  try {
    const { h, hello, reg } = await host();
    sockets.push(h);
    assert.deepEqual(hello.iceServers, [
      { urls: ['stun:stun.cloudflare.com:3478'] },
      {
        urls: ['turn:turn.cloudflare.com:3478?transport=udp', 'turns:turn.cloudflare.com:443?transport=tcp'],
        username: 'short-lived-user',
        credential: 'short-lived-pass',
      },
    ]);
    assert.equal(last.path, '/v1/turn/keys/key-1/credentials/generate-ice-servers');
    assert.equal(last.auth, 'Bearer long-term-api-token');
    assert.equal(last.body.ttl, 86400);
    assert.ok(!JSON.stringify(hello).includes('long-term-api-token'), 'API token must never reach clients');

    // The host is told the relay settings again with each request.
    const v = client();
    sockets.push(v);
    await v.next('hello');
    v.send({ type: 'connect', targetId: reg.id, password: 'pw', name: 'Viewer' });
    const req = await h.next('connect-request');
    assert.deepEqual(req.iceServers, hello.iceServers);
    assert.equal(calls, 1, 'credentials are cached between clients');

    // If Cloudflare fails, clients still get the rest (here STUN is off: nothing).
    process.env.CLOUDFLARE_TURN_KEY_ID = 'broken-key';
    const c = client();
    sockets.push(c);
    assert.deepEqual((await c.next('hello')).iceServers, []);
  } finally {
    delete process.env.CLOUDFLARE_TURN_API_BASE;
    delete process.env.CLOUDFLARE_TURN_KEY_ID;
    delete process.env.CLOUDFLARE_TURN_API_TOKEN;
    await Promise.all(sockets.map((s) => s.close()));
    api.close();
  }
});

test('Metered TURN: relay passwords from METERED_TURN_URL', async () => {
  let last = null;
  const api = http.createServer((req, res) => {
    last = { method: req.method, url: req.url };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify([
      { urls: 'stun:stun.relay.metered.ca:80' },
      { urls: 'turn:standard.relay.metered.ca:80', username: 'metered-user', credential: 'metered-pass' },
      { urls: 'turns:standard.relay.metered.ca:443?transport=tcp', username: 'metered-user', credential: 'metered-pass' },
    ]));
  });
  await new Promise((r) => api.listen(0, '127.0.0.1', r));
  process.env.METERED_TURN_URL = `http://127.0.0.1:${api.address().port}/api/v1/turn/credentials?apiKey=secret-api-key`;
  const c = client();
  try {
    const { iceServers } = await c.next('hello');
    assert.deepEqual(last, { method: 'GET', url: '/api/v1/turn/credentials?apiKey=secret-api-key' });
    assert.deepEqual(iceServers, [
      { urls: ['stun:stun.relay.metered.ca:80'] },
      { urls: ['turn:standard.relay.metered.ca:80'], username: 'metered-user', credential: 'metered-pass' },
      { urls: ['turns:standard.relay.metered.ca:443?transport=tcp'], username: 'metered-user', credential: 'metered-pass' },
    ]);
    assert.ok(!JSON.stringify(iceServers).includes('secret-api-key'), 'API key must never reach clients');
  } finally {
    delete process.env.METERED_TURN_URL;
    await c.close();
    api.close();
  }
});

test('TURN_URLS: bare host:port becomes UDP + TCP relay URLs with the static login', async () => {
  process.env.TURN_URLS = 'relay.example.net:3478, turns:relay.example.net:443?transport=tcp';
  // Pasted into a dashboard with a stray space / trailing newline:
  process.env.TURN_USERNAME = ' user1';
  process.env.TURN_CREDENTIAL = 'pass1=\n';
  const c = client();
  try {
    const { iceServers } = await c.next('hello');
    assert.deepEqual(iceServers, [
      {
        urls: [
          'turn:relay.example.net:3478',
          'turn:relay.example.net:3478?transport=tcp',
          'turns:relay.example.net:443?transport=tcp',
        ],
        username: 'user1',
        credential: 'pass1=',
      },
    ]);
  } finally {
    delete process.env.TURN_URLS;
    delete process.env.TURN_USERNAME;
    delete process.env.TURN_CREDENTIAL;
    await c.close();
  }
});

test('downloads are streamed from the release host through /download/', async () => {
  const apk = Buffer.alloc(300 * 1024, 7);
  // Fake GitHub: redirects to a storage host, like the real one does.
  const gh = http.createServer((req, res) => {
    if (req.url === '/latest/download/AnySystem-Android.apk') {
      res.writeHead(302, { location: '/storage/apk-blob' });
      return res.end();
    }
    if (req.url === '/storage/apk-blob') {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': apk.length });
      return res.end(apk);
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => gh.listen(0, '127.0.0.1', r));
  process.env.RELEASE_BASE = `http://127.0.0.1:${gh.address().port}/latest/download`;
  const fetchBody = (p) =>
    new Promise((resolve, reject) => {
      http.get(`http://${base}${p}`, (res) => {
        const chunks = [];
        res.on('data', (d) => chunks.push(d));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      }).on('error', reject);
    });
  try {
    const ok = await fetchBody('/download/AnySystem-Android.apk');
    assert.equal(ok.status, 200);
    assert.equal(ok.headers['content-type'], 'application/vnd.android.package-archive');
    assert.equal(ok.headers['content-disposition'], 'attachment; filename="AnySystem-Android.apk"');
    assert.equal(Number(ok.headers['content-length']), apk.length);
    assert.ok(ok.body.equals(apk), 'file arrives intact');

    // Only the real app files can be fetched.
    assert.equal((await fetchBody('/download/server.js')).status, 404);
    assert.equal((await fetchBody('/download/..%2Fserver.js')).status, 404);
    // A listed file that the release doesn't have.
    assert.equal((await fetchBody('/download/AnySystem-Agent-Setup.exe')).status, 404);
  } finally {
    delete process.env.RELEASE_BASE;
    gh.close();
  }
});

test('repeated wrong passwords block the IP', async () => {
  const { h, reg } = await host();
  const v = client();
  await v.next('hello');
  for (let i = 0; i < 5; i++) {
    v.send({ type: 'connect', targetId: reg.id, password: 'wrong' });
    const req = await h.next('connect-request');
    h.send({ type: 'connect-response', sid: req.sid, accepted: false, reason: 'bad-password' });
    assert.equal((await v.next('connect-rejected')).reason, 'bad-password');
  }
  v.send({ type: 'connect', targetId: reg.id, password: 'right' });
  const err = await v.next('error');
  assert.equal(err.code, 'rate-limited');
  assert.ok(err.retryAfter > 0);
  assert.ok(await h.none('connect-request'), 'blocked attempts never reach the host');
  await Promise.all([h.close(), v.close()]);
});
