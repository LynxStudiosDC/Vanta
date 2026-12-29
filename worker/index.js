'use strict';

/*
 * Vanta edge server for Freebuff Sites (Cloudflare Workers).
 *
 * Serves the captured Next.js page and game files through the static asset
 * binding, and keeps accounts, visits and lobby presence in D1. The local
 * server.js remains the reference implementation for local development.
 */

const COOKIE_NAME = 'vanta';
const SESSION_DAYS = 30;
const SESSION_MS = SESSION_DAYS * 86400000;
const PBKDF2_ITERATIONS = 100000;
// Persist a visitor at most once per this window; the same window marks them active.
const VISITOR_STALE_MS = 3 * 60 * 1000;

const ROOT_ASSETS = new Set([
  'early.bin',
  'more.bin',
  'tires.bin',
  'walls.bin',
  'doors.bin',
  'ground-grass.bin',
  'icon-news.png',
  'scope-4x.png',
  'scope-sniper.png',
  'loading-trailer.mp4',
  'pad-left.png',
  'pad-down.png'
]);

// UI files the login page needs before an account exists.
const PUBLIC_UI = new Set([
  'burbank.otf',
  'burbank-regular.otf',
  'noto.ttf',
  'noto-regular.ttf',
  'loading.jpg',
  'login-box.png',
  'login-head.png',
  'login-field.png',
  'login-focus.png',
  'login-button.png',
  'login-button-hover.png',
  'login-button-on.png'
]);

const VERSION_PAYLOAD = {
  packed: true,
  newer: { mat: [], shader: [], obj: [] },
  kinds: {
    scene: 'my31f8uw',
    'layouts.json': 'my0c7aeg',
    mat: 'my3gjpxs',
    shader: 'my23j2xk',
    tex: 'my4aqrld',
    mesh: 'my4aqrld',
    skel: 'my4aqrld',
    anim: 'my4aqrld',
    obj: 'my31faeg',
    wave: 'my4aqrld',
    'pack/mat': 'my3glmm0',
    'pack/shader': 'my3glyyg',
    'pack/obj': 'my3gm5wg'
  },
  version: 'my4aqrld',
  ready: true
};

const RESERVED_NAMES = new Set([
  'admin', 'administrator', 'vanta', 'fortnite', 'epic', 'epicgames',
  'system', 'moderator', 'mod', 'owner', 'support', 'official', 'staff',
  'dev', 'developer', 'null', 'undefined', 'root', 'server'
]);

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/* ------------------------------------------------------------------ */
/* Database setup and small helpers                                    */
/* ------------------------------------------------------------------ */

let schemaPromise = null;

function ensureSchema(env) {
  if (!schemaPromise) {
    schemaPromise = env.DB.batch([
      env.DB.prepare('CREATE TABLE IF NOT EXISTS accounts (key TEXT PRIMARY KEY, value TEXT NOT NULL)'),
      env.DB.prepare('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)'),
      env.DB.prepare('CREATE TABLE IF NOT EXISTS visitors (id TEXT PRIMARY KEY, last INTEGER NOT NULL)'),
      env.DB.prepare('CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL)')
    ]).catch((err) => {
      schemaPromise = null;
      throw err;
    });
  }
  return schemaPromise;
}

function todayKey() {
  return new Date().toISOString().slice(0, 10);
}

function randomBytes(length) {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytes;
}

function bytesToHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}

function randomHex(length) {
  return bytesToHex(randomBytes(length));
}

function randomInt(min, maxExclusive) {
  const span = maxExclusive - min;
  const limit = Math.floor(0x100000000 / span) * span;
  const buf = new Uint32Array(1);
  for (;;) {
    crypto.getRandomValues(buf);
    if (buf[0] < limit) return min + (buf[0] % span);
  }
}

function bytesToB64url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function strToB64url(value) {
  return bytesToB64url(encoder.encode(value));
}

function b64urlToBytes(value) {
  let b64 = String(value).replace(/-/g, '+').replace(/_/g, '/');
  const pad = (4 - (b64.length % 4)) % 4;
  if (pad) b64 += '='.repeat(pad);
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function bytesEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a[i] ^ b[i];
  return diff === 0;
}

const rateBuckets = new Map();

function rateLimit(request, bucket, limit, windowMs) {
  const ip = request.headers.get('cf-connecting-ip') || 'local';
  const key = `${bucket}:${ip}`;
  const now = Date.now();
  if (rateBuckets.size > 5000) {
    for (const [k, entry] of rateBuckets) {
      if (entry.reset <= now) rateBuckets.delete(k);
    }
    if (rateBuckets.size > 10000) rateBuckets.clear();
  }
  let entry = rateBuckets.get(key);
  if (!entry || entry.reset <= now) {
    entry = { count: 0, reset: now + windowMs };
    rateBuckets.set(key, entry);
  }
  if (entry.count >= limit) {
    return { ok: false, retryAfter: Math.max(1000, entry.reset - now) };
  }
  entry.count += 1;
  return { ok: true };
}

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...headers
    }
  });
}

