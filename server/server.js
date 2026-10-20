'use strict';
// Remote Play signaling server.
// Serves the browser viewer and relays WebRTC setup messages between the host
// app on your PC and the viewer. Video and input never pass through here: they
// go peer-to-peer (or through a TURN relay when the network blocks that).

const http = require('http');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const ACCESS_KEY = process.env.ACCESS_KEY || '';
// The phrase typed into the landing page's search bar that unlocks the hidden
// menu. Checked here, not in the page's own JS, so it isn't just sitting in
// view-source. Override with MENU_CODE if you want a different phrase.
const MENU_CODE = process.env.MENU_CODE || 'opsec_menu!';

if (ACCESS_KEY.length < 16) {
  console.error('Set the ACCESS_KEY environment variable to a random string of at least 16 characters.');
  process.exit(1);
}

// ---------------------------------------------------------------------------
// HTTP

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1); // Render terminates TLS in front of us; trust its X-Forwarded-* headers.
// Without this, Express treats "/app/:app" as a match for "/app/x/" too (trailing
// slash ignored), which turns the "add a trailing slash" redirect below into a
// redirect loop on the URL it just redirected to.
app.set('strict routing', true);
app.use((req, res, next) => {
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  next();
});
app.get('/healthz', (req, res) => res.send('ok'));
app.use(express.json({ limit: '1kb' }));

// ---------------------------------------------------------------------------
// Hidden menu: a small gate in front of a few personal pages (Remote Play,
// Berries Run, White Room). None of this is meant to stop a determined
// attacker — it just keeps the links out of search engines, out of anyone's
// browser history on a shared computer, and off a bookmark someone could
// pass around. See README for what it does and doesn't protect against.

const GATED_DIR = path.join(__dirname, 'gated');
const APPS = {
  'remote-play': path.join(GATED_DIR, 'remote-play'),
  'berries-run': path.join(GATED_DIR, 'berries-run'),
  'white-room': path.join(GATED_DIR, 'white-room'),
};

