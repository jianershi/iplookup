export interface DualStackIps {
  ipv4: string | null;
  ipv6: string | null;
}

export interface DnsResolverInfo {
  ip: string;
  geo: string;
  country: string | null;
  provider: string | null;
  hits: number;
}

export interface DnsLeakReport {
  resolvers: DnsResolverInfo[];
  ednsSubnet: { ip: string; geo: string } | null;
  probesSent: number;
  probesSucceeded: number;
  partial: boolean;
  source: 'edns.ip-api.com' | 'bash.ws';
  testedAt: number;
}

const DNS_PROBE_TIMEOUT_MS = 4500;

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  parentSignal?: AbortSignal,
): Promise<Response> {
  const controller = new AbortController();
  const timeout = globalThis.setTimeout(() => controller.abort(), timeoutMs);
  const onParentAbort = () => controller.abort();
  parentSignal?.addEventListener('abort', onParentAbort, { once: true });

  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    globalThis.clearTimeout(timeout);
    parentSignal?.removeEventListener('abort', onParentAbort);
  }
}

function randomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

async function fetchSingleStackIp(
  urls: readonly string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string | null> {
  for (const url of urls) {
    if (signal?.aborted) return null;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), timeoutMs);
    const onParentAbort = () => controller.abort();
    signal?.addEventListener('abort', onParentAbort, { once: true });

    try {
      const res = await fetch(url, {
        cache: 'no-store',
        signal: controller.signal,
      });
      if (!res.ok) continue;
      const text = (await res.text()).trim();
      if (!text) continue;
      if (text.startsWith('{')) {
        const data = JSON.parse(text) as { ip?: unknown };
        if (typeof data.ip === 'string' && data.ip.trim()) return data.ip.trim();
      } else if (/^[0-9a-fA-F:.]+$/.test(text)) {
        return text;
      }
    } catch {
      // Try next fallback endpoint
    } finally {
      window.clearTimeout(timeout);
      signal?.removeEventListener('abort', onParentAbort);
    }
  }
  return null;
}

/**
 * Detects both IPv4 and IPv6 public addresses in parallel using strictly TCP-only (non-HTTP/3)
 * single-stack endpoints. Avoiding HTTP/3 (QUIC) endpoints like icanhazip.com is critical on
 * iOS Safari because QUIC Connection Migration carries the OLD IP across VPN/Wi-Fi/Cellular switches,
 * whereas TCP sockets cannot migrate and always report the live interface IP.
 */
export async function detectDualStackIps(
  signal?: AbortSignal,
  onProgress?: (partial: DualStackIps) => void,
): Promise<DualStackIps> {
  const bust = Date.now();
  const ips: DualStackIps = { ipv4: null, ipv6: null };
  const report = (family: keyof DualStackIps) => (ip: string | null) => {
    if (!ip || signal?.aborted) return;
    ips[family] = ip;
    onProgress?.({ ...ips });
  };

  await Promise.all([
    fetchSingleStackIp(
      [
        `https://api4.ipify.org?format=json&_=${bust}`,
        `https://ipv4.seeip.org/jsonip?_=${bust}`,
      ],
      3500,
      signal,
    ).then(report('ipv4')),
    fetchSingleStackIp(
      [
        `https://api6.ipify.org?format=json&_=${bust}`,
        `https://ipv6.seeip.org/jsonip?_=${bust}`,
      ],
      2500,
      signal,
    ).then(report('ipv6')),
  ]);
  return ips;
}

function parseGeoLabel(geo: string): { country: string | null; provider: string | null } {
  const parts = geo.split(' - ');
  if (parts.length >= 2) {
    return {
      country: parts[0]?.trim() || null,
      provider: parts.slice(1).join(' - ').trim() || null,
    };
  }
  return { country: geo.trim() || null, provider: null };
}

interface EdnsResponse {
  dns?: { ip?: string; geo?: string };
  edns?: { ip?: string; geo?: string };
}