function textResponse(text, status = 200, contentType = 'text/plain; charset=utf-8', headers = {}) {
  return new Response(text, {
    status,
    headers: {
      'Content-Type': contentType,
      'Cache-Control': 'no-store',
      ...headers
    }
  });
}

async function readJson(request) {
  const declared = Number(request.headers.get('content-length') || 0);
  if (declared > 64 * 1024) throw Object.assign(new Error('Body too large'), { status: 413 });
  const raw = await request.text();
  if (encoder.encode(raw).length > 64 * 1024) {
    throw Object.assign(new Error('Body too large'), { status: 413 });
  }
  if (!raw.length) return {};
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw Object.assign(new Error('Bad JSON'), { status: 400 });
  }
  return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
}

function parseCookies(request) {
  const out = {};
  const header = request.headers.get('cookie');
  if (!header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const key = part.slice(0, i).trim();
    const value = part.slice(i + 1).trim();
    try {
      out[key] = decodeURIComponent(value);
    } catch {
      out[key] = value;
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Accounts and signed sessions                                        */
/* ------------------------------------------------------------------ */

let signingSecret = null;
let signingKeyPromise = null;

async function readMeta(env, key) {
  const row = await env.DB.prepare('SELECT value FROM meta WHERE key = ?').bind(key).first();
  return row ? row.value : null;
}

async function getSecret(env) {
  await ensureSchema(env);
  if (signingSecret) return signingSecret;
  let value = await readMeta(env, 'session_secret');
  if (!value) {
    await env.DB.prepare('INSERT OR IGNORE INTO meta(key, value) VALUES(?, ?)')
      .bind('session_secret', randomHex(32))
      .run();
    value = await readMeta(env, 'session_secret');
  }
  signingSecret = value;
  return value;
}

async function getSigningKey(env) {
  const secret = await getSecret(env);
  if (!signingKeyPromise) {
    signingKeyPromise = crypto.subtle.importKey(
      'raw',
      encoder.encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign', 'verify']
    );
  }
  return signingKeyPromise;
}

async function signToken(env, accountKey) {
  const payload = strToB64url(JSON.stringify({ k: accountKey, e: Date.now() + SESSION_MS }));
  const key = await getSigningKey(env);
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(payload));
  return `${payload}.${bytesToB64url(new Uint8Array(sig))}`;
}

async function getAccount(env, key) {
  await ensureSchema(env);
  const row = await env.DB.prepare('SELECT value FROM accounts WHERE key = ?').bind(key).first();
  if (!row) return null;
  try {
    const account = JSON.parse(row.value);
    return account && typeof account === 'object' ? account : null;
  } catch {
    return null;
  }
}

async function insertAccount(env, key, account) {
  const res = await env.DB.prepare('INSERT OR IGNORE INTO accounts(key, value) VALUES(?, ?)')
    .bind(key, JSON.stringify(account))
    .run();
  return (res?.meta?.changes ?? 0) > 0;
}

async function saveAccount(env, key, account) {
  await env.DB.prepare('UPDATE accounts SET value = ? WHERE key = ?')
    .bind(JSON.stringify(account), key)
    .run();
}

/* ------------------------------------------------------------------ */
/* Admin account: VantaAdmin starts with every item and many V-Bucks. */
/* ------------------------------------------------------------------ */

const ADMIN_NAME = 'VantaAdmin';
const ADMIN_PASSWORD_HASH = 'pbkdf2$100000$Iha1wkgZJXE3K3WBCl4PbQ$TZaTsW9r336R_j1AsutwChKr_HhgNyFdPY0IcbpiAjw';
const ADMIN_VBUCKS = 100000;
const ADMIN_ITEMS = ["BoltonPickaxe", "CID_001_Athena_Commando_F_Default", "CID_002_Athena_Commando_F_Default", "CID_003_Athena_Commando_F_Default", "CID_004_Athena_Commando_F_Default", "CID_005_Athena_Commando_M_Default", "CID_006_Athena_Commando_M_Default", "CID_007_Athena_Commando_M_Default", "CID_008_Athena_Commando_M_Default", "CID_009_Athena_Commando_M", "CID_010_Athena_Commando_M", "CID_011_Athena_Commando_M", "CID_012_Athena_Commando_M", "CID_013_Athena_Commando_F", "CID_014_Athena_Commando_F", "CID_015_Athena_Commando_F", "CID_016_Athena_Commando_F", "CID_017_Athena_Commando_M", "CID_018_Athena_Commando_M", "CID_019_Athena_Commando_M", "CID_020_Athena_Commando_M", "CID_021_Athena_Commando_F", "CID_022_Athena_Commando_F", "CID_023_Athena_Commando_F", "CID_024_Athena_Commando_F", "CID_025_Athena_Commando_M", "CID_026_Athena_Commando_M", "CID_027_Athena_Commando_F", "CID_028_Athena_Commando_F", "CID_029_Athena_Commando_F_Halloween", "CID_030_Athena_Commando_M_Halloween", "CID_031_Athena_Commando_Frisk", "CID_032_Athena_Commando_Chara", "DefaultGlider", "DefaultPickaxe", "Duo_Umbrella", "EID_DanceMoves", "EID_GunShow", "EID_RideThePony", "FounderGlider", "FounderUmbrella", "Glider_Bold", "Glider_Flames", "Glider_FlowerPOwer", "Glider_ID_001", "Glider_MiG", "Glider_Military", "Glider_Prismatic", "Glider_RoadTrip", "Glider_Stealth", "Glider_Venom", "Glider_Voyager", "Glider_Warthog", "HalloweenScythe", "HappyPickaxe", "Pickaxe_Deathvalley", "Pickaxe_Flamingo", "Pickaxe_Lockjaw", "PreSeasonGlider", "PreSeasonGlider_Elite", "SickleBatPickaxe", "SkiIcePickaxe", "Solo_Umbrella", "SpikyPickaxe", "Squad_Umbrella", "Umbrella_Bronze", "Umbrella_Gold", "Umbrella_Platinum", "Umbrella_Silver"];

let adminReady = null;
function ensureAdminAccount(env) {
  if (!adminReady) {
    adminReady = (async () => {
      const key = ADMIN_NAME.toLowerCase();
      const now = new Date().toISOString();
      const old = await getAccount(env, key);
      if (!old) {
        await insertAccount(env, key, {
          name: ADMIN_NAME,
          guest: false,
          admin: true,
          password: ADMIN_PASSWORD_HASH,
          vbucks: ADMIN_VBUCKS,
          items: ADMIN_ITEMS.slice(),
          rest: {},
          createdAt: now,
          lastSeen: now
        });
        return;
      }
      const merged = {
        ...old,
        name: ADMIN_NAME,
        guest: false,
        admin: true,
        password: typeof old.password === 'string' ? old.password : ADMIN_PASSWORD_HASH,
        vbucks: Math.max(Number(old.vbucks) || 0, ADMIN_VBUCKS),
        items: ADMIN_ITEMS.slice(),
        rest: old.rest && typeof old.rest === 'object' ? old.rest : {}
      };
      if (JSON.stringify(old) !== JSON.stringify(merged)) await saveAccount(env, key, merged);
    })().catch((err) => {
      adminReady = null;
      throw err;
    });
  }
  return adminReady;
}

async function readToken(env, token) {
  if (typeof token !== 'string' || token.length > 512) return null;
  const dot = token.lastIndexOf('.');
  if (dot < 1) return null;
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  try {
    const key = await getSigningKey(env);
    const expectedBuf = await crypto.subtle.sign('HMAC', key, encoder.encode(payload));
    if (!safeEqual(sig, bytesToB64url(new Uint8Array(expectedBuf)))) return null;
    const data = JSON.parse(decoder.decode(b64urlToBytes(payload)));
    if (typeof data.k !== 'string' || typeof data.e !== 'number' || data.e < Date.now()) return null;
    const account = await getAccount(env, data.k);
    if (!account) return null;
    return { key: data.k, account };
  } catch {
    return null;
  }
}

async function currentAccount(env, request) {
  const token = parseCookies(request)[COOKIE_NAME];
  return token ? readToken(env, token) : null;
}

function authCookie(token, request) {
  const secure = new URL(request.url).protocol === 'https:';
  return `${COOKIE_NAME}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${secure ? '; Secure' : ''}`;
}

function clearedCookie(request) {
  const secure = new URL(request.url).protocol === 'https:';
  return `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`;
}

async function derivePasswordBits(password, salt, iterations) {
  const baseKey = await crypto.subtle.importKey(
    'raw',
    encoder.encode(password),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  return crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    baseKey,
    256
  );
}

async function hashPassword(password) {
  const salt = randomBytes(16);
  const bits = await derivePasswordBits(password, salt, PBKDF2_ITERATIONS);
  return `pbkdf2$${PBKDF2_ITERATIONS}$${bytesToB64url(salt)}$${bytesToB64url(new Uint8Array(bits))}`;
}

async function verifyPassword(password, stored) {
  if (typeof stored !== 'string') return false;
  try {
    const parts = stored.split('$');
    if (parts.length !== 4 || parts[0] !== 'pbkdf2') return false;
    const iterations = Number(parts[1]);
    if (!Number.isInteger(iterations) || iterations < 1 || iterations > PBKDF2_ITERATIONS) return false;
    const salt = b64urlToBytes(parts[2]);
    const want = b64urlToBytes(parts[3]);
    const got = new Uint8Array(await derivePasswordBits(password, salt, iterations));
    return bytesEqual(got, want);
  } catch {
    return false;
  }
}

function authView(account) {
  return {
    name: account ? account.name : null,
    check: '',
    guest: account ? Boolean(account.guest) : false
  };
}

async function handleAuth(request, env) {
  await ensureSchema(env);
  await ensureAdminAccount(env);
  const method = request.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD') {
    const auth = await currentAccount(env, request);
    return jsonResponse(authView(auth ? auth.account : null));
  }
  if (method !== 'POST') return textResponse('Method not allowed', 405);

  let body;
  try {
    body = await readJson(request);
  } catch (err) {
    return jsonResponse({ error: 'net' }, err.status || 400);
  }

  const action = body.do;
  if (action === 'logout') {
    return jsonResponse({ ok: true }, 200, { 'Set-Cookie': clearedCookie(request) });
  }

  if (action === 'guest') {
    if (!rateLimit(request, 'guest', 30, 10 * 60 * 1000).ok) return jsonResponse({ error: 'full' });
    let name = null;
    for (let i = 0; i < 50; i += 1) {
      const candidate = `Guest${randomInt(10000, 100000)}`;
      if (await getAccount(env, candidate.toLowerCase())) continue;
      const now = new Date().toISOString();
      const account = {
        name: candidate,
        guest: true,
        password: null,
        createdAt: now,
        lastSeen: now
      };
      if (await insertAccount(env, candidate.toLowerCase(), account)) {
        name = candidate;
        break;
      }
    }
    if (!name) return jsonResponse({ error: 'full' });
    const token = await signToken(env, name.toLowerCase());
    return jsonResponse({ name }, 200, { 'Set-Cookie': authCookie(token, request) });
  }

  if (action === 'create' || action === 'login') {
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    const key = name.toLowerCase();

    if (action === 'create') {
      const limited = rateLimit(request, 'create', 10, 10 * 60 * 1000);
      if (!limited.ok) return jsonResponse({ error: 'wait', wait: limited.retryAfter });
      if (!/^[A-Za-z0-9_-]{3,18}$/.test(name)) return jsonResponse({ error: 'name' });
      if (RESERVED_NAMES.has(key)) return jsonResponse({ error: 'rude' });
      if (password.length < 8 || password.length > 128) return jsonResponse({ error: 'password' });
      if (await getAccount(env, key)) return jsonResponse({ error: 'taken' });
      const now = new Date().toISOString();
      const account = {
        name,
        guest: false,
        password: await hashPassword(password),
        createdAt: now,
        lastSeen: now
      };
      if (!(await insertAccount(env, key, account))) return jsonResponse({ error: 'taken' });
      const token = await signToken(env, key);
      return jsonResponse({ name }, 200, { 'Set-Cookie': authCookie(token, request) });
    }

    const limited = rateLimit(request, 'login', 30, 10 * 60 * 1000);
    if (!limited.ok) return jsonResponse({ error: 'wait', wait: limited.retryAfter });

    const account = await getAccount(env, key);
    if (!account || !account.password || !(await verifyPassword(password, account.password))) {
      return jsonResponse({ error: 'wrong' });
    }
    account.lastSeen = new Date().toISOString();
    await saveAccount(env, key, account);
    const token = await signToken(env, key);
    return jsonResponse({ name: account.name }, 200, { 'Set-Cookie': authCookie(token, request) });
  }

  return jsonResponse({ error: 'net' }, 400);
}

/* ------------------------------------------------------------------ */
/* Traffic tracker (visits + heartbeats)                               */
/* ------------------------------------------------------------------ */

let lastVisitorPrune = 0;

async function pruneTraffic(env, now) {
  if (now - lastVisitorPrune < 3600000) return;
  lastVisitorPrune = now;
  try {
    await env.DB.batch([
      env.DB.prepare('DELETE FROM visitors WHERE last < ?').bind(now - 7 * 86400000),
      env.DB.prepare('DELETE FROM events WHERE id NOT IN (SELECT id FROM events ORDER BY id DESC LIMIT 100)')
    ]);
  } catch (err) {
    lastVisitorPrune = 0;
    console.error('traffic prune error', err);
  }
}

async function recordTraffic(env, body) {
  const id = typeof body.id === 'string' ? body.id.trim().slice(0, 96) : '';
  const action = typeof body.a === 'string' ? body.a : 'hb';
  if (!id) return { ok: false };
  await ensureSchema(env);
  const now = Date.now();
  const prev = await env.DB.prepare('SELECT last FROM visitors WHERE id = ?').bind(id).first();
  const fresh = Boolean(prev) && now - Number(prev.last) <= VISITOR_STALE_MS;
  // Heartbeats inside the active window need no write and do not add visits.
  if (fresh) return { ok: true };

  const tasks = [];
  if (action === 'visit') {
    tasks.push(
      env.DB.prepare(
        "INSERT INTO meta(key, value) VALUES('visits_total', '1') " +
        "ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1"
      ),
      env.DB.prepare(
        "INSERT INTO meta(key, value) VALUES(?, '1') " +
        "ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1"
      ).bind(`visit:${todayKey()}`),
      env.DB.prepare('INSERT INTO events(at) VALUES(?)').bind(new Date(now).toISOString())
    );
  }
  tasks.push(
    env.DB.prepare(
      'INSERT INTO visitors(id, last) VALUES(?, ?) ON CONFLICT(id) DO UPDATE SET last = excluded.last'
    ).bind(id, now)
  );
  await env.DB.batch(tasks);
  return { ok: true };
}

async function trafficSnapshot(env) {
  await ensureSchema(env);
  const now = Date.now();
  await pruneTraffic(env, now);
  const row = await env.DB.prepare(
    'SELECT ' +
    '(SELECT COUNT(*) FROM visitors WHERE last > ?) AS active, ' +
    "(SELECT value FROM meta WHERE key = 'visits_total') AS total, " +
    '(SELECT value FROM meta WHERE key = ?) AS todayCount'
  ).bind(now - VISITOR_STALE_MS, `visit:${todayKey()}`).first();
  const recent = await env.DB.prepare('SELECT at FROM events ORDER BY id DESC LIMIT 30').all();
  return {
    activeVisitors: Number(row?.active) || 0,
    players: 0,
    regions: {},
    servers: [{ region: 'eu', players: 0, matches: 0, updatedAt: now }],
    totalVisits: Number(row?.total) || 0,
    visitsToday: Number(row?.todayCount) || 0,
    events: (recent.results || []).map((event) => ({ at: event.at, kind: 'visit' }))
  };
}

/* ------------------------------------------------------------------ */
/* Static files through the asset binding                              */
/* ------------------------------------------------------------------ */

function safeRelativePath(value) {
  if (typeof value !== 'string' || !value || value.includes('\0') || value.includes('\\')) return null;
  const parts = value.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..' || part === '__proto__')) return null;
  return parts.map((part) => encodeURIComponent(part)).join('/');
}

function parseByteRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!match || (match[1] === '' && match[2] === '')) return null;
  let start;
  let end;
  if (match[1] === '') {
    const suffix = Number(match[2]);
    if (!Number.isFinite(suffix) || suffix <= 0) return 'invalid';
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === '' ? size - 1 : Math.min(size - 1, Number(match[2]));
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size || size <= 0) {
    return 'invalid';
  }
  return { start, end };
}