const NOT_FOUND_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>404 Not Found</title>
<style>body{font:15px system-ui,sans-serif;background:#fff;color:#1a1a1a;display:grid;place-items:center;height:100vh;margin:0}
h1{font-size:22px;margin:0 0 6px}p{color:#666;margin:0}</style></head>
<body><div><h1>404 Not Found</h1><p>The page you requested does not exist.</p></div></body></html>`;

function sendNotFound(res) {
  res.status(404).type('html').send(NOT_FOUND_HTML);
}

// --- tiny cookie helpers (no extra dependency for something this small) ---

function parseCookies(req) {
  const header = req.headers.cookie;
  const out = Object.create(null);
  if (!header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i === -1) continue;
    const k = part.slice(0, i).trim();
    if (k) out[k] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function setCookie(req, res, name, value, maxAgeSeconds) {
  const parts = [`${name}=${encodeURIComponent(value)}`, 'HttpOnly', 'Path=/', 'SameSite=Lax', `Max-Age=${maxAgeSeconds}`];
  if (req.secure) parts.push('Secure');
  res.append('Set-Cookie', parts.join('; '));
}

// --- sessions (menu unlock + per-app unlock) and one-time launch tokens ---

const sessions = new Map(); // sid -> { menuExp, apps: Map<appName, expiry> }
const launchTokens = new Map(); // token -> { sid, app, exp }

const MENU_SESSION_MS = 15 * 60 * 1000; // how long the menu stays reachable after the code is typed
const APP_UNLOCK_MS = 2 * 60 * 60 * 1000; // how long an opened app stays reachable (so refreshing it still works)
const LAUNCH_TOKEN_MS = 60 * 1000; // how long a /x/<token> link is valid before it 404s

function getSession(req) {
  const sid = parseCookies(req).sid;
  const session = sid && sessions.get(sid);
  return session || null;
}

function getOrCreateSession(req, res) {
  let session = getSession(req);
  if (session) return session;
  const sid = crypto.randomBytes(18).toString('base64url');
  session = { apps: new Map(), menuExp: 0 };
  sessions.set(sid, session);
  setCookie(req, res, 'sid', sid, APP_UNLOCK_MS / 1000);
  return session;
}

setInterval(() => {
  const now = Date.now();
  for (const [token, rec] of launchTokens) if (rec.exp < now) launchTokens.delete(token);
  for (const [sid, session] of sessions) {
    for (const [appName, exp] of session.apps) if (exp < now) session.apps.delete(appName);
    if (session.menuExp < now && session.apps.size === 0) sessions.delete(sid);
  }
}, 5 * 60 * 1000);

// --- routes ---

app.post('/api/menu-key', (req, res) => {
  const code = req.body && typeof req.body.code === 'string' ? req.body.code : '';
  if (code !== MENU_CODE) return sendNotFound(res); // say nothing more than "no such thing"
  const session = getOrCreateSession(req, res);
  session.menuExp = Date.now() + MENU_SESSION_MS;
  res.json({ ok: true });
});

app.get('/menu', (req, res) => {
  const session = getSession(req);
  if (!session || session.menuExp < Date.now()) return sendNotFound(res);
  res.sendFile(path.join(GATED_DIR, 'menu.html'));
});

app.post('/api/launch', (req, res) => {
  const session = getSession(req);
  if (!session || session.menuExp < Date.now()) return sendNotFound(res);
  const appName = req.body && req.body.app;
  if (!Object.prototype.hasOwnProperty.call(APPS, appName)) return sendNotFound(res);

  const sid = parseCookies(req).sid;
  const token = crypto.randomBytes(16).toString('base64url');
  launchTokens.set(token, { sid, app: appName, exp: Date.now() + LAUNCH_TOKEN_MS });
  session.apps.set(appName, Date.now() + APP_UNLOCK_MS);
  res.json({ url: `/x/${token}` });
});

app.get('/x/:token', (req, res) => {
  const rec = launchTokens.get(req.params.token);
  launchTokens.delete(req.params.token); // single use, win or lose
  const sid = parseCookies(req).sid;
  if (!rec || rec.exp < Date.now() || rec.sid !== sid) return sendNotFound(res);
  res.redirect(302, `/app/${rec.app}/`);
});

app.get('/app/:app', (req, res) => res.redirect(301, `/app/${req.params.app}/`));

app.get('/app/:app/*', (req, res) => {
  const appDir = APPS[req.params.app];
  const session = getSession(req);
  const unlockedUntil = appDir && session && session.apps.get(req.params.app);
  if (!appDir || !unlockedUntil || unlockedUntil < Date.now()) return sendNotFound(res);

  const rel = req.params[0] || 'index.html';
  const filePath = path.normalize(path.join(appDir, rel));
  if (filePath !== appDir && !filePath.startsWith(appDir + path.sep)) return sendNotFound(res);

  res.sendFile(filePath, (err) => { if (err && !res.headersSent) sendNotFound(res); });
});

// The public landing page (and nothing else — everything above is gated).
app.use(express.static(path.join(__dirname, 'public')));
app.use((req, res) => sendNotFound(res));

const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });

server.on('upgrade', (req, socket, head) => {
  if (new URL(req.url, 'http://localhost').pathname !== '/ws') return socket.destroy();
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});

// ---------------------------------------------------------------------------
// Auth

function keyMatches(given) {
  if (typeof given !== 'string') return false;
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(ACCESS_KEY).digest();
  return crypto.timingSafeEqual(a, b);
}

function clientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  return (typeof fwd === 'string' && fwd.split(',')[0].trim()) || req.socket.remoteAddress;
}

// Slow down key guessing: 10 wrong keys from one IP locks it out for 15 minutes.
const failures = new Map(); // ip -> { count, until }
const MAX_FAILURES = 10;
const LOCKOUT_MS = 15 * 60 * 1000;

function isBlocked(ip) {
  const f = failures.get(ip);
  if (!f) return false;
  if (f.until && Date.now() > f.until) {
    failures.delete(ip);
    return false;
  }
  return f.count >= MAX_FAILURES;
}

function noteFailure(ip) {
  const f = failures.get(ip) || { count: 0, until: 0 };
  f.count += 1;
  f.until = Date.now() + LOCKOUT_MS;
  failures.set(ip, f);
}

// ---------------------------------------------------------------------------
// ICE servers (STUN + optional TURN)
//
// Library / school wifi often blocks direct peer-to-peer UDP. A TURN relay that
// listens on TCP/TLS port 443 gets through almost anything, so configure one:
//   Cloudflare TURN:  CF_TURN_KEY_ID + CF_TURN_API_TOKEN
//   Any other TURN:   TURN_URLS (comma separated) + TURN_USERNAME + TURN_CREDENTIAL

let iceCache = { servers: null, expires: 0 };

async function getIceServers() {
  if (iceCache.servers && Date.now() < iceCache.expires) return iceCache.servers;

  const servers = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];
  const env = process.env;

  if (env.CF_TURN_KEY_ID && env.CF_TURN_API_TOKEN) {
    try {
      // A stuck or slow Cloudflare request must never hang a viewer's login,
      // so give up on it quickly and just use whatever ICE servers we already have.
      const res = await fetch(
        `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(env.CF_TURN_KEY_ID)}/credentials/generate-ice-servers`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${env.CF_TURN_API_TOKEN}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ ttl: 86400 }),
          signal: AbortSignal.timeout(5000),
        },
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = await res.json();
      const list = Array.isArray(body.iceServers) ? body.iceServers : [body.iceServers];
      for (const s of list) {
        if (!s || !s.urls) continue;
        // Browsers time out on port 53, so drop those URLs.
        const urls = [].concat(s.urls).filter((u) => !/:53(\?|$)/.test(u));
        if (urls.length) servers.push({ ...s, urls });
      }
    } catch (err) {
      console.warn('Cloudflare TURN credential request failed:', err.message);
    }
  }

  if (env.TURN_URLS && env.TURN_USERNAME && env.TURN_CREDENTIAL) {
    servers.push({
      urls: env.TURN_URLS.split(',').map((u) => u.trim()).filter(Boolean),
      username: env.TURN_USERNAME,
      credential: env.TURN_CREDENTIAL,
    });
  }

  iceCache = { servers, expires: Date.now() + 6 * 60 * 60 * 1000 };
  return servers;
}

// ---------------------------------------------------------------------------
// Signaling: one host (your PC) and one viewer at a time.
// A newer connection of the same role replaces the older one, so reconnecting
// from flaky wifi never gets stuck behind a half-dead socket.

let host = null;
let viewer = null;

function send(ws, msg) {
  if (ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
}

wss.on('connection', (ws, req) => {
  const ip = clientIp(req);
  ws.role = null;
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  const authTimer = setTimeout(() => ws.close(4001, 'auth timeout'), 10000);

  ws.on('message', async (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return ws.close(4000, 'bad message'); }
    if (!msg || typeof msg !== 'object') return;

    if (!ws.role) {
      if (msg.type !== 'auth' || ws.authPending) return;
      ws.authPending = true;
      if (isBlocked(ip)) return ws.close(4029, 'too many attempts');
      if (!keyMatches(msg.key) || (msg.role !== 'host' && msg.role !== 'viewer')) {
        noteFailure(ip);
        console.log(`[auth] rejected ${msg.role} from ${ip}`);
        return setTimeout(() => ws.close(4003, 'wrong key'), 1000);
      }
      failures.delete(ip);
      clearTimeout(authTimer);

      const iceServers = await getIceServers();
      if (ws.readyState !== ws.OPEN) return;
      ws.role = msg.role;

      if (ws.role === 'host') {
        if (host) host.close(4010, 'replaced by a newer host');
        host = ws;
        send(ws, { type: 'auth-ok', iceServers });
        send(viewer, { type: 'host-status', online: true });
        if (viewer) send(host, { type: 'viewer-joined' });
      } else {
        if (viewer) viewer.close(4010, 'replaced by a newer viewer');
        viewer = ws;
        send(ws, { type: 'auth-ok', iceServers, hostOnline: !!host });
        if (host) send(host, { type: 'viewer-joined' });
      }
      console.log(`[auth] ${ws.role} connected from ${ip}`);
      return;
    }

    if (msg.type === 'signal') {
      send(ws.role === 'host' ? viewer : host, { type: 'signal', data: msg.data });
    }
    // Anything else (e.g. app-level keepalive pings) is ignored.
  });

  ws.on('close', () => {
    clearTimeout(authTimer);
    if (ws === host) {
      host = null;
      send(viewer, { type: 'host-status', online: false });
      console.log('[ws] host disconnected');
    }
    if (ws === viewer) {
      viewer = null;
      send(host, { type: 'viewer-left' });
      console.log('[ws] viewer disconnected');
    }
  });
});

// Drop sockets that stopped answering pings, and keep proxies from idling them out.
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 25000);

server.listen(PORT, () => console.log(`Remote Play server on http://localhost:${PORT}`));
