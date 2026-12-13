import { afterEach, describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import worker, {
  applyCustomPalette,
  escapeHtml,
  isLocalOrPrivateIp,
  lookupIpUpstream,
  renderSsrShell,
  sanitizeTarget,
  type Env,
} from '../worker/index';
import { customizeDarkStyle, customizeLightStyle } from '../src/lib/mapStyle';
import type { StyleSpecification } from 'maplibre-gl';

// Minimal HTMLRewriter polyfill for Node unit tests of the Worker's HTML bootstrap & SSR path
class MockHtmlRewriter {
  private handlers: Array<{
    selector: string;
    handler: {
      element?: (el: {
        after: (content: string, opts?: { html?: boolean }) => void;
        setAttribute: (key: string, value: string) => void;
        prepend: (content: string, opts?: { html?: boolean }) => void;
        setInnerContent: (content: string, opts?: { html?: boolean }) => void;
      }) => void;
    };
  }> = [];

  on(
    selector: string,
    handler: {
      element?: (el: {
        after: (content: string, opts?: { html?: boolean }) => void;
        setAttribute: (key: string, value: string) => void;
        prepend: (content: string, opts?: { html?: boolean }) => void;
        setInnerContent: (content: string, opts?: { html?: boolean }) => void;
      }) => void;
    },
  ) {
    this.handlers.push({ selector, handler });
    return this;
  }

  transform(response: Response): Response {
    const bodyPromise = response.text().then((html) => {
      let out = html;
      for (const { selector, handler } of this.handlers) {
        if (selector === 'head' && handler.element) {
          handler.element({
            prepend(content) {
              out = out.replace('<head>', `<head>${content}`);
            },
            setInnerContent() {},
            after() {},
            setAttribute() {},
          });
        } else if (selector === 'link[rel="stylesheet"][href^="/assets/"]' && handler.element) {
          handler.element({
            prepend() {},
            after() {},
            setInnerContent() {},
            setAttribute(key, value) {
              out = out.replace('<link rel="stylesheet"', `<link rel="stylesheet" ${key}="${value}"`);
            },
          });
        } else if (selector === '#root' && handler.element) {
          handler.element({
            prepend() {},
            setAttribute() {},
            after(content) {
              out = out.replace('</body>', `${content}</body>`);
            },
            setInnerContent(content) {
              out = out.replace('<div id="root"></div>', `<div id="root">${content}</div>`);
            },
          });
        }
      }
      return out;
    });

    const stream = new ReadableStream({
      async start(controller) {
        const text = await bodyPromise;
        controller.enqueue(new TextEncoder().encode(text));
        controller.close();
      },
    });
    return new Response(stream, { status: response.status, headers: response.headers });
  }
}

function makeMockCtx(): ExecutionContext {
  return {
    waitUntil: () => {},
    passThroughOnException: () => {},
    props: {},
  } as unknown as ExecutionContext;
}

function makeMemoryCache() {
  const store = new Map<string, Response>();
  return {
    default: {
      async match(req: Request) {
        const hit = store.get(req.url);
        return hit ? hit.clone() : undefined;
      },
      async put(req: Request, res: Response) {
        store.set(req.url, res.clone());
      },
    },
  };
}

const publicIpv4Arb = fc
  .tuple(
    fc.integer({ min: 1, max: 223 }).filter((a) => a !== 10 && a !== 127),
    fc.integer({ min: 0, max: 255 }),
    fc.integer({ min: 0, max: 255 }),
    fc.integer({ min: 1, max: 254 }),
  )
  .filter(([a, b]) => !(a === 192 && b === 168) && !(a === 172 && b >= 16 && b <= 31))
  .map(([a, b, c, d]) => `${a}.${b}.${c}.${d}`);

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Bugs #4 & #5: Personalized Worker HTML never 304-caches, never 307-loops on /index.html, and is XSS-safe', () => {
  it('strips If-None-Match/If-Modified-Since, fetches "/" (never "/index.html"), deletes ETag/Last-Modified, and enforces no-store', async () => {
    vi.stubGlobal('HTMLRewriter', MockHtmlRewriter);

    await fc.assert(
      fc.asyncProperty(
        publicIpv4Arb,
        fc.stringMatching(/^"[a-f0-9]{4,16}"$/),
        fc.double({ min: -80, max: 80, noNaN: true }),
        fc.double({ min: -179, max: 179, noNaN: true }),
        async (clientIp, etag, lat, lon) => {
          const assetRequests: Request[] = [];
          const env: Env = {
            ASSETS: {
              fetch: vi.fn(async (input: RequestInfo | URL) => {
                const req = input instanceof Request ? input : new Request(input);
                assetRequests.push(req);
                // Simulate Cloudflare Assets behavior: 307 if /index.html, 304 if If-None-Match present
                const pathname = new URL(req.url).pathname;
                if (pathname === '/index.html') {
                  return new Response(null, { status: 307, headers: { location: '/' } });
                }
                if (req.headers.has('if-none-match') || req.headers.has('if-modified-since')) {
                  return new Response(null, { status: 304 });
                }
                return new Response(
                  '<!doctype html><html><head><link rel="stylesheet" href="/assets/index-test.css"></head><body><div id="root"></div></body></html>',
                  {
                    status: 200,
                    headers: {
                      'content-type': 'text/html; charset=utf-8',
                      etag,
                      'last-modified': 'Sat, 05 Dec 2026 00:00:00 GMT',
                    },
                  },
                );
              }),
            } as unknown as Fetcher,
          };

          const req = new Request('https://example.test/', {
            headers: {
              accept: 'text/html',
              'user-agent': 'Mozilla/5.0 (iPhone)',
              'cf-connecting-ip': clientIp,
              'if-none-match': etag,
              'if-modified-since': 'Sat, 05 Dec 2026 00:00:00 GMT',
            },
          });
          Object.defineProperty(req, 'cf', {
            value: {
              city: 'Tokyo',
              region: 'Tokyo',
              country: 'JP',
              continent: 'AS',
              latitude: String(lat),
              longitude: String(lon),
              timezone: 'Asia/Tokyo',
              asn: 2527,
              asOrganization: 'So-net',
            },
          });

          const res = await worker.fetch(req, env, makeMockCtx());

          // Bug #5: ASSETS request MUST be "/" (never "/index.html")
          expect(assetRequests).toHaveLength(1);
          expect(new URL(assetRequests[0].url).pathname).toBe('/');
          // Bug #4: Conditional headers MUST NOT be forwarded, and response MUST NOT be 304 or carry ETag
          expect(assetRequests[0].headers.has('if-none-match')).toBe(false);
          expect(assetRequests[0].headers.has('if-modified-since')).toBe(false);
          expect(res.status).toBe(200);
          expect(res.headers.get('etag')).toBeNull();
          expect(res.headers.get('last-modified')).toBeNull();
          expect(res.headers.get('cache-control')).toContain('no-store');
          expect(res.headers.get('cache-control')).toContain('no-cache');

          const html = await res.text();
          expect(html).toContain('window.__INITIAL_LOOKUP__=');
          expect(html).toContain(`<strong>${clientIp}</strong>`);
          expect(html).toContain('media="print"');
          expect(html).toContain('data-css-pending=""');
          expect(html).toContain("this.media='all'");
          expect(html).not.toContain('requestAnimationFrame');
        },
      ),
      { numRuns: 25 },
    );
  });

  it('Bug #14: still SSRs selectable IP with no-store when request.cf is missing lat/lon coordinates', async () => {
    vi.stubGlobal('HTMLRewriter', MockHtmlRewriter);

    await fc.assert(
      fc.asyncProperty(
        publicIpv4Arb,
        fc.option(fc.constantFrom('JP', 'US', 'DE'), { nil: undefined }),
        fc.boolean(),
        async (clientIp, country, includeCfObject) => {
          const env: Env = {
            ASSETS: {
              fetch: vi.fn(async () =>
                new Response(
                  '<!doctype html><html><head><link rel="stylesheet" href="/assets/index-test.css"></head><body><div id="root"></div></body></html>',
                  {
                    status: 200,
                    headers: {
                      'content-type': 'text/html; charset=utf-8',
                      etag: '"static-etag"',
                    },
                  },
                ),
              ),
            } as unknown as Fetcher,
          };

          const req = new Request('https://example.test/', {
            headers: {
              accept: 'text/html',
              'user-agent': 'Mozilla/5.0 (iPhone)',
              'cf-connecting-ip': clientIp,
            },
          });
          if (includeCfObject) {
            Object.defineProperty(req, 'cf', {
              value: { country, asn: 13335, asOrganization: 'Cloudflare' },
            });
          }

          const res = await worker.fetch(req, env, makeMockCtx());
          expect(res.status).toBe(200);
          expect(res.headers.get('etag')).toBeNull();
          expect(res.headers.get('cache-control')).toContain('no-store');

          const html = await res.text();
          expect(html).toContain(`<strong>${clientIp}</strong>`);
          expect(html).toContain('window.__INITIAL_LOOKUP__=');
          expect(html).toContain('"latitude":null');
          expect(html).toContain('"longitude":null');
        },
      ),
      { numRuns: 20 },
    );
  });

  it('escapes arbitrary HTML/script injection payloads in escapeHtml and renderSsrShell', () => {
    const xssStrings = fc.oneof(
      fc.string(),
      fc.constantFrom(
        '</script><script>alert(1)</script>',
        '"><img src=x onerror=alert(1)>',
        "Tokyo & 'Osaka' <Japan>",
      ),
    );

    fc.assert(
      fc.property(xssStrings, xssStrings, (evilCity, evilIsp) => {
        const escaped = escapeHtml(evilCity);
        expect(escaped).not.toContain('<');
        expect(escaped).not.toContain('>');

        const html = renderSsrShell({
          ip: '203.0.113.5',
          query: '203.0.113.5',
          type: 'IPv4',
          isSelf: true,
          city: evilCity,
          region: null,
          regionCode: null,
          country: 'Japan',
          countryCode: 'JP',
          continent: 'Asia',
          postal: null,
          latitude: 35.68,
          longitude: 139.76,
          timezone: 'Asia/Tokyo',
          asn: 2527,
          org: evilIsp,
          isp: evilIsp,
          source: 'cloudflare-edge',
        });
        expect(html).not.toContain('<script');
        expect(html).not.toContain('</script>');
      }),
    );
  });
});

