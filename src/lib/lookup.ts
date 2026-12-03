import type { IpLookupResult, LookupErrorResponse } from './types';

const IPV4_REGEX =
  /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const IPV6_REGEX = /^[0-9a-fA-F:]+$/;
const DOMAIN_REGEX =
  /^(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,63}$/;

/**
 * Strips protocol, paths, trailing dots, and ports so users can paste full URLs or hostnames.
 */
export function sanitizeInput(raw: string): string {
  let value = raw.trim();
  if (!value) return '';
  try {
    value = decodeURIComponent(value);
  } catch {
    // Keep original string if percent-encoding is malformed
  }
  value = value.replace(/^https?:\/\//i, '');
  value = value.split(/[/?#]/)[0] ?? '';
  value = value.replace(/\.$/, '');
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    if (end !== -1) value = value.slice(1, end);
  } else if (!value.includes('::') && value.split(':').length === 2) {
    value = value.split(':')[0] ?? value;
  }
  return value.trim();
}

export function countryCodeToFlag(code: string | null): string {
  if (!code || !/^[a-zA-Z]{2}$/.test(code)) return '';
  return String.fromCodePoint(
    ...[...code.toUpperCase()].map((char) => 0x1f1e6 + char.charCodeAt(0) - 65),
  );
}

function normalizeIp(ip: string): string {
  const trimmed = ip.trim().toLowerCase();
  if (!trimmed.includes(':')) return trimmed;

  // Expand IPv6 zero-compression (::) so different valid representations match reliably
  const halves = trimmed.split('::');
  if (halves.length > 2) return trimmed;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = halves.length === 2 ? Math.max(0, 8 - left.length - right.length) : 0;
  const groups = [...left, ...Array<string>(missing).fill('0'), ...right];
  if (groups.length !== 8) return trimmed;
  return groups.map((g) => g.padStart(4, '0')).join(':');
}

export function sameIp(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  if (!a || !b) return false;
  return normalizeIp(a) === normalizeIp(b);
}

function isIpAddress(value: string): boolean {
  if (IPV4_REGEX.test(value)) return true;
  return value.includes(':') && IPV6_REGEX.test(value);
}

async function resolveDomainClient(domain: string, signal?: AbortSignal): Promise<string[]> {
  const fetchType = async (type: 'A' | 'AAAA'): Promise<string[]> => {
    try {
      const res = await fetch(
        `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(domain)}&type=${type}`,
        { headers: { accept: 'application/dns-json' }, signal },
      );
      if (!res.ok) return [];
      const data = (await res.json()) as { Answer?: Array<{ type: number; data: string }> };
      const code = type === 'A' ? 1 : 28;
      return (data.Answer ?? [])
        .filter((record) => record.type === code && typeof record.data === 'string')
        .map((record) => record.data);
    } catch {
      return [];
    }
  };

  const [v4, v6] = await Promise.all([fetchType('A'), fetchType('AAAA')]);
  return [...new Set([...v4, ...v6])];
}

async function lookupDirectHttps(target: string | undefined, signal?: AbortSignal): Promise<IpLookupResult> {
  let ipToQuery = target ?? '';
  let resolvedIps: string[] | undefined;

  if (ipToQuery) {
    const isIp = isIpAddress(ipToQuery);
    const isDomain = !isIp && DOMAIN_REGEX.test(ipToQuery);
    if (!isIp && !isDomain) {
      throw new Error(`"${ipToQuery}" is not a valid IPv4, IPv6, or domain name.`);
    }
    if (isDomain) {
      resolvedIps = await resolveDomainClient(ipToQuery, signal);
      if (resolvedIps.length === 0) {
        throw new Error(`Could not resolve DNS records for "${ipToQuery}".`);
      }
      ipToQuery = resolvedIps[0];
    }
  }

  // Primary static HTTPS+CORS provider: ipwho.is
  try {
    const url = ipToQuery ? `https://ipwho.is/${encodeURIComponent(ipToQuery)}` : 'https://ipwho.is/';
    const res = await fetch(url, { signal });
    if (res.ok) {
      const data = (await res.json()) as {
        success?: boolean;
        message?: string;
        ip?: string;
        city?: string;
        region?: string;
        region_code?: string;
        country?: string;
        country_code?: string;
        continent?: string;
        postal?: string;
        latitude?: number;
        longitude?: number;
        timezone?: { id?: string };
        connection?: { asn?: number; org?: string; isp?: string };
      };
      if (data.success && data.ip) {
        return {
          ip: data.ip,
          query: target || data.ip,
          type: data.ip.includes(':') ? 'IPv6' : 'IPv4',
          isSelf: !target,
          ...(resolvedIps ? { resolvedIps } : {}),
          city: data.city || null,
          region: data.region || null,
          regionCode: data.region_code || null,
          country: data.country || null,
          countryCode: data.country_code || null,
          continent: data.continent || null,
          postal: data.postal || null,
          latitude: typeof data.latitude === 'number' ? data.latitude : null,
          longitude: typeof data.longitude === 'number' ? data.longitude : null,
          timezone: data.timezone?.id || null,
          asn: typeof data.connection?.asn === 'number' ? data.connection.asn : null,
          org: data.connection?.org || null,
          isp: data.connection?.isp || null,
          source: 'ipwho.is',
        };
      }
      if (data.success === false && data.message) {
        throw new Error(data.message);
      }
    }
  } catch (err) {
    if ((err as Error).name === 'AbortError') throw err;
  }

  // Fallback static HTTPS+CORS provider: freeipapi.com
  const fallbackUrl = ipToQuery
    ? `https://freeipapi.com/api/json/${encodeURIComponent(ipToQuery)}`
    : 'https://freeipapi.com/api/json';
  const fallbackRes = await fetch(fallbackUrl, { signal });
  if (!fallbackRes.ok) {
    throw new Error('Unable to reach geolocation providers. Please try again.');
  }
  const fb = (await fallbackRes.json()) as {
    ipAddress?: string;
    cityName?: string;
    regionName?: string;
    countryName?: string;
    countryCode?: string;
    continent?: string;
    zipCode?: string;
    latitude?: number;
    longitude?: number;
    timeZones?: string[];
    asn?: string;
    asnOrganization?: string;
  };
  if (!fb.ipAddress) {
    throw new Error(`No geolocation record found for "${target ?? 'your IP'}".`);
  }
  const parsedAsn = fb.asn ? Number(String(fb.asn).replace(/^AS/i, '')) : null;
  return {
    ip: fb.ipAddress,
    query: target || fb.ipAddress,
    type: fb.ipAddress.includes(':') ? 'IPv6' : 'IPv4',
    isSelf: !target,
    ...(resolvedIps ? { resolvedIps } : {}),
    city: fb.cityName && fb.cityName !== '-' ? fb.cityName : null,
    region: fb.regionName && fb.regionName !== '-' ? fb.regionName : null,
    regionCode: null,
    country: fb.countryName && fb.countryName !== '-' ? fb.countryName : null,
    countryCode: fb.countryCode && fb.countryCode !== '-' ? fb.countryCode : null,
    continent: fb.continent && fb.continent !== '-' ? fb.continent : null,
    postal: fb.zipCode && fb.zipCode !== '-' ? fb.zipCode : null,
    latitude: typeof fb.latitude === 'number' ? fb.latitude : null,
    longitude: typeof fb.longitude === 'number' ? fb.longitude : null,
    timezone: fb.timeZones?.[0] || null,
    asn: parsedAsn && !Number.isNaN(parsedAsn) ? parsedAsn : null,
    org: fb.asnOrganization || null,
    isp: fb.asnOrganization || null,
    source: 'freeipapi.com',
  };
}

/**
 * Looks up an IP or domain using the same-origin Cloudflare Worker API first.
 * Automatically falls back to direct HTTPS+CORS providers when hosted statically (e.g. GitHub Pages).
 */
export async function lookupIp(
  target?: string,
  signal?: AbortSignal,
): Promise<IpLookupResult> {
  // Static builds (e.g. GitHub Pages) have no Worker backend; query HTTPS providers directly
  if (typeof __STATIC_BUILD__ !== 'undefined' && __STATIC_BUILD__) {
    return lookupDirectHttps(target, signal);
  }

  const endpoint = target
    ? `/api/lookup/${encodeURIComponent(target)}`
    : '/api/lookup';

  try {
    const response = await fetch(endpoint, {
      cache: 'no-store',
      headers: { accept: 'application/json' },
      signal,
    });
    const contentType = response.headers.get('content-type') ?? '';
    if (contentType.includes('application/json')) {
      const payload = (await response.json()) as IpLookupResult | LookupErrorResponse;
      if (!response.ok || 'error' in payload) {
        const message = 'error' in payload ? payload.error : `Lookup failed (${response.status})`;
        throw new Error(message);
      }
      return payload;
    }
  } catch (err) {
    if ((err as Error).name === 'AbortError') throw err;
    // Propagate explicit API validation/lookup errors rather than masking them
    if (
      err instanceof Error &&
      !err.message.includes('Failed to fetch') &&
      !err.message.includes('NetworkError')
    ) {
      throw err;
    }
  }

  return lookupDirectHttps(target, signal);
}