async function assetResponse(env, request, assetPath, cacheControl) {
  const assetRequest = new Request(new URL(assetPath, request.url).toString(), request);
  const res = await env.ASSETS.fetch(assetRequest);
  const headers = { 'X-Content-Type-Options': 'nosniff' };
  const carries = res.status >= 200 && res.status < 400;
  if (carries && cacheControl) headers['Cache-Control'] = cacheControl;
  if (res.status === 200) headers['Accept-Ranges'] = 'bytes';

  const rangeHeader = request.headers.get('range');
  if (rangeHeader && res.status === 200) {
    const lenHeader = res.headers.get('content-length');
    let size = lenHeader !== null && Number.isFinite(Number(lenHeader)) ? Number(lenHeader) : null;
    let bytes = null;
    if (request.method !== 'HEAD') {
      bytes = new Uint8Array(await res.arrayBuffer());
      size = bytes.length;
    }
    if (size !== null) {
      const parsed = parseByteRange(rangeHeader, size);
      if (parsed === 'invalid') {
        return new Response(null, {
          status: 416,
          headers: {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'no-store',
            'Content-Range': `bytes */${size}`,
            'X-Content-Type-Options': 'nosniff'
          }
        });
      }
      if (parsed) {
        const outHeaders = new Headers(res.headers);
        for (const [key, value] of Object.entries(headers)) outHeaders.set(key, value);
        outHeaders.delete('Content-Encoding');
        outHeaders.set('Content-Range', `bytes ${parsed.start}-${parsed.end}/${size}`);
        outHeaders.set('Content-Length', String(parsed.end - parsed.start + 1));
        const body = request.method === 'HEAD' ? null : bytes.subarray(parsed.start, parsed.end + 1);
        return new Response(body, { status: 206, statusText: 'Partial Content', headers: outHeaders });
      }
      if (bytes) {
        const outHeaders = new Headers(res.headers);
        for (const [key, value] of Object.entries(headers)) outHeaders.set(key, value);
        outHeaders.delete('Content-Encoding');
        outHeaders.set('Content-Length', String(bytes.length));
        return new Response(bytes, { status: 200, headers: outHeaders });
      }
    }
  }

  const out = new Response(res.body, res);
  for (const [key, value] of Object.entries(headers)) out.headers.set(key, value);
  return out;
}

