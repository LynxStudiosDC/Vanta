'use strict';

/*
 * Vanta local clone server.
 *
 * Serves the captured Next.js page, the mirrored game files (HTTP range
 * requests included), and a small local backend for accounts, traffic stats
 * and lobby presence. No external packages are needed.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = path.join(ROOT, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const PORT = Number(process.env.PORT) || 3003;
const HOST = process.env.HOST || '0.0.0.0';

const COOKIE_NAME = 'vanta';
const SESSION_DAYS = 30;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.otf': 'font/otf',
  '.ttf': 'font/ttf',
  '.woff2': 'font/woff2',
  '.mp4': 'video/mp4',
  '.bin': 'application/octet-stream'
};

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

/* ------------------------------------------------------------------ */
/* Persistent local data: accounts, signing secret and visit counters. */
/* ------------------------------------------------------------------ */

fs.mkdirSync(DATA_DIR, { recursive: true });

function todayKey() {
  return new Date().toISOString().slice(0, 10);
}

function loadDb() {
  const blank = {
    secret: crypto.randomBytes(32).toString('hex'),
    accounts: {},
    visits: { date: todayKey(), today: 0, total: 0 }
  };
  try {
    const raw = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    return {
      secret: typeof raw.secret === 'string' && raw.secret.length >= 32 ? raw.secret : blank.secret,
      accounts: raw.accounts && typeof raw.accounts === 'object' ? raw.accounts : {},
      visits: {
        date: raw.visits?.date || todayKey(),
        today: Number(raw.visits?.today) || 0,
        total: Number(raw.visits?.total) || 0
      }
    };
  } catch {
    return blank;
  }
}

const db = loadDb();

function saveDb() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DB_FILE);
}

if (!fs.existsSync(DB_FILE)) saveDb();

/* ------------------------------------------------------------------ */
/* Admin account: VantaAdmin starts with every item and many V-Bucks. */
/* ------------------------------------------------------------------ */

const ADMIN_NAME = 'VantaAdmin';
const ADMIN_PASSWORD_HASH = '958688a4144718a11d0afb1d51d75704:b2faf092c5d2dff7c99e3414b4c562db09996eef9949481408edcb5f7b51654c1f7b7d22038ef32a542fd90a413adb13d8162ee7259799525dd191763fa102be';
const ADMIN_VBUCKS = 100000;
const ADMIN_ITEMS = ["BoltonPickaxe", "CID_001_Athena_Commando_F_Default", "CID_002_Athena_Commando_F_Default", "CID_003_Athena_Commando_F_Default", "CID_004_Athena_Commando_F_Default", "CID_005_Athena_Commando_M_Default", "CID_006_Athena_Commando_M_Default", "CID_007_Athena_Commando_M_Default", "CID_008_Athena_Commando_M_Default", "CID_009_Athena_Commando_M", "CID_010_Athena_Commando_M", "CID_011_Athena_Commando_M", "CID_012_Athena_Commando_M", "CID_013_Athena_Commando_F", "CID_014_Athena_Commando_F", "CID_015_Athena_Commando_F", "CID_016_Athena_Commando_F", "CID_017_Athena_Commando_M", "CID_018_Athena_Commando_M", "CID_019_Athena_Commando_M", "CID_020_Athena_Commando_M", "CID_021_Athena_Commando_F", "CID_022_Athena_Commando_F", "CID_023_Athena_Commando_F", "CID_024_Athena_Commando_F", "CID_025_Athena_Commando_M", "CID_026_Athena_Commando_M", "CID_027_Athena_Commando_F", "CID_028_Athena_Commando_F", "CID_029_Athena_Commando_F_Halloween", "CID_030_Athena_Commando_M_Halloween", "CID_031_Athena_Commando_Frisk", "CID_032_Athena_Commando_Chara", "DefaultGlider", "DefaultPickaxe", "Duo_Umbrella", "EID_DanceMoves", "EID_GunShow", "EID_RideThePony", "FounderGlider", "FounderUmbrella", "Glider_Bold", "Glider_Flames", "Glider_FlowerPOwer", "Glider_ID_001", "Glider_MiG", "Glider_Military", "Glider_Prismatic", "Glider_RoadTrip", "Glider_Stealth", "Glider_Venom", "Glider_Voyager", "Glider_Warthog", "HalloweenScythe", "HappyPickaxe", "Pickaxe_Deathvalley", "Pickaxe_Flamingo", "Pickaxe_Lockjaw", "PreSeasonGlider", "PreSeasonGlider_Elite", "SickleBatPickaxe", "SkiIcePickaxe", "Solo_Umbrella", "SpikyPickaxe", "Squad_Umbrella", "Umbrella_Bronze", "Umbrella_Gold", "Umbrella_Platinum", "Umbrella_Silver"];

