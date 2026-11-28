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
  source: 'edns.ip-api.com' | 'bash.ws';
  testedAt: number;
}

function randomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

async function fetchSingleStackIp(
  url: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 4000);
  const onParentAbort = () => controller.abort();
  signal?.addEventListener('abort', onParentAbort, { once: true });

  try {
    const res = await fetch(url, {
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { ip?: unknown };
    return typeof data.ip === 'string' && data.ip.trim() ? data.ip.trim() : null;
  } catch {
    return null;
  } finally {
    window.clearTimeout(timeout);
    signal?.removeEventListener('abort', onParentAbort);
  }
}

/**
 * Detects both IPv4 and IPv6 public addresses in parallel using single-stack endpoints.
 */
export async function detectDualStackIps(
  signal?: AbortSignal,
): Promise<DualStackIps> {
  const [ipv4, ipv6] = await Promise.all([
    fetchSingleStackIp('https://api4.ipify.org?format=json', signal),
    fetchSingleStackIp('https://api6.ipify.org?format=json', signal),
  ]);
  return { ipv4, ipv6 };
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
  signal?: AbortSignal,
): Promise<DnsLeakReport | null> {
  const requests = Array.from({ length: probes }, async () => {
    // edns.ip-api.com requires a 32-character lowercase alphanumeric subdomain
    const subdomain = randomHex(16);
    try {
      const res = await fetch(`https://${subdomain}.edns.ip-api.com/json`, {
        cache: 'no-store',
        signal,
      });
      if (!res.ok) return null;
      return (await res.json()) as EdnsResponse;
    } catch (err) {
      if ((err as Error).name === 'AbortError') throw err;
      return null;
    }
  });

  const settled = await Promise.all(requests);
  const byIp = new Map<string, DnsResolverInfo>();
  let ednsSubnet: { ip: string; geo: string } | null = null;

  for (const item of settled) {
    if (!item?.dns?.ip) continue;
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
  }

  if (byIp.size === 0) return null;

  const resolvers = [...byIp.values()].sort((a, b) => b.hits - a.hits);
  return {
    resolvers,
    ednsSubnet,
    probesSent: probes,
    source: 'edns.ip-api.com',
    testedAt: Date.now(),
  };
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
  signal?: AbortSignal,
): Promise<DnsLeakReport | null> {
  const testId = String(Math.floor(1_000_000 + Math.random() * 8_999_999));

  // Trigger randomized DNS queries against bash.ws authoritative nameserver
  await Promise.all(
    Array.from({ length: probes }, (_, idx) =>
      fetch(`https://${idx + 1}.${testId}.bash.ws/`, {
        mode: 'no-cors',
        cache: 'no-store',
        signal,
      }).catch(() => undefined),
    ),
  );

  const res = await fetch(`https://bash.ws/dnsleak/test/${testId}?json`, {
    cache: 'no-store',
    signal,
  });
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

  return {
    resolvers: [...byIp.values()],
    ednsSubnet: null,
    probesSent: probes,
    source: 'bash.ws',
    testedAt: Date.now(),
  };
}

/**
 * Runs a free browser-based DNS leak test by querying multiple randomized subdomains.
 * Uses edns.ip-api.com first (valid wildcard TLS + CORS + EDNS subnet detection) and falls back to bash.ws.
 */
export async function runDnsLeakTest(
  signal?: AbortSignal,
): Promise<DnsLeakReport> {
  const probes = 6;
  const primary = await runEdnsIpApiTest(probes, signal);
  if (primary) return primary;

  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }

  const fallback = await runBashWsFallback(probes, signal);
  if (fallback) return fallback;

  throw new Error(
    'DNS leak test could not reach free test endpoints. An ad blocker or firewall may be blocking them.',
  );
}