describe('Bug #7: Light & Dark map palette invariants + malformed upstream RGB fix + TileJSON inlining', () => {
  const makeSyntheticStyle = (badWaterColor: string): StyleSpecification => ({
    version: 8,
    sources: {
      openmaptiles: {
        type: 'vector',
        url: 'https://tiles.openfreemap.org/planet',
      },
    },
    layers: [
      { id: 'background', type: 'background', paint: { 'background-color': '#000000' } },
      { id: 'water', type: 'fill', source: 'openmaptiles', paint: { 'fill-color': badWaterColor } },
      { id: 'waterway_river', type: 'line', source: 'openmaptiles', paint: { 'line-color': badWaterColor } },
      { id: 'park_area', type: 'fill', source: 'openmaptiles', paint: { 'fill-color': '#123456' } },
      { id: 'landcover_wood', type: 'fill', source: 'openmaptiles', paint: { 'fill-color': '#654321' } },
    ],
  });

  it('always restores exact light & dark custom palettes and replaces malformed upstream rgb(27 ,27 ,29)', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('rgb(27 ,27 ,29)', 'rgb(0, 0, 0)', '#abcdef', 'hsl(200, 50%, 50%)'),
        (upstreamColor) => {
          // Client-side customizers
          const light = customizeLightStyle(makeSyntheticStyle(upstreamColor));
          const dark = customizeDarkStyle(makeSyntheticStyle(upstreamColor));

          const findPaint = (style: StyleSpecification, id: string) =>
            (style.layers.find((l) => l.id === id) as { paint?: Record<string, unknown> })?.paint;

          expect(findPaint(light, 'background')?.['background-color']).toBe('#f4f5f4');
          expect(findPaint(light, 'water')?.['fill-color']).toBe('#5ea9e6');
          expect(findPaint(light, 'waterway_river')?.['line-color']).toBe('#4e9cdb');
          expect(findPaint(light, 'park_area')?.['fill-color']).toBe('#e9ecea');
          expect(findPaint(light, 'landcover_wood')?.['fill-color']).toBe('#e9ecea');

          expect(findPaint(dark, 'background')?.['background-color']).toBe('#0f141c');
          expect(findPaint(dark, 'water')?.['fill-color']).toBe('#16273c');
          expect(findPaint(dark, 'waterway_river')?.['line-color']).toBe('#1b314a');

          // Worker-side palette customizer produces the exact same colors
          const workerLight = makeSyntheticStyle(upstreamColor) as unknown as Record<string, unknown>;
          const workerDark = makeSyntheticStyle(upstreamColor) as unknown as Record<string, unknown>;
          applyCustomPalette(workerLight, 'light');
          applyCustomPalette(workerDark, 'dark');
          expect(findPaint(workerLight as unknown as StyleSpecification, 'water')?.['fill-color']).toBe('#5ea9e6');
          expect(findPaint(workerDark as unknown as StyleSpecification, 'water')?.['fill-color']).toBe('#16273c');
        },
      ),
    );
  });

  it('/api/map-style/:theme inlines live OpenFreeMap planet tiles[] and deletes source.url (0 /planet hops)', async () => {
    vi.stubGlobal('caches', makeMemoryCache());
    const planetTileUrl = 'https://tiles.openfreemap.org/planet/20261201_000000_pt/{z}/{x}/{y}.pbf';

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.endsWith('/planet')) {
          return new Response(
            JSON.stringify({ tiles: [planetTileUrl], minzoom: 0, maxzoom: 14 }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify(makeSyntheticStyle('rgb(27 ,27 ,29)')), { status: 200 });
      }),
    );

    const env = { ASSETS: { fetch: vi.fn() } } as unknown as Env;
    for (const theme of ['light', 'dark'] as const) {
      const res = await worker.fetch(
        new Request(`https://example.test/api/map-style/${theme}`),
        env,
        makeMockCtx(),
      );
      expect(res.status).toBe(200);
      const style = (await res.json()) as {
        sources: { openmaptiles: { url?: string; tiles?: string[] } };
        layers: Array<{ id: string; paint?: Record<string, unknown> }>;
      };
      expect(style.sources.openmaptiles.url).toBeUndefined();
      expect(style.sources.openmaptiles.tiles).toEqual([planetTileUrl]);
      const water = style.layers.find((l) => l.id === 'water')?.paint?.['fill-color'];
      expect(water).toBe(theme === 'light' ? '#5ea9e6' : '#16273c');
    }
  });
});