function ensureAdminAccount() {
  const key = ADMIN_NAME.toLowerCase();
  const now = new Date().toISOString();
  const old = db.accounts[key];
  const base = old && typeof old === 'object' ? old : {};
  const merged = {
    ...base,
    name: ADMIN_NAME,
    guest: false,
    admin: true,
    password: typeof base.password === 'string' && base.password.includes(':') ? base.password : ADMIN_PASSWORD_HASH,
    vbucks: Math.max(Number(base.vbucks) || 0, ADMIN_VBUCKS),
    items: ADMIN_ITEMS.slice(),
    rest: base.rest && typeof base.rest === 'object' ? base.rest : {},
    createdAt: base.createdAt || now,
    lastSeen: base.lastSeen || now
  };
  if (JSON.stringify(old) !== JSON.stringify(merged)) {
    db.accounts[key] = merged;
    saveDb();
  }
}

ensureAdminAccount();

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function sendJson(res, status, body, headers = {}) {
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': data.length,
    'Cache-Control': 'no-store',
    ...headers
  });
  res.end(data);
}

function sendText(res, status, text, contentType = 'text/plain; charset=utf-8', headers = {}) {
  const data = Buffer.from(text);
  res.writeHead(status, {
    'Content-Type': contentType,
    'Content-Length': data.length,
    'Cache-Control': 'no-store',
    ...headers
  });
  res.end(data);
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        settled = true;
        reject(Object.assign(new Error('Body too large'), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

async function readJson(req) {
  const raw = await readBody(req);
  if (!raw.length) return {};
  try {
    const data = JSON.parse(raw.toString('utf8'));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch {
    throw Object.assign(new Error('Bad JSON'), { status: 400 });
  }
}

function parseCookies(req) {
  const out = {};
  const header = req.headers.cookie;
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

function b64url(input) {
  return Buffer.from(input).toString('base64url');
}

function signToken(accountKey) {
  const payload = b64url(JSON.stringify({ k: accountKey, e: Date.now() + SESSION_DAYS * 86400000 }));
  const sig = crypto.createHmac('sha256', db.secret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function readToken(token) {
  if (typeof token !== 'string' || token.length > 512) return null;
  const dot = token.lastIndexOf('.');
  if (dot < 1) return null;
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = crypto.createHmac('sha256', db.secret).update(payload).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let data;
  try {
    data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (typeof data.k !== 'string' || typeof data.e !== 'number' || data.e < Date.now()) return null;
  return db.accounts[data.k] ?? null;
}

function currentAccount(req) {
  const token = parseCookies(req)[COOKIE_NAME];
  return token ? readToken(token) : null;
}

function authCookie(token) {
  return `${COOKIE_NAME}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}`;
}

function clearedCookie() {
  return `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
}

function hashPassword(password, saltHex = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(password, Buffer.from(saltHex, 'hex'), 64).toString('hex');
  return `${saltHex}:${hash}`;
}

function verifyPassword(password, stored) {
  if (typeof stored !== 'string') return false;
  const [saltHex, wantHex] = stored.split(':');
  if (!saltHex || !wantHex) return false;
  try {
    const got = crypto.scryptSync(password, Buffer.from(saltHex, 'hex'), 64);
    const want = Buffer.from(wantHex, 'hex');
    return got.length === want.length && crypto.timingSafeEqual(got, want);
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

/* ------------------------------------------------------------------ */
/* Local traffic tracker (visits + heartbeats)                         */
/* ------------------------------------------------------------------ */

const traffic = {
  visitors: new Map(),
  events: []
};

const VISIT_TIMEOUT_MS = 180_000;
const VISIT_EVENT = 'visit';

function pushTrafficEvent(kind, extra = {}) {
  traffic.events.push({ at: new Date().toISOString(), kind, ...extra });
  if (traffic.events.length > 40) traffic.events.splice(0, traffic.events.length - 40);
}

function bumpVisitCounter() {
  db.visits.total += 1;
  const today = todayKey();
  if (db.visits.date !== today) {
    db.visits.date = today;
    db.visits.today = 0;
  }
  db.visits.today += 1;
  saveDb();
}

function pruneVisitors(now = Date.now()) {
  for (const [id, info] of traffic.visitors) {
    if (now - info.last > VISIT_TIMEOUT_MS) traffic.visitors.delete(id);
  }
}

function trafficSnapshot() {
  const now = Date.now();
  pruneVisitors(now);
  const activeVisitors = traffic.visitors.size;
  const today = todayKey();
  if (db.visits.date !== today) {
    db.visits.date = today;
    db.visits.today = 0;
    saveDb();
  }
  return {
    activeVisitors,
    players: 0,
    regions: {},
    servers: [{ region: 'eu', players: 0, matches: 0, updatedAt: now }],
    totalVisits: db.visits.total,
    visitsToday: db.visits.today,
    events: traffic.events.slice().reverse().slice(0, 30)
  };
}

function handleTrafficPost(body) {
  const id = typeof body.id === 'string' ? body.id.trim().slice(0, 96) : '';
  const action = typeof body.a === 'string' ? body.a : 'hb';
  if (!id) return { ok: false };
  const now = Date.now();
  const known = traffic.visitors.has(id);
  if (!known && action === 'visit') {
    bumpVisitCounter();
    pushTrafficEvent(VISIT_EVENT);
  }
  traffic.visitors.set(id, { last: now, since: known ? traffic.visitors.get(id).since : now });
  pruneVisitors(now);
  return { ok: true };
}

setInterval(() => pruneVisitors(), 30_000).unref();

/* ------------------------------------------------------------------ */
/* Auth API                                                            */
/* ------------------------------------------------------------------ */

async function handleAuth(req, res) {
  if (req.method === 'GET') {
    const account = currentAccount(req);
    return sendJson(res, 200, authView(account));
  }
  if (req.method !== 'POST') {
    return sendText(res, 405, 'Method not allowed');
  }

  let body;
  try {
    body = await readJson(req);
  } catch (err) {
    return sendJson(res, err.status || 400, { error: 'net' });
  }

  const action = body.do;
  if (action === 'logout') {
    return sendJson(res, 200, { ok: true }, { 'Set-Cookie': clearedCookie() });
  }

  if (action === 'guest') {
    let name;
    for (let i = 0; i < 50; i += 1) {
      name = `Guest${crypto.randomInt(10000, 100000)}`;
      if (!db.accounts[name.toLowerCase()]) break;
      name = null;
    }
    if (!name) return sendJson(res, 200, { error: 'full' });
    const key = name.toLowerCase();
    db.accounts[key] = {
      name,
      guest: true,
      password: null,
      createdAt: new Date().toISOString(),
      lastSeen: new Date().toISOString()
    };
    saveDb();
    return sendJson(res, 200, { name }, { 'Set-Cookie': authCookie(signToken(key)) });
  }

  if (action === 'create' || action === 'login') {
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    const key = name.toLowerCase();

    if (action === 'create') {
      if (!/^[A-Za-z0-9_-]{3,18}$/.test(name)) return sendJson(res, 200, { error: 'name' });
      if (RESERVED_NAMES.has(key)) return sendJson(res, 200, { error: 'rude' });
      if (password.length < 8 || password.length > 128) return sendJson(res, 200, { error: 'password' });
      if (db.accounts[key]) return sendJson(res, 200, { error: 'taken' });
      db.accounts[key] = {
        name,
        guest: false,
        password: hashPassword(password),
        createdAt: new Date().toISOString(),
        lastSeen: new Date().toISOString()
      };
      saveDb();
      return sendJson(res, 200, { name }, { 'Set-Cookie': authCookie(signToken(key)) });
    }

    const account = db.accounts[key];
    if (!account || !account.password || !verifyPassword(password, account.password)) {
      return sendJson(res, 200, { error: 'wrong' });
    }
    account.lastSeen = new Date().toISOString();
    saveDb();
    return sendJson(res, 200, { name: account.name }, { 'Set-Cookie': authCookie(signToken(key)) });
  }

  return sendJson(res, 400, { error: 'net' });
}

/* ------------------------------------------------------------------ */
/* Static file serving with byte ranges                                */
/* ------------------------------------------------------------------ */

function safeResolve(baseDir, relativePath) {
  if (!relativePath || relativePath.includes('\0')) return null;
  const full = path.resolve(baseDir, '.' + (relativePath.startsWith('/') ? relativePath : '/' + relativePath));
  if (full !== baseDir && !full.startsWith(baseDir + path.sep)) return null;
  return full;
}

function sendFile(req, res, filePath, options = {}) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return sendText(res, 404, 'Not found');
  }
  if (!stat.isFile()) return sendText(res, 404, 'Not found');

  const ext = path.extname(filePath).toLowerCase();
  const type = options.contentType || MIME[ext] || 'application/octet-stream';
  const etag = `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
  const cacheControl = options.cache || 'public, max-age=0, must-revalidate';

  const headers = {
    'Content-Type': type,
    'Accept-Ranges': 'bytes',
    'Cache-Control': cacheControl,
    'ETag': etag,
    'Last-Modified': stat.mtime.toUTCString(),
    'X-Content-Type-Options': 'nosniff',
    ...(options.headers || {})
  };

  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, headers);
    return res.end();
  }

  let start = 0;
  let end = stat.size - 1;
  let status = 200;

  const range = req.headers.range;
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
    if (match && (match[1] !== '' || match[2] !== '')) {
      if (match[1] === '') {
        const suffix = Number(match[2]);
        start = Math.max(0, stat.size - suffix);
      } else {
        start = Number(match[1]);
        if (match[2] !== '') end = Math.min(stat.size - 1, Number(match[2]));
      }
      if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= stat.size) {
        res.writeHead(416, { ...headers, 'Content-Range': `bytes */${stat.size}` });
        return res.end();
      }
      status = 206;
      headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;
    }
  }

  headers['Content-Length'] = stat.size === 0 ? 0 : end - start + 1;
  res.writeHead(status, headers);
  if (req.method === 'HEAD' || stat.size === 0) return res.end();

  const stream = fs.createReadStream(filePath, { start, end });
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

function resolveStatic(pathname) {
  // Chunk names contain a content hash; keep them cached across visits. Rename a
  // chunk file when its contents change: browser HTTP caches keep immutable files
  // even when sw.js or its cache name changes.
  if (pathname.startsWith('/_next/static/chunks/')) {
    return {
      file: safeResolve(path.join(PUBLIC_DIR, '_next/static/chunks'), pathname.slice('/_next/static/chunks/'.length)),
      cache: 'public, max-age=31536000, immutable'
    };
  }

  if (pathname === '/sw.js') {
    return { file: path.join(PUBLIC_DIR, 'sw.js'), cache: 'no-cache' };
  }

  // Mirrored game files: manifest, layouts, packs, chunks
  if (pathname.startsWith('/api/game/')) {
    const rest = pathname.slice('/api/game/'.length);
    if (rest === 'version' || rest === 'report' || rest.startsWith('ui/')) return null;
    if (rest === '__proto__' || rest.includes('..')) return null;
    return {
      file: safeResolve(path.join(PUBLIC_DIR, 'api/game'), rest),
      cache: 'public, max-age=31536000, immutable'
    };
  }
  if (pathname.startsWith('/game/')) {
    const rest = pathname.slice('/game/'.length);
    if (rest === '__proto__' || rest.includes('..')) return null;
    return {
      file: safeResolve(path.join(PUBLIC_DIR, 'api/game'), rest),
      cache: 'public, max-age=31536000, immutable'
    };
  }

  // Root-level engine bundles (the engine requests these without a prefix)
  const rootName = pathname.slice(1);
  if (ROOT_ASSETS.has(rootName)) {
    return {
      file: path.join(PUBLIC_DIR, 'assets/root', rootName),
      cache: rootName.endsWith('.bin')
        ? 'public, max-age=31536000, immutable'
        : 'public, max-age=86400'
    };
  }

  // Icons and social image
  if (pathname === '/icon.png' || pathname === '/favicon.ico') {
    return { file: path.join(PUBLIC_DIR, 'icon.png'), cache: 'public, max-age=86400' };
  }
  if (pathname === '/apple-icon.png') {
    return { file: path.join(PUBLIC_DIR, 'apple-icon.png'), cache: 'public, max-age=86400' };
  }
  if (pathname === '/opengraph-image.jpg') {
    return { file: path.join(PUBLIC_DIR, 'opengraph-image.jpg'), cache: 'public, max-age=86400' };
  }
  if (pathname === '/robots.txt') {
    return { inline: 'User-Agent: *\nAllow: /\nDisallow: /api/\n\nSitemap: /sitemap.xml\n', type: 'text/plain; charset=utf-8' };
  }
  if (pathname === '/sitemap.xml') {
    return {
      inline: '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n<url><loc>/</loc></url>\n</urlset>\n',
      type: 'application/xml; charset=utf-8'
    };
  }

  if (pathname === '/' || pathname === '/index.html') {
    return { file: path.join(PUBLIC_DIR, 'index.html'), cache: 'no-cache' };
  }

  return null;
}

/* ------------------------------------------------------------------ */
/* Batched asset reads (used by the service worker)                   */
/* ------------------------------------------------------------------ */

const UI_NAME_RE = /^[a-z0-9][a-z0-9._-]*$/i;
const MAX_UI_BATCH_FILES = 48;
const MAX_UI_BATCH_BYTES = 24 * 1024 * 1024;

function sendBatch(res, parts) {
  const out = Buffer.concat(parts);
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Length': out.length,
    'X-Vanta-Lengths': parts.map((part) => part.length).join(','),
    'Cache-Control': 'no-store'
  });
  res.end(out);
}

async function handleUiBatch(req, res) {
  if (req.method !== 'POST') return sendText(res, 405, 'Method not allowed');
  let body;
  try {
    body = await readJson(req);
  } catch (err) {
    return sendJson(res, err.status || 400, { error: 'net' });
  }
  const files = Array.isArray(body.files) ? body.files : [];
  if (!files.length || files.length > MAX_UI_BATCH_FILES) return sendJson(res, 400, { error: 'bad_files' });
  for (const name of files) {
    if (typeof name !== 'string' || !UI_NAME_RE.test(name)) return sendJson(res, 400, { error: 'bad_files' });
  }
  if (new Set(files).size !== files.length) return sendJson(res, 400, { error: 'bad_files' });
  if (files.some((name) => !PUBLIC_UI.has(name)) && !currentAccount(req)) {
    return sendText(res, 401, 'Log in first.', 'text/plain;charset=UTF-8');
  }
  try {
    const parts = await Promise.all(
      files.map(async (name) => {
        const file = safeResolve(path.join(PUBLIC_DIR, 'assets/ui'), name);
        if (!file) throw Object.assign(new Error('bad file'), { status: 400 });
        return fs.promises.readFile(file);
      })
    );
    const total = parts.reduce((sum, part) => sum + part.length, 0);
    if (total > MAX_UI_BATCH_BYTES) return sendJson(res, 413, { error: 'too_large' });
    return sendBatch(res, parts);
  } catch (err) {
    return sendJson(res, err.status || 404, { error: 'asset' });
  }
}

/* ------------------------------------------------------------------ */
/* HTTP server                                                         */
/* ------------------------------------------------------------------ */

const server = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    return sendText(res, 400, 'Bad request');
  }

  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return sendText(res, 400, 'Bad request');
  }

  const method = req.method || 'GET';
  const isRead = method === 'GET' || method === 'HEAD';

  // Local API
  if (pathname === '/api/auth') {
    if (!isRead && method !== 'POST') return sendText(res, 405, 'Method not allowed');
    return handleAuth(req, res).catch((err) => {
      console.error('auth error', err);
      if (!res.headersSent) sendJson(res, 500, { error: 'net' });
    });
  }

  if (pathname === '/api/traffic') {
    if (method === 'POST') {
      try {
        const body = await readJson(req);
        return sendJson(res, 200, handleTrafficPost(body));
      } catch (err) {
        return sendJson(res, err.status || 400, { ok: false });
      }
    }
    return sendJson(res, 200, trafficSnapshot());
  }

  if (pathname === '/api/game/version') {
    // A same-origin base keeps the mirror working behind any proxy or hostname.
    return sendJson(res, 200, { ...VERSION_PAYLOAD, cdn: '/game' });
  }

  if (pathname === '/api/game/report') {
    req.resume();
    res.writeHead(204, { 'Cache-Control': 'no-store' });
    return res.end();
  }

  if (pathname === '/api/game/ui-batch') {
    return handleUiBatch(req, res).catch((err) => {
      console.error('ui batch error', err);
      if (!res.headersSent) sendJson(res, 500, { error: 'net' });
    });
  }

  if (pathname.startsWith('/api/game/ui/')) {
    const rel = pathname.slice('/api/game/ui/'.length);
    if (!PUBLIC_UI.has(rel) && !currentAccount(req)) {
      return sendText(res, 401, 'Log in first.', 'text/plain;charset=UTF-8');
    }
    if (!isRead) return sendText(res, 405, 'Method not allowed');
    const file = safeResolve(path.join(PUBLIC_DIR, 'assets/ui'), rel);
    if (!file) return sendText(res, 404, 'Not found');
    return sendFile(req, res, file, {
      cache: PUBLIC_UI.has(rel) ? 'public, max-age=2592000, immutable' : 'private, max-age=604800'
    });
  }

  if (pathname.startsWith('/game/ui/')) {
    if (!isRead) return sendText(res, 405, 'Method not allowed');
    const rel = pathname.slice('/game/ui/'.length);
    if (rel === '__proto__' || rel.includes('..')) return sendText(res, 404, 'Not found');
    if (!PUBLIC_UI.has(rel) && !currentAccount(req)) {
      return sendText(res, 401, 'Log in first.', 'text/plain;charset=UTF-8');
    }
    const file = safeResolve(path.join(PUBLIC_DIR, 'assets/ui'), rel);
    if (!file) return sendText(res, 404, 'Not found');
    return sendFile(req, res, file, {
      cache: PUBLIC_UI.has(rel) ? 'public, max-age=2592000, immutable' : 'private, max-age=604800'
    });
  }

  if (pathname.startsWith('/api/') && !pathname.startsWith('/api/game/')) {
    return sendJson(res, 404, { error: 'not_found' });
  }

  if (!isRead) {
    return sendText(res, 405, 'Method not allowed');
  }

  const target = resolveStatic(pathname);
  if (target) {
    if (target.inline !== undefined) {
      return sendText(res, 200, target.inline, target.type);
    }
    if (!target.file) return sendText(res, 404, 'Not found');
    return sendFile(req, res, target.file, { cache: target.cache });
  }

  // Unknown paths: let the single-page app handle client-side routes.
  if (!path.extname(pathname)) {
    return sendFile(req, res, path.join(PUBLIC_DIR, 'index.html'), { cache: 'no-cache' });
  }
  return sendText(res, 404, 'Not found');
});