async function handleGameUi(request, env, pathname, prefix) {
  const rel = pathname.slice(prefix.length);
  const relEncoded = safeRelativePath(rel);
  if (!relEncoded) return textResponse('Not found', 404);
  const isPublic = PUBLIC_UI.has(rel);
  if (!isPublic) {
    const auth = await currentAccount(env, request);
    if (!auth) return textResponse('Log in first.', 401, 'text/plain;charset=UTF-8');
  }
  return assetResponse(
    env,
    request,
    `/assets/ui/${relEncoded}`,
    isPublic ? 'public, max-age=2592000, immutable' : 'private, max-age=604800'
  );
}

/* ------------------------------------------------------------------ */
/* Batched asset reads (used by the service worker)                   */
/* ------------------------------------------------------------------ */

const UI_NAME_RE = /^[a-z0-9][a-z0-9._-]*$/i;
const MAX_UI_BATCH_FILES = 48;
const MAX_UI_BATCH_BYTES = 24 * 1024 * 1024;

function concatParts(parts) {
  let outLen = 0;
  for (const part of parts) outLen += part.length;
  const out = new Uint8Array(outLen);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return { out, lengths: parts.map((part) => part.length).join(',') };
}

function batchResponse(out, lengths) {
  return new Response(out, {
    status: 200,
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(out.length),
      'X-Vanta-Lengths': lengths,
      'Cache-Control': 'no-store'
    }
  });
}

