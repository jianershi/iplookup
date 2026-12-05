const ASSET_CACHE = 'iplookup-assets-v3';
const VECTOR_CACHE = 'iplookup-vector-v3';
const MAX_VECTOR_ENTRIES = 400;

self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k !== ASSET_CACHE && k !== VECTOR_CACHE)
            .map((k) => caches.delete(k)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

async function trimCache(cacheName, maxEntries) {
  const cache = await caches.open(cacheName);
  const keys = await cache.keys();
  if (keys.length <= maxEntries) return;
  const excess = keys.length - maxEntries;
  await Promise.all(keys.slice(0, excess).map((req) => cache.delete(req)));
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // Cache-First for immutable Vite hashed JS/CSS (including MapLibre + worker) and icons.
  // NEVER cache / HTML or /api/lookup* so live IP & network switches are always fresh.
  if (
    url.origin === self.location.origin &&
    (url.pathname.startsWith('/assets/') ||
      url.pathname.startsWith('/favicon') ||
      url.pathname === '/apple-touch-icon.png')
  ) {
    event.respondWith(
      caches.open(ASSET_CACHE).then(async (cache) => {
        const hit = await cache.match(req);
        if (hit) return hit;
        const res = await fetch(req);
        if (res.ok) cache.put(req, res.clone());
        return res;
      }),
    );
    return;
  }

  // Cache-First for OpenFreeMap immutable timestamped vector tiles (/planet/<ver>/*.pbf)
  // and font glyph ranges (/fonts/*) for sub-50ms repeat map renders.
  if (
    url.hostname === 'tiles.openfreemap.org' &&
    (url.pathname.includes('.pbf') || url.pathname.startsWith('/fonts/'))
  ) {
    event.respondWith(
      caches.open(VECTOR_CACHE).then(async (cache) => {
        const hit = await cache.match(req);
        if (hit) return hit;
        const res = await fetch(req);
        if (res.ok) {
          cache.put(req, res.clone());
          void trimCache(VECTOR_CACHE, MAX_VECTOR_ENTRIES);
        }
        return res;
      }),
    );
  }
});
