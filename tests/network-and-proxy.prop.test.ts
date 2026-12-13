import { afterEach, describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import {
  countriesMatch,
  evaluateNetworkReturn,
  isConfirmedTcpProtocol,
  isOwnIpResult,
  normalizeCountry,
  pickReconciledIp,
  resolveDualStackDisplay,
} from '../src/lib/networkPolicy';
import { lookupIp, sameIp, sanitizeInput } from '../src/lib/lookup';
import { detectDualStackIps, runDnsLeakTest, type DnsLeakReport } from '../src/lib/diagnostics';
import { countryCodeToName } from '../worker/index';
import type { IpLookupResult } from '../src/lib/types';

// Reusable generators for public IPv4 and IPv6 addresses
const publicIpv4Arb = fc
  .tuple(
    fc.integer({ min: 1, max: 223 }).filter((a) => a !== 10 && a !== 127),
    fc.integer({ min: 0, max: 255 }),
    fc.integer({ min: 0, max: 255 }),
    fc.integer({ min: 1, max: 254 }),
  )
  .filter(([a, b]) => !(a === 192 && b === 168) && !(a === 172 && b >= 16 && b <= 31))
  .map(([a, b, c, d]) => `${a}.${b}.${c}.${d}`);

const hexGroupArb = fc.integer({ min: 0, max: 0xffff }).map((n) => n.toString(16));
const publicIpv6Arb = fc
  .tuple(
    fc.constantFrom('2001', '240d', '2606', '2800', '2a00'),
    hexGroupArb,
    hexGroupArb,
    hexGroupArb,
    hexGroupArb,
    hexGroupArb,
    hexGroupArb,
    hexGroupArb,
  )
  .map((parts) => parts.join(':'));

const publicIpArb = fc.oneof(publicIpv4Arb, publicIpv6Arb);

function makeResult(overrides: Partial<IpLookupResult>): IpLookupResult {
  const ip = overrides.ip ?? '203.0.113.10';
  return {
    ip,
    query: ip,
    type: ip.includes(':') ? 'IPv6' : 'IPv4',
    isSelf: true,
    city: 'Tokyo',
    region: 'Tokyo',
    regionCode: '13',
    country: 'Japan',
    countryCode: 'JP',
    continent: 'Asia',
    postal: '100-0001',
    latitude: 35.68,
    longitude: 139.76,
    timezone: 'Asia/Tokyo',
    asn: 2527,
    org: 'So-net',
    isp: 'So-net',
    source: 'cloudflare-edge',
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Bug #1: Cloudflare ISO country code ("JP") vs DNS resolver full country name ("Japan")', () => {
  const ISO_CODES = [
    'JP', 'US', 'GB', 'DE', 'FR', 'AU', 'CA', 'SG', 'KR', 'HK',
    'TW', 'NL', 'SE', 'CH', 'BR', 'IN', 'IT', 'ES', 'NZ', 'IE',
  ] as const;

  it('always matches any ISO-3166 alpha-2 code with its expanded English name regardless of casing/whitespace', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...ISO_CODES),
        fc.boolean(),
        fc.stringMatching(/^\s{0,3}$/),
        fc.stringMatching(/^\s{0,3}$/),
        (code, lower, padL, padR) => {
          const fullName = countryCodeToName(code);
          expect(fullName).toBeTruthy();
          const styledCode = `${padL}${lower ? code.toLowerCase() : code}${padR}`;
          expect(countriesMatch(styledCode, fullName)).toBe(true);
          expect(countriesMatch(fullName, styledCode)).toBe(true);
        },
      ),
    );
  });

  it('never falsely matches distinct countries and preserves symmetry', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...ISO_CODES),
        fc.constantFrom(...ISO_CODES),
        (c1, c2) => {
          const n1 = countryCodeToName(c1);
          const n2 = countryCodeToName(c2);
          expect(countriesMatch(c1, n2)).toBe(countriesMatch(n2, c1));
          if (c1 !== c2) {
            expect(countriesMatch(c1, n2)).toBe(false);
          }
        },
      ),
    );
  });

  it('normalizes known DNS provider aliases (USA, UK, South Korea, Republic of Korea, Hong Kong SAR China)', () => {
    const aliasPairs: Array<[string, string]> = [
      ['US', 'USA'],
      ['United States', 'usa'],
      ['GB', 'UK'],
      ['United Kingdom', 'uk'],
      ['KR', 'South Korea'],
      ['Republic of Korea', 'South Korea'],
      ['HK', 'Hong Kong SAR China'],
      ['Hong Kong', 'Hong Kong SAR China'],
    ];
    for (const [a, b] of aliasPairs) {
      expect(countriesMatch(a, b)).toBe(true);
      expect(countriesMatch(b, a)).toBe(true);
      expect(normalizeCountry(a).length).toBeGreaterThan(0);
    }
  });
});