async function handleUiBatch(request, env) {
  if (request.method.toUpperCase() !== 'POST') return textResponse('Method not allowed', 405);
  let body;
  try {
    body = await readJson(request);
  } catch (err) {
    return jsonResponse({ error: 'net' }, err.status || 400);
  }
  const files = Array.isArray(body.files) ? body.files : [];
  if (!files.length || files.length > MAX_UI_BATCH_FILES) return jsonResponse({ error: 'bad_files' }, 400);
  for (const name of files) {
    if (typeof name !== 'string' || !UI_NAME_RE.test(name)) return jsonResponse({ error: 'bad_files' }, 400);
  }
  if (new Set(files).size !== files.length) return jsonResponse({ error: 'bad_files' }, 400);
  if (files.some((name) => !PUBLIC_UI.has(name))) {
    const auth = await currentAccount(env, request);
    if (!auth) return textResponse('Log in first.', 401, 'text/plain;charset=UTF-8');
  }
  try {
    const parts = await Promise.all(
      files.map(async (name) => {
        const url = new URL(`/assets/ui/${name}`, request.url).toString();
        const res = await env.ASSETS.fetch(new Request(url));
        if (!res || res.status !== 200) {
          throw Object.assign(new Error(`asset ${res ? res.status : 0}`), { status: 404 });
        }
        return new Uint8Array(await res.arrayBuffer());
      })
    );
    const total = parts.reduce((sum, part) => sum + part.length, 0);
    if (total > MAX_UI_BATCH_BYTES) return jsonResponse({ error: 'too_large' }, 413);
    const merged = concatParts(parts);
    return batchResponse(merged.out, merged.lengths);
  } catch (err) {
    return jsonResponse({ error: 'asset' }, err.status || 502);
  }
}

