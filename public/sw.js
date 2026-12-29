'use strict';

/*
 * Vanta service worker.
 *
 * The game needs many small files (page chunks, fonts, UI images, packs and
 * game data). This worker cuts the number of requests that reach the site host:
 *
 * - static files and chunk packs are served from a versioned cache after the
 *   first load;
 * - UI files requested together are fetched in one batch request;
 * - the no-op report endpoint is answered locally.
 *
 * Account, traffic, version, manifest and document requests always go to the
 * network. This file is served with Cache-Control: no-cache from /sw.js, and
 * public/index.html registers /sw.js without a version tag. Bump BUILD here
 * whenever this file or a cached static file changes. This is the only place
 * that holds the cache version.
 */

const BUILD = 'vanta-sw-5';
const CACHE_NAME = 'vanta-static-' + BUILD;
const UI_BATCH_URL = '/api/game/ui-batch';
const UI_RE = /^\/(?:api\/)?game\/ui\/([a-z0-9][a-z0-9._-]*)$/i;

const ROOT_FILES = new Set([
  '/early.bin',
  '/more.bin',
  '/tires.bin',
  '/walls.bin',
  '/doors.bin',
  '/ground-grass.bin',
  '/icon-news.png',
  '/scope-4x.png',
  '/scope-sniper.png',
  '/pad-left.png',
  '/pad-down.png'
]);

const TYPES = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  json: 'application/json',
  ttf: 'font/ttf',
  otf: 'font/otf',
  woff: 'font/woff',
  woff2: 'font/woff2'
};

function typeFor(file) {
  const dot = file.lastIndexOf('.');
  const ext = dot < 0 ? '' : file.slice(dot + 1).toLowerCase();
  return TYPES[ext] || 'application/octet-stream';
}

function openCache() {
  return caches.open(CACHE_NAME);
}

function networkFallback(request) {
  return fetch(request).catch(
    () => new Response(null, { status: 503, statusText: 'Unavailable' })
  );
}

function isStaticPath(pathname) {
  if (pathname.startsWith('/_next/static/')) return true;
  if (pathname.startsWith('/game/chunks/')) return true;
  if (pathname === '/icon.png' || pathname === '/apple-icon.png' || pathname === '/favicon.ico') return true;
  if (pathname === '/game/pack/mat' || pathname === '/game/pack/shader' || pathname === '/game/pack/obj') return true;
  if (pathname === '/game/layouts.json') return true;
  return ROOT_FILES.has(pathname);
}

/* ------------------------------------------------------------------ */
/* Static files: cache first                                          */
/* ------------------------------------------------------------------ */

async function cacheFirst(request, url) {
  const key = url.origin + url.pathname + url.search;
  let cache = null;
  try {
    cache = await openCache();
    const hit = await cache.match(key);
    if (hit) return hit;
  } catch (err) {
    cache = null; /* cache unavailable: go to the network once */
  }
  const res = await fetch(request);
  if (cache && res && res.status === 200) {
    try {
      await cache.put(key, res.clone());
    } catch (err) {
      /* storage full or response cannot be cached */
    }
  }
  return res;
}

/* ------------------------------------------------------------------ */
/* UI files: cache first, then one batch request for concurrent files */
/* ------------------------------------------------------------------ */

const uiPending = new Map();
let uiTimer = 0;

function uiKey(file) {
  return self.location.origin + '/api/game/ui/' + file;
}

function uiResponse(bytes, file) {
  return new Response(bytes, {
    status: 200,
    headers: {
      'Content-Type': typeFor(file),
      'Content-Length': String(bytes.byteLength),
      'Cache-Control': 'private, max-age=604800'
    }
  });
}

function scheduleUiFlush(ms) {
  if (uiTimer) return;
  uiTimer = setTimeout(() => {
    uiTimer = 0;
    flushUi();
  }, ms);
}

async function flushUi() {
  if (!uiPending.size) return;
  const batch = [...uiPending.entries()];
  uiPending.clear();
  const files = batch.map((entry) => entry[1].file);
  try {
    const res = await fetch(UI_BATCH_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ files })
    });
    if (!res.ok) throw new Error('ui batch ' + res.status);
    const lengths = (res.headers.get('X-Vanta-Lengths') || '').split(',').map(Number);
    if (lengths.length !== files.length) throw new Error('ui batch lengths');
    const buf = await res.arrayBuffer();
    const cache = await openCache();
    let at = 0;
    for (let i = 0; i < files.length; i += 1) {
      const file = files[i];
      const len = lengths[i];
      if (!Number.isFinite(len) || len < 0 || at + len > buf.byteLength) {
        throw new Error('ui batch size');
      }
      const bytes = buf.slice(at, at + len);
      at += len;
      try {
        await cache.put(uiKey(file), uiResponse(bytes, file));
      } catch (err) {
        /* storage full: still answer the page */
      }
      for (const resolve of batch[i][1].waiters) resolve(uiResponse(bytes, file));
    }
  } catch (err) {
    // Fall back to single requests so a batch failure never breaks the page.
    for (let i = 0; i < batch.length; i += 1) {
      const file = batch[i][1].file;
      for (const resolve of batch[i][1].waiters) {
        resolve(
          fetch('/api/game/ui/' + file).catch(
            () => new Response(null, { status: 503, statusText: 'Unavailable' })
          )
        );
      }
    }
  }
}

function enqueueUi(file, resolve) {
  let entry = uiPending.get(file);
  if (!entry) {
    entry = { file, waiters: [] };
    uiPending.set(file, entry);
  }
  entry.waiters.push(resolve);
  if (uiPending.size >= 48) {
    if (uiTimer) {
      clearTimeout(uiTimer);
      uiTimer = 0;
    }
    flushUi();
  } else {
    scheduleUiFlush(25);
  }
}

async function handleUi(file) {
  try {
    const cache = await openCache();
    const hit = await cache.match(uiKey(file));
    if (hit) return hit;
  } catch (err) {
    /* cache unavailable */
  }
  return new Promise((resolve) => enqueueUi(file, resolve));
}

/* ------------------------------------------------------------------ */
/* Worker events                                                      */
/* ------------------------------------------------------------------ */

self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      try {
        const keys = await caches.keys();
        await Promise.all(
          keys
            .filter((key) => key.startsWith('vanta-static-') && key !== CACHE_NAME)
            .map((key) => caches.delete(key))
        );
      } catch (err) {
        /* cache unavailable */
      }
      await self.clients.claim();
    })()
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  let url;
  try {
    url = new URL(request.url);
  } catch (err) {
    return;
  }
  if (url.origin !== self.location.origin) return;
  const pathname = url.pathname;

  if (
    pathname === '/api/auth' ||
    pathname === '/api/traffic' ||
    pathname === '/api/game/version' ||
    pathname === '/sw.js'
  ) {
    return;
  }

  if (pathname === '/api/game/report') {
    event.respondWith(new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } }));
    return;
  }

  const ui = UI_RE.exec(pathname);
  if (ui) {
    event.respondWith(handleUi(ui[1]).catch(() => networkFallback(request)));
    return;
  }

  if (!request.headers.get('range') && isStaticPath(pathname)) {
    event.respondWith(cacheFirst(request, url));
  }
});