describe('Bug #2: Static / GitHub Pages direct lookups set isSelf & type (no bogus DNS Leak tab behind Zscaler)', () => {
  it('sets isSelf=true and exact IPv4/IPv6 type for self lookups on ipwho.is even when dualStack egress differs', async () => {
    await fc.assert(
      fc.asyncProperty(publicIpArb, publicIpv4Arb, async (primaryIp, differentEgressIp) => {
        fc.pre(!sameIp(primaryIp, differentEgressIp));

        vi.stubGlobal('__STATIC_BUILD__', true);
        vi.stubGlobal(
          'fetch',
          vi.fn(async () =>
            new Response(
              JSON.stringify({
                success: true,
                ip: primaryIp,
                city: 'Tokyo',
                country: 'Japan',
                country_code: 'JP',
                latitude: 35.68,
                longitude: 139.76,
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            ),
          ),
        );

        const selfRes = await lookupIp(undefined);
        expect(selfRes.isSelf).toBe(true);
        expect(selfRes.type).toBe(primaryIp.includes(':') ? 'IPv6' : 'IPv4');
        // Behind Zscaler (different dualStack IP), isOwnIpResult MUST still be true
        expect(isOwnIpResult(selfRes, { ipv4: differentEgressIp, ipv6: null })).toBe(true);

        const otherRes = await lookupIp(differentEgressIp);
        expect(otherRes.isSelf).toBe(false);
      }),
      { numRuns: 30 },
    );
  });

  it('sets isSelf=true and exact IPv4/IPv6 type on freeipapi.com fallback too', async () => {
    await fc.assert(
      fc.asyncProperty(publicIpArb, publicIpv4Arb, async (primaryIp, differentEgressIp) => {
        fc.pre(!sameIp(primaryIp, differentEgressIp));

        vi.stubGlobal('__STATIC_BUILD__', true);
        vi.stubGlobal(
          'fetch',
          vi.fn(async (input: string | URL) => {
            const url = String(input);
            if (url.includes('ipwho.is')) {
              return new Response('rate limited', { status: 429 });
            }
            return new Response(
              JSON.stringify({
                ipAddress: primaryIp,
                cityName: 'Osaka',
                countryName: 'Japan',
                countryCode: 'JP',
                latitude: 34.69,
                longitude: 135.5,
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }),
        );

        const selfRes = await lookupIp('');
        expect(selfRes.source).toBe('freeipapi.com');
        expect(selfRes.isSelf).toBe(true);
        expect(selfRes.type).toBe(primaryIp.includes(':') ? 'IPv6' : 'IPv4');
        expect(isOwnIpResult(selfRes, { ipv4: differentEgressIp, ipv6: null })).toBe(true);
      }),
      { numRuns: 20 },
    );
  });
});

describe('Bug #3: Multi-IP corporate proxy (Zscaler) vs iOS Safari HTTP/3 QUIC reconciliation', () => {
  it('NEVER overwrites a multi-IP proxy egress IP over confirmed TCP (h2 / http/1.1) or fresh navigate', () => {
    fc.assert(
      fc.property(
        publicIpv4Arb,
        publicIpv4Arb,
        fc.constantFrom('h2', 'H2', 'http/1.1', 'http/1.0'),
        fc.constantFrom('navigate', 'reload', 'back_forward'),
        fc.boolean(),
        (zscalerIp, ipifyIp, tcpProto, navType, wasManualRefresh) => {
          fc.pre(!sameIp(zscalerIp, ipifyIp));
          const result = makeResult({ ip: zscalerIp, source: 'cloudflare-edge', isSelf: true });
          expect(isConfirmedTcpProtocol(tcpProto)).toBe(true);

          const picked = pickReconciledIp({
            result,
            dualStack: { ipv4: ipifyIp, ipv6: null },
            wasManualRefresh,
            navType,
            navProtocol: tcpProto,
            latestLookupProtocol: tcpProto,
            hasLookupResourceEntry: true,
          });
          expect(picked).toBeNull();
        },
      ),
    );
  });

  it('NEVER reconciles on a brand-new navigate even over HTTP/3, or for non-cloudflare-edge sources', () => {
    fc.assert(
      fc.property(
        publicIpv4Arb,
        publicIpv4Arb,
        fc.constantFrom('h3', 'h3-29', ''),
        fc.constantFrom('ipwho.is', 'freeipapi.com', 'geojs.io'),
        (ipA, ipB, proto, staticSource) => {
          fc.pre(!sameIp(ipA, ipB));

          // Fresh navigate on cloudflare-edge
          expect(
            pickReconciledIp({
              result: makeResult({ ip: ipA, source: 'cloudflare-edge', isSelf: true }),
              dualStack: { ipv4: ipB, ipv6: null },
              wasManualRefresh: false,
              navType: 'navigate',
              navProtocol: proto,
            }),
          ).toBeNull();

          // Non-cloudflare-edge source even on reload
          expect(
            pickReconciledIp({
              result: makeResult({ ip: ipA, source: staticSource, isSelf: true }),
              dualStack: { ipv4: ipB, ipv6: null },
              wasManualRefresh: false,
              navType: 'reload',
              navProtocol: proto,
            }),
          ).toBeNull();
        },
      ),
    );
  });

  it('ALWAYS self-heals stale Cloudflare Edge IP on iOS Safari reload or My IP click over HTTP/3 or redacted "" protocol', () => {
    fc.assert(
      fc.property(
        publicIpv4Arb,
        publicIpv4Arb,
        fc.constantFrom('h3', 'h3-29', 'H3', ''),
        fc.boolean(),
        (staleEdgeIp, freshProbeIp, proto, wasManualRefresh) => {
          fc.pre(!sameIp(staleEdgeIp, freshProbeIp));
          const result = makeResult({
            ip: staleEdgeIp,
            type: 'IPv4',
            source: 'cloudflare-edge',
            isSelf: true,
          });
          const picked = pickReconciledIp({
            result,
            dualStack: { ipv4: freshProbeIp, ipv6: null },
            wasManualRefresh,
            navType: 'reload',
            navProtocol: proto,
            latestLookupProtocol: proto,
            hasLookupResourceEntry: true,
          });
          expect(picked).toBe(freshProbeIp);
        },
      ),
    );
  });

  it('tab-return (visibilitychange) stays completely silent behind Zscaler when dualStack baseline did not change, and updates whenever VPN/network changes', () => {
    fc.assert(
      fc.property(
        publicIpv4Arb,
        publicIpv4Arb,
        publicIpv4Arb,
        (zscalerEdgeIp, dualBefore, dualAfter) => {
          fc.pre(!sameIp(zscalerEdgeIp, dualBefore));
          const current = makeResult({ ip: zscalerEdgeIp, type: 'IPv4' });

          // Same dual-stack on tab return -> NO jump, even though zscalerEdgeIp !== dualBefore
          const unchanged = evaluateNetworkReturn(
            current,
            { ipv4: dualBefore, ipv6: null },
            { ipv4: ` ${dualBefore} `, ipv6: null },
          );
          expect(unchanged.shouldUpdate).toBe(false);
          expect(unchanged.nextIp).toBeNull();

          // Changed dual-stack (VPN toggle / Cellular <-> Wi-Fi) -> MUST update!
          if (!sameIp(dualBefore, dualAfter)) {
            const changed = evaluateNetworkReturn(
              current,
              { ipv4: dualBefore, ipv6: null },
              { ipv4: dualAfter, ipv6: null },
            );
            expect(changed.shouldUpdate).toBe(true);
            if (!sameIp(zscalerEdgeIp, dualAfter)) {
              expect(changed.nextIp).toBe(dualAfter);
            }
          }
        },
      ),
    );
  });
});

describe('Bug #6: iOS Safari double-QUIC Connection Migration trap in dual-stack probes', () => {
  it.each(['ipv4', 'ipv6'] as const)('shows %s before a stalled second probe finishes', async (fast) => {
    vi.stubGlobal('window', globalThis);
    const slow = fast === 'ipv4' ? 'ipv6' : 'ipv4';
    const addresses = { ipv4: '192.0.2.10', ipv6: '2001:db8::10' };
    const delayed = Promise.withResolvers<Response>();
    const first = Promise.withResolvers<unknown>();
    vi.stubGlobal('fetch', async (url: string) =>
      url.includes(fast === 'ipv4' ? 'api4.' : 'api6.')
        ? Response.json({ ip: addresses[fast] })
        : delayed.promise,
    );

    const result = detectDualStackIps(undefined, first.resolve);
    const partial = await first.promise;
    expect(partial).toEqual({ [fast]: addresses[fast], [slow]: null });
    delayed.resolve(Response.json({ ip: addresses[slow] }));
    expect(await result).toEqual(addresses);
    expect(partial).toEqual({ [fast]: addresses[fast], [slow]: null });
  });

  it('does not publish late results from a cancelled refresh', async () => {
    vi.stubGlobal('window', globalThis);
    vi.stubGlobal('fetch', async () => Response.json({ ip: '192.0.2.10' }));
    const progress = vi.fn();
    const controller = new AbortController();
    const result = detectDualStackIps(controller.signal, progress);
    controller.abort();
    await result;
    expect(progress).not.toHaveBeenCalled();
  });

  it('uses strictly TCP-only endpoints (never icanhazip.com) with cache-busting & no-store, and falls back cleanly on primary failure', async () => {
    await fc.assert(
      fc.asyncProperty(
        publicIpv4Arb,
        publicIpv6Arb,
        fc.boolean(),
        fc.integer({ min: 500, max: 599 }),
        async (v4, v6, primaryFails, errStatus) => {
          const seenUrls: string[] = [];
          const seenCacheModes: Array<RequestCache | undefined> = [];

          vi.stubGlobal('window', globalThis);
          vi.stubGlobal(
            'fetch',
            vi.fn(async (input: string | URL, init?: RequestInit) => {
              const url = String(input);
              seenUrls.push(url);
              seenCacheModes.push(init?.cache);

              if (primaryFails && url.includes('ipify.org')) {
                return new Response('err', { status: errStatus });
              }
              if (url.includes('api4.') || url.includes('ipv4.')) {
                return new Response(JSON.stringify({ ip: v4 }), { status: 200 });
              }
              return new Response(JSON.stringify({ ip: v6 }), { status: 200 });
            }),
          );

          const res = await detectDualStackIps();
          expect(res.ipv4).toBe(v4);
          expect(res.ipv6).toBe(v6);

          // Invariant: NEVER hit QUIC/HTTP3-enabled icanhazip.com
          for (const url of seenUrls) {
            expect(url).not.toContain('icanhazip.com');
            expect(url).toMatch(/[?&]_=\d+/);
          }
          for (const mode of seenCacheModes) {
            expect(mode).toBe('no-store');
          }
        },
      ),
      { numRuns: 25 },
    );
  });
});

describe('Bug #9: Streaming DNS leak test monotonicity, deduplication, and sorting', () => {
  it('streams monotonic partial reports as probes resolve, deduplicates IPs, and preserves exact hit counts', async () => {
    const resolverPoolArb = fc.array(
      fc.record({
        ip: publicIpv4Arb,
        country: fc.constantFrom('Japan', 'United States', 'Germany', 'Singapore'),
        provider: fc.constantFrom('Cloudflare, Inc.', 'Google LLC', 'Quad9'),
      }),
      { minLength: 1, maxLength: 3 },
    );

    await fc.assert(
      fc.asyncProperty(
        resolverPoolArb,
        fc.array(fc.oneof(fc.integer({ min: 0, max: 2 }), fc.constant(-1)), {
          minLength: 4,
          maxLength: 4,
        }),
        async (pool, probeOutcomes) => {
          const validCount = probeOutcomes.filter((idx) => idx >= 0).length;
          fc.pre(validCount > 0);

          let callIdx = 0;
          vi.stubGlobal(
            'fetch',
            vi.fn(async () => {
              const outcome = probeOutcomes[callIdx++];
              if (outcome === undefined || outcome < 0) {
                return new Response('fail', { status: 503 });
              }
              const chosen = pool[outcome % pool.length];
              return new Response(
                JSON.stringify({
                  dns: { ip: chosen.ip, geo: `${chosen.country} - ${chosen.provider}` },
                }),
                { status: 200 },
              );
            }),
          );

          const snapshots: DnsLeakReport[] = [];
          const finalReport = await runDnsLeakTest(undefined, (partial) => {
            snapshots.push(partial);
          });

          // Streamed once per successful probe, with monotonically increasing probe count & hits
          expect(snapshots.length).toBe(validCount);
          let prevTotalHits = 0;
          for (const snap of snapshots) {
            const totalHits = snap.resolvers.reduce((s, r) => s + r.hits, 0);
            expect(totalHits).toBeGreaterThan(prevTotalHits);
            prevTotalHits = totalHits;
          }

          // Final invariants: unique IPs, descending hit order, sum(hits) === validCount
          const ips = finalReport.resolvers.map((r) => r.ip);
          expect(new Set(ips).size).toBe(ips.length);
          expect(finalReport.resolvers.reduce((s, r) => s + r.hits, 0)).toBe(validCount);
          expect(finalReport.probesSucceeded).toBe(validCount);
          expect(finalReport.partial).toBe(validCount < finalReport.probesSent);
          for (let i = 1; i < finalReport.resolvers.length; i += 1) {
            expect(finalReport.resolvers[i - 1].hits).toBeGreaterThanOrEqual(
              finalReport.resolvers[i].hits,
            );
          }
        },
      ),
      { numRuns: 30 },
    );
  });

  it('Bug #15: settles promptly within timeout when 1..3 DNS probes stall indefinitely and marks result as partial', async () => {
    await fc.assert(
      fc.asyncProperty(
        publicIpv4Arb,
        fc.integer({ min: 1, max: 3 }),
        async (resolverIp, fastCount) => {
          let idx = 0;
          vi.stubGlobal(
            'fetch',
            vi.fn((_input: string | URL, init?: RequestInit) => {
              const myIdx = idx++;
              if (myIdx < fastCount) {
                return Promise.resolve(
                  new Response(
                    JSON.stringify({ dns: { ip: resolverIp, geo: 'Japan - Cloudflare, Inc.' } }),
                    { status: 200 },
                  ),
                );
              }
              // Stalled probe that only terminates when the per-probe deadline aborts its signal
              return new Promise<Response>((_resolve, reject) => {
                init?.signal?.addEventListener(
                  'abort',
                  () => reject(new DOMException('Aborted', 'AbortError')),
                  { once: true },
                );
              });
            }),
          );

          const report = await runDnsLeakTest(undefined, undefined, 25);
          expect(report.probesSent).toBe(4);
          expect(report.probesSucceeded).toBe(fastCount);
          expect(report.partial).toBe(true);
          expect(report.resolvers).toHaveLength(1);
          expect(report.resolvers[0].ip).toBe(resolverIp);
          expect(report.resolvers[0].hits).toBe(fastCount);
        },
      ),
      { numRuns: 10 },
    );
  });
});

describe('Bug #11: Client input sanitization & sameIp equivalence relation', () => {
  it('sanitizeInput is idempotent and strips protocols, paths, query strings, and trailing dots', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('http://', 'https://', 'HTTPS://', ''),
        publicIpv4Arb,
        fc.constantFrom('', '/foo/bar', '?q=1', '#hash', '.'),
        (proto, host, suffix) => {
          const once = sanitizeInput(`  ${proto}${host}${suffix}  `);
          const twice = sanitizeInput(once);
          expect(once).toBe(host);
          expect(twice).toBe(once);
        },
      ),
    );
  });

  it('sameIp is reflexive, symmetric, and invariant to case and surrounding whitespace', () => {
    fc.assert(
      fc.property(publicIpArb, publicIpArb, (a, b) => {
        expect(sameIp(a, a)).toBe(true);
        expect(sameIp(`  ${a.toUpperCase()} `, a.toLowerCase())).toBe(true);
        expect(sameIp(a, b)).toBe(sameIp(b, a));
        expect(sameIp(a, null)).toBe(false);
        expect(sameIp(null, null)).toBe(false);
      }),
    );
  });
});

describe('Bug #13: Split-tunnel / multi-IP proxy primary IPv4 highlight & labeled alternate egress', () => {
  it('always displays selfIp in the primary IPv4/IPv6 box (matching header) and exposes differing probe IP as alternate', () => {
    fc.assert(
      fc.property(publicIpv4Arb, publicIpv4Arb, (edgeV4, probeV4) => {
        const display = resolveDualStackDisplay(
          { ip: edgeV4, type: 'IPv4' },
          { ipv4: probeV4, ipv6: null },
        );
        // Primary IPv4 box ALWAYS matches the visitor's active edge IP (so it highlights cleanly)
        expect(display.ipv4).toBe(edgeV4);
        expect(display.ipv6).toBeNull();
        expect(display.alternateIpv6).toBeNull();

        if (sameIp(edgeV4, probeV4)) {
          // Normal network: no extra alternate row
          expect(display.alternateIpv4).toBeNull();
        } else {
          // Multi-IP proxy / split-tunnel (e.g. Zscaler): alternate row surfaces the differing probe IP
          expect(display.alternateIpv4).toBe(probeV4);
          // Clicking back to edgeV4 still counts as own IP even when result.isSelf is false
          expect(
            isOwnIpResult(
              makeResult({ ip: edgeV4, isSelf: false }),
              { ipv4: probeV4, ipv6: null },
              { ip: edgeV4, type: 'IPv4' },
            ),
          ).toBe(true);
        }
      }),
    );
  });

  it('produces zero alternate rows on normal dual-stack networks where selfIp matches either dualStack address', () => {
    fc.assert(
      fc.property(publicIpv4Arb, publicIpv6Arb, fc.boolean(), (v4, v6, selfIsV6) => {
        const selfIp = selfIsV6
          ? { ip: v6, type: 'IPv6' as const }
          : { ip: v4, type: 'IPv4' as const };
        const display = resolveDualStackDisplay(selfIp, { ipv4: v4, ipv6: v6 });
        expect(display.ipv4).toBe(v4);
        expect(display.ipv6).toBe(v6);
        expect(display.alternateIpv4).toBeNull();
        expect(display.alternateIpv6).toBeNull();
      }),
    );
  });
});