/* ------------------------------------------------------------------ */
/* Small WebSocket channel for the friends/lobby view                  */
/* ------------------------------------------------------------------ */

const socialClients = new Set();

function wsSend(client, message) {
  const ws = client.ws;
  try {
    if (ws.readyState === 1) {
      ws.send(JSON.stringify(message));
    }
  } catch {
    /* socket is already gone */
  }
}

function socialSnapshot(client) {
  return {
    t: 'state',
    me: client.name,
    party: {
      lead: client.name,
      team: client.team,
      fill: client.fill,
      seats: 4,
      region: client.region,
      members: [{ n: client.name, m: client.team, r: client.region, v: 0, s: 1, rdy: false }]
    },
    friends: [],
    asks: [],
    invites: []
  };
}

function socialProgress(account) {
  const progress = {
    t: 'progress',
    v: Number(account?.vbucks) || 0,
    items: Array.isArray(account?.items) ? account.items : [],
    rest: account?.rest && typeof account.rest === 'object' ? account.rest : {},
    login:
      account?.login && typeof account.login === 'object'
        ? account.login
        : { can: false, next: 1, day: 0, streak: 0 },
    gifts: Array.isArray(account?.gifts) ? account.gifts : [],
    guest: Boolean(account?.guest)
  };
  if (account?.prefs || account?.worn) {
    progress.first = true;
    if (account.prefs) progress.prefs = account.prefs;
    if (account.worn) progress.worn = account.worn;
  }
  if (account?.career) progress.d = account.career;
  if (account?.two) progress.two = account.two;
  return progress;
}