/* ------------------------------------------------------------------ */
/* Small WebSocket server for the friends/lobby channel                */
/* ------------------------------------------------------------------ */

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const socialClients = new Set();

function wsAccept(key) {
  return crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
}

function wsEncode(payload, opcode = 0x1) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload));
  let header;
  if (data.length < 126) {
    header = Buffer.from([0x80 | opcode, data.length]);
  } else if (data.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(data.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(data.length), 2);
  }
  return Buffer.concat([header, data]);
}

function wsSend(client, message) {
  if (!client.socket.destroyed) {
    try {
      client.socket.write(wsEncode(typeof message === 'string' ? message : JSON.stringify(message)));
    } catch {
      /* socket is already gone */
    }
  }
}

function wsClose(client, code = 1000) {
  if (client.socket.destroyed) return;
  const payload = Buffer.alloc(2);
  payload.writeUInt16BE(code, 0);
  try {
    client.socket.write(wsEncode(payload, 0x8));
  } catch {
    /* ignore */
  }
  client.socket.end();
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

function socialProgress(client) {
  const account = client.account;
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

function saveProfilePatch(account, patch) {
  if (!account || !Object.keys(patch).length) return false;
  if (JSON.stringify(patch).length > 100 * 1024) return false;
  Object.assign(account, patch);
  account.lastSeen = new Date().toISOString();
  saveDb();
  return true;
}

function broadcastPeople() {
  const online = [...socialClients].filter((c) => c.name);
  const message = {
    t: 'people',
    on: online.length,
    nq: 0,
    np: 0,
    q: [],
    p: []
  };
  for (const c of online) wsSend(c, message);
}

function handleSocialMessage(client, raw) {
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
        wsSend(client, socialProgress(client));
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
      saveProfilePatch(client.account, patch);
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
      saveProfilePatch(client.account, patch);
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
      // Friends, voice and the online queue are not available in the local clone.
      break;
  }
}

function handleUpgrade(req, socket) {
  let pathname;
  try {
    pathname = new URL(req.url, 'http://localhost').pathname;
  } catch {
    socket.destroy();
    return;
  }

  // Only the lobby/friends channel is emulated. Match servers are intentionally
  // refused so the client uses its own offline solo mode with bots.
  if (pathname !== '/ws/social' || !String(req.headers.upgrade || '').toLowerCase().includes('websocket')) {
    socket.destroy();
    return;
  }
  const key = req.headers['sec-websocket-key'];
  if (typeof key !== 'string') {
    socket.destroy();
    return;
  }

  const account = currentAccount(req);
  const client = {
    socket,
    account,
    name: account ? account.name : null,
    team: 1,
    fill: true,
    region: 'eu',
    buffer: Buffer.alloc(0),
    fragments: []
  };
  socialClients.add(client);

  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${wsAccept(key)}\r\n` +
    '\r\n'
  );
  socket.setNoDelay(true);

  socket.on('data', (chunk) => {
    client.buffer = Buffer.concat([client.buffer, chunk]);
    if (client.buffer.length > 256 * 1024) {
      wsClose(client, 1009);
      return;
    }
    for (;;) {
      const buf = client.buffer;
      if (buf.length < 2) return;
      const fin = (buf[0] & 0x80) !== 0;
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let length = buf[1] & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buf.length < 4) return;
        length = buf.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buf.length < 10) return;
        const big = buf.readBigUInt64BE(2);
        if (big > BigInt(256 * 1024)) {
          wsClose(client, 1009);
          return;
        }
        length = Number(big);
        offset = 10;
      }
      // Frames from clients must be masked (RFC 6455).
      if (!masked) {
        wsClose(client, 1002);
        return;
      }
      if (buf.length < offset + 4) return;
      const mask = buf.subarray(offset, offset + 4);
      offset += 4;
      if (buf.length < offset + length) return;
      const payload = Buffer.from(buf.subarray(offset, offset + length));
      client.buffer = buf.subarray(offset + length);
      for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i & 3];

      if (opcode === 0x8) {
        wsClose(client, 1000);
        return;
      }
      if (opcode === 0x9) {
        if (!socket.destroyed) socket.write(wsEncode(payload, 0xA));
        continue;
      }
      if (opcode === 0xA) continue;

      if (opcode === 0x1 || opcode === 0x2) {
        client.fragments = [payload];
        if (fin) {
          const whole = Buffer.concat(client.fragments).toString('utf8');
          client.fragments = [];
          if (opcode === 0x1) handleSocialMessage(client, whole);
        }
      } else if (opcode === 0x0) {
        client.fragments.push(payload);
        const total = client.fragments.reduce((sum, part) => sum + part.length, 0);
        if (total > 64 * 1024) {
          client.fragments = [];
          wsClose(client, 1009);
          return;
        }
        if (fin) {
          const whole = Buffer.concat(client.fragments).toString('utf8');
          client.fragments = [];
          handleSocialMessage(client, whole);
        }
      }
    }
  });

  const cleanup = () => {
    if (socialClients.delete(client)) broadcastPeople();
  };
  socket.on('close', cleanup);
  socket.on('error', cleanup);
}

// WebSocket upgrade requests are refused quickly. The engine uses its built-in
// offline solo mode when the online server cannot be reached (see the local
// fallback in public/_next/static/chunks/1-o3zuwl2d43k.js).
server.on('upgrade', handleUpgrade);

server.requestTimeout = 0;
server.headersTimeout = 60_000;
server.keepAliveTimeout = 65_000;

server.listen(PORT, HOST, () => {
  console.log(`Vanta clone listening on http://127.0.0.1:${PORT}`);
});