describe('Bug #10: Hedged GeoIP racing quota safety & automatic failover', () => {
  it('calls ONLY ipwho.is (strictly 1 upstream request) whenever ipwho.is answers within 200ms', async () => {
    await fc.assert(
      fc.asyncProperty(publicIpv4Arb, async (ip) => {
        const calledHosts: string[] = [];
        vi.stubGlobal(
          'fetch',
          vi.fn(async (input: string | URL) => {
            const url = new URL(String(input));
            calledHosts.push(url.hostname);
            return new Response(
              JSON.stringify({
                success: true,
                ip,
                city: 'Tokyo',
                country: 'Japan',
                country_code: 'JP',
                latitude: 35.68,
                longitude: 139.76,
              }),
              { status: 200 },
            );
          }),
        );

        const result = await lookupIpUpstream(ip, ip, { ASSETS: {} as Fetcher });
        expect(result?.ip).toBe(ip);
        expect(result?.source).toBe('ipwho.is');
        expect(calledHosts).toEqual(['ipwho.is']);
      }),
      { numRuns: 20 },
    );
  });

  it('automatically fails over to backups when ipwho.is fails, and falls back to freeipapi.com if all 3 fail', async () => {
    await fc.assert(
      fc.asyncProperty(
        publicIpv4Arb,
        fc.constantFrom('geojs', 'freeipapi'),
        async (ip, workingProvider) => {
          vi.stubGlobal(
            'fetch',
            vi.fn(async (input: string | URL) => {
              const url = String(input);
              if (url.includes('get.geojs.io') && workingProvider === 'geojs') {
                return new Response(
                  JSON.stringify({
                    ip,
                    city: 'Singapore',
                    country: 'Singapore',
                    country_code: 'SG',
                    latitude: '1.35',
                    longitude: '103.82',
                  }),
                  { status: 200 },
                );
              }
              if (url.includes('freeipapi.com') && workingProvider === 'freeipapi') {
                return new Response(
                  JSON.stringify({
                    ipAddress: ip,
                    cityName: 'Sydney',
                    countryName: 'Australia',
                    countryCode: 'AU',
                    latitude: -33.86,
                    longitude: 151.2,
                  }),
                  { status: 200 },
                );
              }
              return new Response('unavailable', { status: 503 });
            }),
          );

          const result = await lookupIpUpstream(ip, ip, { ASSETS: {} as Fetcher });
          expect(result?.ip).toBe(ip);
          expect(result?.source).toBe(workingProvider === 'geojs' ? 'geojs.io' : 'freeipapi.com');
        },
      ),
      { numRuns: 20 },
    );
  });
});

