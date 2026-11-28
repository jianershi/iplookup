import type { IpLookupResult, LookupErrorResponse } from '../src/lib/types';

export interface Env {
  ASSETS: Fetcher;
  IPINFO_TOKEN?: string;
}

const IPV4_REGEX =
  /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const IPV6_REGEX = /^[0-9a-fA-F:]+$/;
const DOMAIN_REGEX =
  /^(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,63}$/;

function isIpAddress(value: string): boolean {
  if (IPV4_REGEX.test(value)) return true;
  return value.includes(':') && IPV6_REGEX.test(value);
}

function isLocalOrPrivateIp(ip: string): boolean {
  if (!ip) return true;
  if (ip === '::1' || ip === '127.0.0.1' || ip === 'localhost') return true;
  if (ip.startsWith('10.') || ip.startsWith('192.168.') || ip.startsWith('127.')) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return true;
  if (ip.toLowerCase().startsWith('fc') || ip.toLowerCase().startsWith('fd') || ip.toLowerCase().startsWith('fe80:')) {
    return true;
  }
  return false;
}

function sanitizeTarget(raw: string): string {
  let cleaned = decodeURIComponent(raw).trim();
  // Strip protocol if someone pastes a URL
  cleaned = cleaned.replace(/^https?:\/\//i, '');
  // Strip path, query, hash
  cleaned = cleaned.split(/[/?#]/)[0] ?? '';
  // Strip trailing dot on FQDN
  cleaned = cleaned.replace(/\.$/, '');
  // Strip IPv6 brackets and optional port
  if (cleaned.startsWith('[')) {
    const closeIdx = cleaned.indexOf(']');
    if (closeIdx !== -1) cleaned = cleaned.slice(1, closeIdx);
  } else if (!cleaned.includes('::') && cleaned.split(':').length === 2) {
    cleaned = cleaned.split(':')[0] ?? cleaned;
  }
  return cleaned.trim();
}

function prefersJson(request: Request): boolean {
  const ua = (request.headers.get('user-agent') ?? '').toLowerCase();
  const accept = (request.headers.get('accept') ?? '').toLowerCase();
  if (
    ua.startsWith('curl/') ||
    ua.startsWith('httpie/') ||
    ua.startsWith('wget/') ||
    ua.startsWith('xh/') ||
    ua.startsWith('powershell/')
  ) {
    return true;
  }
  return accept.includes('application/json') && !accept.includes('text/html');
}

function jsonResponse(body: IpLookupResult | LookupErrorResponse, status = 200, cacheControl = 'no-store'): Response {
  return new Response(JSON.stringify(body, null, 2) + '\n', {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': cacheControl,
      'access-control-allow-origin': '*',
    },
  });
}

async function resolveDomainDoH(domain: string): Promise<string[]> {
  const queryType = async (type: 'A' | 'AAAA'): Promise<string[]> => {
    try {
      const res = await fetch(
        `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(domain)}&type=${type}`,
        {
          headers: { accept: 'application/dns-json' },
        },
      );
      if (!res.ok) return [];
      const data = (await res.json()) as {
        Answer?: Array<{ type: number; data: string }>;
      };
      const expectedType = type === 'A' ? 1 : 28;
      return (data.Answer ?? [])
        .filter((a) => a.type === expectedType && typeof a.data === 'string')
        .map((a) => a.data);
    } catch {
      return [];
    }
  };

  const [ipv4s, ipv6s] = await Promise.all([queryType('A'), queryType('AAAA')]);
  return [...new Set([...ipv4s, ...ipv6s])];
}

const CONTINENT_NAMES: Record<string, string> = {
  AF: 'Africa',
  AN: 'Antarctica',
  AS: 'Asia',
  EU: 'Europe',
  NA: 'North America',
  OC: 'Oceania',
  SA: 'South America',
};

const regionDisplayNames = new Intl.DisplayNames(['en'], { type: 'region' });

function countryCodeToName(code: string | null): string | null {
  if (!code) return null;
  const upper = code.trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(upper)) return code;
  try {
    return regionDisplayNames.of(upper) ?? upper;
  } catch {
    return upper;
  }
}

function continentCodeToName(code: string | null): string | null {
  if (!code) return null;
  const upper = code.trim().toUpperCase();
  return CONTINENT_NAMES[upper] ?? code;
}

function lookupFromCloudflareCf(request: Request): IpLookupResult | null {
  const cf = request.cf as Record<string, unknown> | undefined;
  const clientIp =
    request.headers.get('cf-connecting-ip') ??
    request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ??
    '';

  if (!cf || !clientIp || isLocalOrPrivateIp(clientIp)) {
    return null;
  }

  const lat = cf.latitude != null ? Number(cf.latitude) : null;
  const lon = cf.longitude != null ? Number(cf.longitude) : null;

  if (lat == null || lon == null || Number.isNaN(lat) || Number.isNaN(lon)) {
    return null;
  }

  const countryCode = typeof cf.country === 'string' ? cf.country.toUpperCase() : null;
  const continentCode = typeof cf.continent === 'string' ? cf.continent.toUpperCase() : null;

  return {
    ip: clientIp,
    query: clientIp,
    type: clientIp.includes(':') ? 'IPv6' : 'IPv4',
    isSelf: true,
    city: typeof cf.city === 'string' ? cf.city : null,
    region: typeof cf.region === 'string' ? cf.region : null,
    regionCode: typeof cf.regionCode === 'string' ? cf.regionCode : null,
    country: countryCodeToName(countryCode),
    countryCode,
    continent: continentCodeToName(continentCode),
    postal: typeof cf.postalCode === 'string' ? cf.postalCode : null,
    latitude: lat,
    longitude: lon,
    timezone: typeof cf.timezone === 'string' ? cf.timezone : null,
    asn: typeof cf.asn === 'number' ? cf.asn : null,
    org: typeof cf.asOrganization === 'string' ? cf.asOrganization : null,
    isp: typeof cf.asOrganization === 'string' ? cf.asOrganization : null,
    source: 'cloudflare-edge',
  };
}

async function fetchFromIpInfo(ip: string, token: string, query: string): Promise<IpLookupResult | null> {
  try {
    const endpoint = ip ? `https://ipinfo.io/${encodeURIComponent(ip)}/json` : 'https://ipinfo.io/json';
    const res = await fetch(`${endpoint}?token=${encodeURIComponent(token)}`);
    if (!res.ok) return null;
    const data = (await res.json()) as Record<string, unknown>;
    if (data.bogon || !data.ip) return null;

    const [latStr, lonStr] = typeof data.loc === 'string' ? data.loc.split(',') : [];
    const orgRaw = typeof data.org === 'string' ? data.org : null;
    const asnMatch = orgRaw?.match(/^AS(\d+)\s*(.*)$/i);

    return {
      ip: String(data.ip),
      query: query || String(data.ip),
      city: typeof data.city === 'string' ? data.city : null,
      region: typeof data.region === 'string' ? data.region : null,
      regionCode: null,
      country: typeof data.country === 'string' ? countryCodeToName(data.country) : null,
      countryCode: typeof data.country === 'string' ? data.country.toUpperCase() : null,
      continent: null,
      postal: typeof data.postal === 'string' ? data.postal : null,
      latitude: latStr ? Number(latStr) : null,
      longitude: lonStr ? Number(lonStr) : null,
      timezone: typeof data.timezone === 'string' ? data.timezone : null,
      asn: asnMatch ? Number(asnMatch[1]) : null,
      org: asnMatch ? asnMatch[2] || orgRaw : orgRaw,
      isp: asnMatch ? asnMatch[2] || orgRaw : orgRaw,
      source: 'ipinfo.io',
    };
  } catch {
    return null;
  }
}

async function fetchFromIpWhoIs(ip: string, query: string): Promise<IpLookupResult | null> {
  try {
    const endpoint = ip ? `https://ipwho.is/${encodeURIComponent(ip)}` : 'https://ipwho.is/';
    const res = await fetch(endpoint);
    if (!res.ok) return null;
    const data = (await res.json()) as {
      success?: boolean;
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
    if (!data.success || !data.ip) return null;

    return {
      ip: data.ip,
      query: query || data.ip,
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
  } catch {
    return null;
  }
}

async function fetchFromIpApi(ip: string, query: string): Promise<IpLookupResult | null> {
  try {
    const fields =
      'status,message,continent,country,countryCode,region,regionName,city,zip,lat,lon,timezone,isp,org,as,query';
    const endpoint = ip
      ? `http://ip-api.com/json/${encodeURIComponent(ip)}?fields=${fields}`
      : `http://ip-api.com/json/?fields=${fields}`;
    const res = await fetch(endpoint);
    if (!res.ok) return null;
    const data = (await res.json()) as {
      status?: string;
      query?: string;
      continent?: string;
      country?: string;
      countryCode?: string;
      region?: string;
      regionName?: string;
      city?: string;
      zip?: string;
      lat?: number;
      lon?: number;
      timezone?: string;
      isp?: string;
      org?: string;
      as?: string;
    };
    if (data.status !== 'success' || !data.query) return null;

    const asnMatch = data.as?.match(/^AS(\d+)/i);
    return {
      ip: data.query,
      query: query || data.query,
      city: data.city || null,
      region: data.regionName || null,
      regionCode: data.region || null,
      country: data.country || null,
      countryCode: data.countryCode || null,
      continent: data.continent || null,
      postal: data.zip || null,
      latitude: typeof data.lat === 'number' ? data.lat : null,
      longitude: typeof data.lon === 'number' ? data.lon : null,
      timezone: data.timezone || null,
      asn: asnMatch ? Number(asnMatch[1]) : null,
      org: data.org || null,
      isp: data.isp || null,
      source: 'ip-api.com',
    };
  } catch {
    return null;
  }
}

async function fetchFromFreeIpApi(ip: string, query: string): Promise<IpLookupResult | null> {
  try {
    const endpoint = ip
      ? `https://freeipapi.com/api/json/${encodeURIComponent(ip)}`
      : 'https://freeipapi.com/api/json';
    const res = await fetch(endpoint);
    if (!res.ok) return null;
    const data = (await res.json()) as {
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
    if (!data.ipAddress) return null;

    const parsedAsn = data.asn ? Number(String(data.asn).replace(/^AS/i, '')) : null;
    return {
      ip: data.ipAddress,
      query: query || data.ipAddress,
      city: data.cityName && data.cityName !== '-' ? data.cityName : null,
      region: data.regionName && data.regionName !== '-' ? data.regionName : null,
      regionCode: null,
      country: data.countryName && data.countryName !== '-' ? data.countryName : null,
      countryCode: data.countryCode && data.countryCode !== '-' ? data.countryCode : null,
      continent: data.continent && data.continent !== '-' ? data.continent : null,
      postal: data.zipCode && data.zipCode !== '-' ? data.zipCode : null,
      latitude: typeof data.latitude === 'number' ? data.latitude : null,
      longitude: typeof data.longitude === 'number' ? data.longitude : null,
      timezone: data.timeZones?.[0] || null,
      asn: parsedAsn && !Number.isNaN(parsedAsn) ? parsedAsn : null,
      org: data.asnOrganization || null,
      isp: data.asnOrganization || null,
      source: 'freeipapi.com',
    };
  } catch {
    return null;
  }
}

async function lookupIpUpstream(ip: string, query: string, env: Env): Promise<IpLookupResult | null> {
  if (env.IPINFO_TOKEN) {
    const r = await fetchFromIpInfo(ip, env.IPINFO_TOKEN, query);
    if (r) return r;
  }
  const fromIpWho = await fetchFromIpWhoIs(ip, query);
  if (fromIpWho) return fromIpWho;

  const fromIpApi = await fetchFromIpApi(ip, query);
  if (fromIpApi) return fromIpApi;

  return fetchFromFreeIpApi(ip, query);
}

async function handleLookup(
  request: Request,
  rawTarget: string | null,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  // Self lookup (no target)
  if (!rawTarget) {
    const cfResult = lookupFromCloudflareCf(request);
    if (cfResult) {
      cfResult.type = cfResult.ip.includes(':') ? 'IPv6' : 'IPv4';
      cfResult.isSelf = true;
      return jsonResponse(cfResult, 200, 'no-store');
    }
    const clientIp =
      request.headers.get('cf-connecting-ip') ??
      request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ??
      '';
    const lookupIp = isLocalOrPrivateIp(clientIp) ? '' : clientIp;
    const result = await lookupIpUpstream(lookupIp, lookupIp, env);
    if (!result) {
      return jsonResponse({ error: 'Unable to determine your IP location right now.' }, 502);
    }
    result.type = result.ip.includes(':') ? 'IPv6' : 'IPv4';
    result.isSelf = true;
    return jsonResponse(result, 200, 'no-store');
  }

  const target = sanitizeTarget(rawTarget);
  if (!target) {
    return jsonResponse({ error: 'Invalid IP address or domain name.', query: rawTarget }, 400);
  }

  const isIp = isIpAddress(target);
  const isDomain = !isIp && DOMAIN_REGEX.test(target);
  if (!isIp && !isDomain) {
    return jsonResponse(
      { error: `"${target}" is not a valid IPv4, IPv6, or domain name.`, query: target },
      400,
    );
  }

  if (isIp && isLocalOrPrivateIp(target)) {
    return jsonResponse(
      { error: `"${target}" is a private or reserved IP address and cannot be geolocated.`, query: target },
      400,
    );
  }

  // Edge cache for explicit lookups
  const cacheUrl = new URL(request.url);
  cacheUrl.pathname = `/__cache/lookup/${encodeURIComponent(target.toLowerCase())}`;
  cacheUrl.search = '';
  const cacheKey = new Request(cacheUrl.toString(), { method: 'GET' });
  const cache = caches.default;
  const cached = await cache.match(cacheKey);
  if (cached) {
    return cached;
  }

  let ipToLookup = target;
  let resolvedIps: string[] | undefined;

  if (isDomain) {
    resolvedIps = await resolveDomainDoH(target);
    if (resolvedIps.length === 0) {
      return jsonResponse(
        { error: `Could not resolve DNS records for "${target}".`, query: target },
        404,
      );
    }
    ipToLookup = resolvedIps[0];
  }

  const result = await lookupIpUpstream(ipToLookup, target, env);
  if (!result) {
    return jsonResponse(
      { error: `Failed to look up geolocation for "${target}".`, query: target },
      502,
    );
  }

  if (resolvedIps && resolvedIps.length > 0) {
    result.resolvedIps = resolvedIps;
  }
  result.type = result.ip.includes(':') ? 'IPv6' : 'IPv4';
  result.isSelf = false;

  const response = jsonResponse(result, 200, 'public, max-age=3600, s-maxage=21600');
  ctx.waitUntil(cache.put(cacheKey, response.clone()));
  return response;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const pathname = url.pathname;

    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'access-control-allow-origin': '*',
          'access-control-allow-methods': 'GET, OPTIONS',
          'access-control-allow-headers': 'content-type',
        },
      });
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return jsonResponse({ error: 'Method not allowed' }, 405);
    }

    // Explicit API routes: /api/lookup, /api/lookup/:target, /api/:target
    if (pathname === '/api' || pathname === '/api/' || pathname === '/api/lookup' || pathname === '/api/lookup/') {
      const q = url.searchParams.get('q') || url.searchParams.get('ip');
      return handleLookup(request, q, env, ctx);
    }

    if (pathname.startsWith('/api/lookup/')) {
      const target = pathname.slice('/api/lookup/'.length);
      return handleLookup(request, target || null, env, ctx);
    }

    if (pathname.startsWith('/api/')) {
      const target = pathname.slice('/api/'.length);
      return handleLookup(request, target || null, env, ctx);
    }

    // Root path: return JSON for CLI clients (curl, httpie, etc.), SPA HTML with inlined cf bootstrap for browsers
    if (pathname === '/' || pathname === '') {
      if (prefersJson(request)) {
        const q = url.searchParams.get('q');
        return handleLookup(request, q, env, ctx);
      }

      // Omit conditional headers (If-None-Match / If-Modified-Since) so ASSETS never returns 304 for personalized HTML
      const htmlRes = await env.ASSETS.fetch(new Request(new URL('/', request.url)));
      const cfBootstrap = !url.searchParams.get('q') ? lookupFromCloudflareCf(request) : null;
      const contentType = htmlRes.headers.get('content-type') ?? '';
      if (!cfBootstrap || !contentType.includes('text/html')) {
        return htmlRes;
      }

      const safeJson = JSON.stringify(cfBootstrap).replace(/</g, '\\u003c');
      const headers = new Headers(htmlRes.headers);
      headers.delete('etag');
      headers.delete('last-modified');
      headers.set('cache-control', 'no-store, no-cache, must-revalidate, max-age=0');
      headers.set('pragma', 'no-cache');
      headers.set('expires', '0');

      return new HTMLRewriter()
        .on('head', {
          element(el) {
            el.prepend(`<script>window.__INITIAL_LOOKUP__=${safeJson};</script>`, {
              html: true,
            });
          },
        })
        .transform(new Response(htmlRes.body, { status: htmlRes.status, headers }));
    }

    // Dynamic path like /8.8.8.8 or /github.com
    const slug = pathname.slice(1);
    if (prefersJson(request)) {
      return handleLookup(request, slug, env, ctx);
    }

    // Serve SPA root HTML for browser navigations so client-side routing picks up /:target
    return env.ASSETS.fetch(new Request(new URL('/', request.url), request));
  },
} satisfies ExportedHandler<Env>;