function broadcastPeople() {
  const online = [...socialClients].filter((client) => client.name);
  const message = {
    t: 'people',
    on: online.length,
    nq: 0,
    np: 0,
    q: [],
    p: []
  };
  for (const client of online) wsSend(client, message);
}

function queueProfilePatch(client, env, patch) {
  if (!client.account || !client.key || !Object.keys(patch).length) return;
  client.saveChain = client.saveChain.then(async () => {
    if (JSON.stringify(patch).length > 100 * 1024) return;
    Object.assign(client.account, patch);
    client.account.lastSeen = new Date().toISOString();
    try {
      await saveAccount(env, client.key, client.account);
    } catch (err) {
      console.error('profile save error', err);
    }
  }).catch((err) => console.error('profile queue error', err));
}

async function handleSocialMessage(client, env, raw) {
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    return;
  }
  if (!msg || typeof msg !== 'object' || typeof msg.t !== 'string') return;

  switch (msg.t) {
    case 'hello':
      if (client.name) {
        wsSend(client, socialSnapshot(client));
        wsSend(client, socialProgress(client.account));
        broadcastPeople();
      }
      break;
    case 'ping':
      wsSend(client, { t: 'pong', c: msg.c });
      break;
    case 'mode':
      if (typeof msg.team === 'number' && [1, 2, 4].includes(msg.team)) client.team = msg.team;
      if (typeof msg.fill === 'boolean') client.fill = msg.fill;
      if (client.name) wsSend(client, socialSnapshot(client));
      break;
    case 'keep': {
      const patch = {};
      if (msg.prefs && typeof msg.prefs === 'object' && !Array.isArray(msg.prefs)) patch.prefs = msg.prefs;
      if (msg.worn && typeof msg.worn === 'object' && !Array.isArray(msg.worn)) patch.worn = msg.worn;
      queueProfilePatch(client, env, patch);
      break;
    }
    case 'import': {
      const patch = {};
      if (msg.d && typeof msg.d === 'object' && !Array.isArray(msg.d) && Object.keys(msg.d).length) {
        patch.career = msg.d;
      }
      if (msg.two && typeof msg.two === 'object' && !Array.isArray(msg.two) && Object.keys(msg.two).length) {
        patch.two = msg.two;
      }
      queueProfilePatch(client, env, patch);
      break;
    }
    case 'buy':
      wsSend(client, { t: 'bought', id: msg.id, ok: false, why: 'shop' });
      break;
    case 'code':
      wsSend(client, { t: 'code', ok: false, why: 'none' });
      break;
    case 'board':
      wsSend(client, { t: 'board', m: msg.m, s: msg.s, f: msg.f, rows: [] });
      break;
    default:
      // Friends, voice and the online queue are not available in this clone.
      break;
  }
}

async function handleWebSocket(request, env, pathname) {
  // Only the lobby/friends channel is emulated. Match servers are refused on
  // purpose so the client uses its built-in offline solo mode with bots.
  if (pathname !== '/ws/social') return textResponse('Service unavailable', 503);
  if ((request.headers.get('upgrade') || '').toLowerCase() !== 'websocket') {
    return textResponse('Upgrade required', 426);
  }

  const auth = await currentAccount(env, request);
  const account = auth ? auth.account : null;
  const pair = new WebSocketPair();
  const [clientSocket, serverSocket] = Object.values(pair);
  serverSocket.accept();

  const client = {
    ws: serverSocket,
    key: auth ? auth.key : null,
    account,
    name: account ? account.name : null,
    team: 1,
    fill: true,
    region: 'eu',
    saveChain: Promise.resolve()
  };
  socialClients.add(client);

  serverSocket.addEventListener('message', (event) => {
    if (typeof event.data !== 'string') return;
    handleSocialMessage(client, env, event.data).catch((err) => console.error('social message error', err));
  });

  const cleanup = () => {
    if (socialClients.delete(client)) broadcastPeople();
  };
  serverSocket.addEventListener('close', cleanup);
  serverSocket.addEventListener('error', cleanup);

  return new Response(null, { status: 101, webSocket: clientSocket });
}

/* ------------------------------------------------------------------ */
/* HTTP routing                                                        */
/* ------------------------------------------------------------------ */

