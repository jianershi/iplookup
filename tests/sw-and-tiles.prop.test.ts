import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { latLonToTile } from '../src/lib/tiles';

/**
 * Loads the real `public/sw.js` inside a sandboxed VM context and returns its `fetch` handler
 * so we can property-test the exact production Service Worker routing rules.
 */
function loadProductionServiceWorker(origin = 'https://example.test') {
  const swPath = path.resolve(process.cwd(), 'public/sw.js');
  const source = fs.readFileSync(swPath, 'utf8');

  let fetchListener: ((event: unknown) => void) | null = null;
  const mockCache = {
    match: async () => undefined,
    put: async () => {},
    keys: async () => [],
    delete: async () => true,
  };

  const sandbox = {
    URL,
    Request,
    Response,
    fetch: async () => new Response('ok', { status: 200 }),
    caches: {
      open: async () => mockCache,
      keys: async () => [],
      delete: async () => true,
    },
    self: {
      location: { origin },
      skipWaiting: async () => {},
      clients: { claim: async () => {} },
      addEventListener(type: string, cb: (event: unknown) => void) {
        if (type === 'fetch') fetchListener = cb;
      },
    },
  };

  vm.runInNewContext(source, sandbox);
  if (!fetchListener) throw new Error('Service Worker did not register a fetch listener');
  return fetchListener;
}

describe('Bug #8: Service Worker NEVER intercepts live IP / API / diagnostic endpoints, ALWAYS caches assets & vector tiles', () => {
  const origin = 'https://example.test';
  const onFetch = loadProductionServiceWorker(origin);

  const invokeSw = (url: string, method = 'GET') => {
    let intercepted = false;
    let responsePromise: Promise<Response> | null = null;
    onFetch({
      request: new Request(url, { method }),
      respondWith(p: Promise<Response>) {
        intercepted = true;
        responsePromise = p;
      },
    });
    return { intercepted, responsePromise };
  };

  it('NEVER intercepts "/" HTML, "/api/lookup*", dual-stack probes, or DNS leak probes (always hits live network)', () => {
    const livePathArb = fc.oneof(
      fc.constant(`${origin}/`),
      fc.stringMatching(/^[a-z0-9.=_-]{1,16}$/).map((q) => `${origin}/?q=${q}`),
      fc.constant(`${origin}/api/lookup`),
      fc.stringMatching(/^[a-z0-9.:-]{1,20}$/).map((t) => `${origin}/api/lookup/${t}`),
      fc.stringMatching(/^[a-z0-9]{1,10}$/).map((t) => `${origin}/api/map-style/${t}`),
      fc.integer({ min: 1, max: 999999 }).map((n) => `https://api4.ipify.org/?format=json&_=${n}`),
      fc.integer({ min: 1, max: 999999 }).map((n) => `https://api6.ipify.org/?format=json&_=${n}`),
      fc.stringMatching(/^[0-9a-f]{32}$/).map((sub) => `https://${sub}.edns.ip-api.com/json`),
    );

    fc.assert(
      fc.property(livePathArb, (url) => {
        const { intercepted } = invokeSw(url, 'GET');
        expect(intercepted).toBe(false);
      }),
    );
  });

  it('ALWAYS intercepts immutable /assets/*, icons, OpenFreeMap .pbf vector tiles, and font glyphs', async () => {
    const cacheableUrlArb = fc.oneof(
      fc.stringMatching(/^[A-Za-z0-9_-]{3,20}\.(js|mjs|css)$/).map((f) => `${origin}/assets/${f}`),
      fc.constantFrom(
        `${origin}/favicon.svg`,
        `${origin}/favicon-64.png`,
        `${origin}/apple-touch-icon.png`,
      ),
      fc
        .tuple(
          fc.integer({ min: 0, max: 14 }),
          fc.integer({ min: 0, max: 4095 }),
          fc.integer({ min: 0, max: 4095 }),
        )
        .map(
          ([z, x, y]) =>
            `https://tiles.openfreemap.org/planet/20261122_124456_pt/${z}/${x}/${y}.pbf`,
        ),
      fc
        .integer({ min: 0, max: 20 })
        .map((n) => `https://tiles.openfreemap.org/fonts/Noto%20Sans/${n * 256}-${n * 256 + 255}.pbf`),
    );

    await fc.assert(
      fc.asyncProperty(cacheableUrlArb, async (url) => {
        const { intercepted, responsePromise } = invokeSw(url, 'GET');
        expect(intercepted).toBe(true);
        expect(responsePromise).not.toBeNull();
        const res = await responsePromise!;
        expect(res.status).toBe(200);
      }),
      { numRuns: 40 },
    );
  });
});

describe('Bug #12: Web Mercator latLonToTile bounds & finiteness across all coordinates and zoom levels', () => {
  it('always returns finite integer tile coordinates within [0, 2^z - 1] including extreme poles (±90°)', () => {
    fc.assert(
      fc.property(
        fc.double({ min: -90, max: 90, noNaN: true }),
        fc.double({ min: -180, max: 179.999999, noNaN: true }),
        fc.integer({ min: 0, max: 18 }),
        (lat, lon, z) => {
          const { x, y } = latLonToTile(lat, lon, z);
          const max = Math.pow(2, z);
          expect(Number.isInteger(x)).toBe(true);
          expect(Number.isInteger(y)).toBe(true);
          expect(x).toBeGreaterThanOrEqual(0);
          expect(x).toBeLessThan(max);
          expect(y).toBeGreaterThanOrEqual(0);
          expect(y).toBeLessThan(max);
        },
      ),
      { numRuns: 200 },
    );
  });
});