async function runEdnsIpApiTest(
  probes: number,
  timeoutMs: number,
  signal?: AbortSignal,
  onProgress?: (partial: DnsLeakReport) => void,
): Promise<DnsLeakReport | null> {
  const byIp = new Map<string, DnsResolverInfo>();
  let ednsSubnet: { ip: string; geo: string } | null = null;
  let completed = 0;

  const buildReport = (): DnsLeakReport => ({
    resolvers: [...byIp.values()]
      .map((r) => ({ ...r }))
      .sort((a, b) => b.hits - a.hits),
    ednsSubnet,
    probesSent: probes,
    probesSucceeded: completed,
    partial: completed < probes,
    source: 'edns.ip-api.com',
    testedAt: Date.now(),
  });

  const requests = Array.from({ length: probes }, async () => {
    // edns.ip-api.com requires a 32-character lowercase alphanumeric subdomain
    const subdomain = randomHex(16);
    try {
      const res = await fetchWithTimeout(
        `https://${subdomain}.edns.ip-api.com/json`,
        { cache: 'no-store' },
        timeoutMs,
        signal,
      );
      if (!res.ok) return;
      const item = (await res.json()) as EdnsResponse;
      if (!item?.dns?.ip) return;

      completed += 1;
      const ip = item.dns.ip.trim();
      const geo = item.dns.geo?.trim() ?? '';
      const existing = byIp.get(ip);
      if (existing) {
        existing.hits += 1;
      } else {
        const { country, provider } = parseGeoLabel(geo);
        byIp.set(ip, { ip, geo, country, provider, hits: 1 });
      }
      if (!ednsSubnet && item.edns?.ip) {
        ednsSubnet = {
          ip: item.edns.ip.trim(),
          geo: item.edns.geo?.trim() ?? '',
        };
      }
      // Stream partial results immediately as the first probe resolves
      if (!signal?.aborted) {
        onProgress?.(buildReport());
      }
    } catch (err) {
      // Only propagate caller-initiated aborts; per-probe timeouts settle gracefully as partial results
      if (signal?.aborted && (err as Error).name === 'AbortError') throw err;
    }
  });

  await Promise.all(requests);
  if (byIp.size === 0) return null;

  return buildReport();
}

interface BashWsEntry {
  ip?: string;
  country_name?: string;
  asn?: string;
  org?: string;
  type?: string;
}

async function runBashWsFallback(
  probes: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<DnsLeakReport | null> {
  const testId = String(Math.floor(1_000_000 + Math.random() * 8_999_999));

  // Trigger randomized DNS queries against bash.ws authoritative nameserver with per-probe deadline
  const probeResults = await Promise.all(
    Array.from({ length: probes }, async (_, idx) => {
      try {
        await fetchWithTimeout(
          `https://${idx + 1}.${testId}.bash.ws/`,
          { mode: 'no-cors', cache: 'no-store' },
          timeoutMs,
          signal,
        );
        return true;
      } catch {
        return false;
      }
    }),
  );

  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }

  let res: Response;
  try {
    res = await fetchWithTimeout(
      `https://bash.ws/dnsleak/test/${testId}?json`,
      { cache: 'no-store' },
      timeoutMs,
      signal,
    );
  } catch (err) {
    if (signal?.aborted && (err as Error).name === 'AbortError') throw err;
    return null;
  }
  if (!res.ok) return null;

  const data = (await res.json()) as BashWsEntry[] | { error?: string };
  if (!Array.isArray(data)) return null;

  const byIp = new Map<string, DnsResolverInfo>();
  for (const entry of data) {
    if (entry.type !== 'dns' || !entry.ip) continue;
    const ip = entry.ip.trim();
    const country = entry.country_name?.trim() || null;
    const provider = entry.org?.trim() || entry.asn?.trim() || null;
    const geo = [country, provider].filter(Boolean).join(' - ');
    const existing = byIp.get(ip);
    if (existing) {
      existing.hits += 1;
    } else {
      byIp.set(ip, { ip, geo, country, provider, hits: 1 });
    }
  }

  if (byIp.size === 0) return null;

  const probesSucceeded = probeResults.filter(Boolean).length;
  return {
    resolvers: [...byIp.values()],
    ednsSubnet: null,
    probesSent: probes,
    probesSucceeded,
    partial: probesSucceeded < probes,
    source: 'bash.ws',
    testedAt: Date.now(),
  };
}

/**
 * Runs a free browser-based DNS leak test by querying multiple randomized subdomains.
 * Uses edns.ip-api.com first (valid wildcard TLS + CORS + EDNS subnet detection) and falls back to bash.ws.
 * Each probe has a bounded timeout so a single stalled request cannot hang the test indefinitely.
 */
export async function runDnsLeakTest(
  signal?: AbortSignal,
  onProgress?: (partial: DnsLeakReport) => void,
  timeoutMs = DNS_PROBE_TIMEOUT_MS,
): Promise<DnsLeakReport> {
  const probes = 4;
  const primary = await runEdnsIpApiTest(probes, timeoutMs, signal, onProgress);
  if (primary) return primary;

  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }

  const fallback = await runBashWsFallback(probes, timeoutMs, signal);
  if (fallback) return fallback;

  throw new Error(
    'DNS leak test could not reach free test endpoints. An ad blocker or firewall may be blocking them.',
  );
}