async function route(request, env) {
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return textResponse('Bad request', 400);
  }

  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return textResponse('Bad request', 400);
  }

  const method = request.method.toUpperCase();
  const isRead = method === 'GET' || method === 'HEAD';

  if (pathname.startsWith('/ws/')) return handleWebSocket(request, env, pathname);

  if (pathname === '/api/auth') {
    if (!isRead && method !== 'POST') return textResponse('Method not allowed', 405);
    return handleAuth(request, env).catch((err) => {
      console.error('auth error', err);
      return jsonResponse({ error: 'net' }, 500);
    });
  }

  if (pathname === '/api/traffic') {
    if (method === 'POST') {
      if (!rateLimit(request, 'traffic', 120, 60 * 1000).ok) return jsonResponse({ ok: false });
      try {
        const body = await readJson(request);
        return jsonResponse(await recordTraffic(env, body));
      } catch (err) {
        return jsonResponse({ ok: false }, err.status || 400);
      }
    }
    if (!isRead) return textResponse('Method not allowed', 405);
    return jsonResponse(await trafficSnapshot(env));
  }

  if (pathname === '/api/game/version') {
    if (!isRead) return textResponse('Method not allowed', 405);
    // A same-origin base keeps the mirror working behind any proxy or hostname.
    return jsonResponse({ ...VERSION_PAYLOAD, cdn: '/game' });
  }

  if (pathname === '/api/game/report') {
    return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
  }

  if (pathname === '/api/game/ui-batch') {
    return handleUiBatch(request, env).catch((err) => {
      console.error('ui batch error', err);
      return jsonResponse({ error: 'net' }, 500);
    });
  }

  if (pathname.startsWith('/api/game/ui/')) {
    if (!isRead) return textResponse('Method not allowed', 405);
    return handleGameUi(request, env, pathname, '/api/game/ui/');
  }

  if (pathname.startsWith('/api/') && !pathname.startsWith('/api/game/')) {
    return jsonResponse({ error: 'not_found' }, 404);
  }

  if (!isRead) return textResponse('Method not allowed', 405);

  if (pathname === '/' || pathname === '/index.html') {
    return assetResponse(env, request, '/', 'no-cache');
  }

  if (pathname === '/robots.txt') {
    const body = `User-Agent: *\nAllow: /\nDisallow: /api/\n\nSitemap: ${url.origin}/sitemap.xml\n`;
    return textResponse(body, 200, 'text/plain; charset=utf-8');
  }

  if (pathname === '/sitemap.xml') {
    const body =
      '<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
      `<url><loc>${url.origin}/</loc></url>\n` +
      '</urlset>\n';
    return textResponse(body, 200, 'application/xml; charset=utf-8');
  }

  if (pathname === '/sw.js') {
    return assetResponse(env, request, '/sw.js', 'no-cache');
  }
  if (pathname === '/icon.png' || pathname === '/favicon.ico') {
    return assetResponse(env, request, '/icon.png', 'public, max-age=86400');
  }
  if (pathname === '/apple-icon.png' || pathname === '/opengraph-image.jpg') {
    return assetResponse(env, request, pathname, 'public, max-age=86400');
  }

  const rootName = pathname.slice(1);
  if (ROOT_ASSETS.has(rootName)) {
    const cache = rootName.endsWith('.bin')
      ? 'public, max-age=31536000, immutable'
      : 'public, max-age=86400';
    return assetResponse(env, request, `/assets/root/${rootName}`, cache);
  }

  // Chunk names contain a content hash; keep them cached across visits. Rename a
  // chunk file when its contents change: browser HTTP caches keep immutable files
  // even when sw.js or its cache name changes.
  if (pathname.startsWith('/_next/static/chunks/')) {
    const relEncoded = safeRelativePath(pathname.slice('/_next/static/chunks/'.length));
    if (!relEncoded) return textResponse('Not found', 404);
    return assetResponse(env, request, `/_next/static/chunks/${relEncoded}`, 'public, max-age=31536000, immutable');
  }

  if (pathname.startsWith('/api/game/')) {
    const relEncoded = safeRelativePath(pathname.slice('/api/game/'.length));
    if (!relEncoded) return textResponse('Not found', 404);
    return assetResponse(env, request, `/api/game/${relEncoded}`, 'public, max-age=31536000, immutable');
  }

  if (pathname.startsWith('/game/ui/')) {
    return handleGameUi(request, env, pathname, '/game/ui/');
  }

  if (pathname.startsWith('/game/')) {
    const relEncoded = safeRelativePath(pathname.slice('/game/'.length));
    if (!relEncoded) return textResponse('Not found', 404);
    return assetResponse(env, request, `/api/game/${relEncoded}`, 'public, max-age=31536000, immutable');
  }

  // Unknown paths without a file extension go to the single-page app.
  const base = pathname.slice(pathname.lastIndexOf('/') + 1);
  if (!base.includes('.')) return assetResponse(env, request, '/', 'no-cache');
  return textResponse('Not found', 404);
}

export default {
  async fetch(request, env) {
    try {
      return await route(request, env);
    } catch (err) {
      console.error('request error', err && err.stack ? err.stack : err);
      return textResponse('Server error', 500);
    }
  }
};