describe('Bug #11: Worker sanitizeTarget idempotency & RFC1918/private IP rejection', () => {
  it('sanitizeTarget is idempotent and strips URL wrappers, ports, paths, and IPv6 brackets', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('http://', 'https://', ''),
        publicIpv4Arb,
        fc.constantFrom('', ':443', '/path?a=1#b', '.'),
        (proto, ip, suffix) => {
          const clean = sanitizeTarget(`${proto}${ip}${suffix}`);
          expect(clean).toBe(ip);
          expect(sanitizeTarget(clean)).toBe(clean);
        },
      ),
    );
  });

  it('rejects all RFC1918, loopback, ULA, and link-local addresses as private (and HTTP 400 in Worker)', async () => {
    const privateIpArb = fc.oneof(
      fc.tuple(fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 })).map(
        ([b, c, d]) => `10.${b}.${c}.${d}`,
      ),
      fc.tuple(fc.integer({ min: 16, max: 31 }), fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 })).map(
        ([b, c, d]) => `172.${b}.${c}.${d}`,
      ),
      fc.tuple(fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 })).map(
        ([c, d]) => `192.168.${c}.${d}`,
      ),
      fc.tuple(fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 })).map(
        ([b, c, d]) => `127.${b}.${c}.${d}`,
      ),
      fc.constantFrom('::1', 'fe80::1', 'fc00::1', 'fd12:3456::1', 'localhost'),
    );

    const env = { ASSETS: { fetch: vi.fn() } } as unknown as Env;
    await fc.assert(
      fc.asyncProperty(privateIpArb, async (privIp) => {
        expect(isLocalOrPrivateIp(privIp)).toBe(true);
        if (privIp !== 'localhost') {
          const res = await worker.fetch(
            new Request(`https://example.test/api/lookup/${encodeURIComponent(privIp)}`),
            env,
            makeMockCtx(),
          );
          expect(res.status).toBe(400);
        }
      }),
      { numRuns: 30 },
    );
  });
});
