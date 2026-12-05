import type { IpLookupResult, LookupErrorResponse } from '../src/lib/types';
import { DEFAULT_ZOOM, latLonToTile } from '../src/lib/tiles';

export interface Env {
  ASSETS: Fetcher;
  IPINFO_TOKEN?: string;
}

// Sub-millisecond L1 in-isolate cache for customized OpenFreeMap vector styles + resolved TileJSON
const MAP_STYLE_TTL_MS = 60 * 60 * 1000;
const l1MapStyleCache = new Map<string, { body: string; expiresAt: number }>();
let latestPlanetTileTemplate: string | null = null;

export function applyCustomPalette(style: Record<string, unknown>, theme: 'light' | 'dark'): void {
  const layers = style.layers;
  if (!Array.isArray(layers)) return;
  for (const rawLayer of layers) {
    const layer = rawLayer as { id?: string; type?: string; paint?: Record<string, unknown> };
    if (!layer?.paint || typeof layer.id !== 'string') continue;
    const id = layer.id.toLowerCase();
    const paint = layer.paint;

    if (theme === 'light') {
      if (layer.type === 'background') {
        paint['background-color'] = '#f4f5f4';
      } else if (layer.type === 'fill' && id.includes('water')) {
        paint['fill-color'] = '#5ea9e6';
      } else if (layer.type === 'line' && id.includes('waterway')) {
        paint['line-color'] = '#4e9cdb';
      } else if (
        layer.type === 'fill' &&
        (id.includes('park') ||
          id.includes('landcover') ||
          id.includes('wood') ||
          id.includes('grass'))
      ) {
        paint['fill-color'] = '#e9ecea';
      }
    } else {
      if (layer.type === 'background') {
        paint['background-color'] = '#0f141c';
      } else if (layer.type === 'fill' && id.includes('water')) {
        paint['fill-color'] = '#16273c';
      } else if (layer.type === 'line' && id.includes('waterway')) {
        paint['line-color'] = '#1b314a';
      }
    }
  }
}

async function handleMapStyle(
  request: Request,
  theme: 'light' | 'dark',
  ctx: ExecutionContext,
): Promise<Response> {
  const t0 = Date.now();
  const mem = l1MapStyleCache.get(theme);
  if (mem && Date.now() < mem.expiresAt) {
    return new Response(mem.body, {
      status: 200,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'public, max-age=3600, s-maxage=3600',
        'x-cache': 'HIT-MEM',
        'server-timing': `edge;dur=${Date.now() - t0}`,
      },
    });
  }

  const cacheUrl = new URL(request.url);
  cacheUrl.pathname = `/__cache/map-style/v1/${theme}`;
  cacheUrl.search = '';
  const cacheKey = new Request(cacheUrl.toString(), { method: 'GET' });
  const cache = caches.default;
  const edgeHit = await cache.match(cacheKey);
  if (edgeHit) {
    const hitHeaders = new Headers(edgeHit.headers);
    hitHeaders.set('x-cache', 'HIT-EDGE');
    hitHeaders.set('server-timing', `edge;dur=${Date.now() - t0}`);
    ctx.waitUntil(
      edgeHit
        .clone()
        .text()
        .then((body) => {
          l1MapStyleCache.set(theme, { body, expiresAt: Date.now() + MAP_STYLE_TTL_MS });
          const match = body.match(/https:\/\/tiles\.openfreemap\.org\/planet\/[^"]+\/\{z\}\/\{x\}\/\{y\}\.pbf/);
          if (match) latestPlanetTileTemplate = match[0];
        })
        .catch(() => {}),
    );
    return new Response(edgeHit.body, { status: edgeHit.status, headers: hitHeaders });
  }

  const styleUrl =
    theme === 'dark'
      ? 'https://tiles.openfreemap.org/styles/dark'
      : 'https://tiles.openfreemap.org/styles/positron';

  const [styleRes, planetRes] = await Promise.all([
    fetch(styleUrl),
    fetch('https://tiles.openfreemap.org/planet').catch(() => null),
  ]);

  if (!styleRes.ok) {
    return jsonResponse({ error: 'Unable to load upstream map style.' }, 502);
  }

  const style = (await styleRes.json()) as Record<string, unknown>;
  applyCustomPalette(style, theme);

  // Inline live TileJSON tiles[] directly into the style so MapLibre skips the serial /planet hop
  if (planetRes?.ok) {
    try {
      const tileJson = (await planetRes.json()) as {
        tiles?: string[];
        minzoom?: number;
        maxzoom?: number;
        bounds?: number[];
        attribution?: string;
      };
      const sources = style.sources as Record<string, Record<string, unknown>> | undefined;
      if (sources?.openmaptiles && Array.isArray(tileJson.tiles) && tileJson.tiles.length > 0) {
        delete sources.openmaptiles.url;
        sources.openmaptiles.tiles = tileJson.tiles;
        if (typeof tileJson.minzoom === 'number') sources.openmaptiles.minzoom = tileJson.minzoom;
        if (typeof tileJson.maxzoom === 'number') sources.openmaptiles.maxzoom = tileJson.maxzoom;
        if (Array.isArray(tileJson.bounds)) sources.openmaptiles.bounds = tileJson.bounds;
        if (typeof tileJson.attribution === 'string') {
          sources.openmaptiles.attribution = tileJson.attribution;
        }
        latestPlanetTileTemplate = tileJson.tiles[0];
      }
    } catch {
      // Keep original source.url if TileJSON parsing fails
    }
  }

  const body = JSON.stringify(style);
  l1MapStyleCache.set(theme, { body, expiresAt: Date.now() + MAP_STYLE_TTL_MS });

  const response = new Response(body, {
    status: 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'public, max-age=3600, s-maxage=3600',
      'x-cache': 'MISS',
      'server-timing': `edge;dur=${Date.now() - t0}`,
    },
  });
  ctx.waitUntil(cache.put(cacheKey, response.clone()));
  return response;
}

// Sub-millisecond L1 in-isolate LRU cache for hot external IP/domain lookups
const L1_CACHE_MAX = 512;
const L1_CACHE_TTL_MS = 60 * 60 * 1000;
const l1LookupCache = new Map<string, { result: IpLookupResult; expiresAt: number }>();

function getFromL1(key: string): IpLookupResult | null {
  const entry = l1LookupCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    l1LookupCache.delete(key);
    return null;
  }
  // Refresh LRU order
  l1LookupCache.delete(key);
  l1LookupCache.set(key, entry);
  return entry.result;
}

function setInL1(key: string, result: IpLookupResult): void {
  if (l1LookupCache.size >= L1_CACHE_MAX) {
    const oldest = l1LookupCache.keys().next().value;
    if (oldest !== undefined) l1LookupCache.delete(oldest);
  }
  l1LookupCache.set(key, { result, expiresAt: Date.now() + L1_CACHE_TTL_MS });
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function renderSsrShell(data: IpLookupResult): string {
  const locationParts = [data.city, data.region, data.country].filter(Boolean);
  const locationLine = locationParts.length > 0 ? locationParts.join(', ') : 'Unknown location';
  const ispText = data.isp || data.org || '—';
  const asnText = data.asn ? `AS${data.asn}` : '—';
  const coordsText =
    data.latitude != null && data.longitude != null
      ? `${data.latitude.toFixed(4)}, ${data.longitude.toFixed(4)}`
      : '—';
  const tzText = data.timezone || '—';

  return `
    <div class="relative h-dvh w-screen overflow-hidden select-none bg-[#f4f5f4] dark:bg-[#0f141c]">
      <header class="pointer-events-none fixed inset-x-0 top-0 z-20 flex items-center justify-between gap-2 px-3 pb-2 pt-[max(0.75rem,env(safe-area-inset-top))] sm:p-4">
        <div class="pointer-events-auto">
          <div class="inline-flex h-9 items-center gap-1.5 rounded-full border border-slate-200/80 bg-white/85 px-3.5 text-xs font-medium text-slate-700 shadow-lg shadow-slate-900/5 ring-1 ring-inset ring-white/60 backdrop-blur-md dark:border-slate-800/80 dark:bg-slate-900/85 dark:text-slate-200 dark:ring-white/10">
            <span class="h-2.5 w-2.5 rounded-full bg-sky-500"></span>
            <span>My IP</span>
          </div>
        </div>
      </header>
      <aside class="pointer-events-auto fixed z-20 flex flex-col overflow-hidden bottom-0 inset-x-0 max-h-[82dvh] rounded-t-3xl border-t border-slate-200/85 bg-white/94 shadow-[0_-12px_36px_rgba(15,23,42,0.12)] backdrop-blur-xl dark:border-slate-800/90 dark:bg-slate-900/94 md:inset-x-auto md:bottom-4 md:right-4 md:w-[420px] md:max-w-[calc(100vw-2rem)] md:rounded-2xl md:border md:bg-white/88 md:shadow-2xl md:shadow-slate-900/12 md:ring-1 md:ring-inset md:ring-white/60 md:dark:bg-slate-900/88 md:dark:ring-white/10">
        <div class="flex w-full items-center justify-center py-2.5 md:hidden">
          <span class="h-1 w-10 rounded-full bg-slate-300/90 dark:bg-slate-600/90"></span>
        </div>
        <div class="px-4 pb-3 md:px-4 md:pt-4">
          <div class="flex items-start justify-between gap-2">
            <div class="min-w-0">
              <div class="font-mono text-lg font-semibold tracking-tight text-slate-900 sm:text-xl dark:text-white">${escapeHtml(data.ip)}</div>
              <div class="mt-0.5 truncate text-xs text-slate-500 dark:text-slate-400">${escapeHtml(locationLine)}</div>
            </div>
          </div>
        </div>
        <div class="hidden border-t border-slate-200/75 px-4 py-3 text-xs md:block dark:border-slate-800/80">
          <div class="grid grid-cols-2 gap-2">
            <div class="rounded-xl bg-slate-900/[0.03] px-3 py-2 dark:bg-white/[0.04]">
              <div class="text-[10px] font-medium uppercase tracking-wider text-slate-400">ISP / Org</div>
              <div class="mt-0.5 truncate font-medium text-slate-800 dark:text-slate-100">${escapeHtml(ispText)}</div>
            </div>
            <div class="rounded-xl bg-slate-900/[0.03] px-3 py-2 dark:bg-white/[0.04]">
              <div class="text-[10px] font-medium uppercase tracking-wider text-slate-400">ASN</div>
              <div class="mt-0.5 truncate font-mono font-medium text-slate-800 dark:text-slate-100">${escapeHtml(asnText)}</div>
            </div>
            <div class="rounded-xl bg-slate-900/[0.03] px-3 py-2 dark:bg-white/[0.04]">
              <div class="text-[10px] font-medium uppercase tracking-wider text-slate-400">Coordinates</div>
              <div class="mt-0.5 truncate font-mono font-medium text-slate-800 dark:text-slate-100">${escapeHtml(coordsText)}</div>
            </div>
            <div class="rounded-xl bg-slate-900/[0.03] px-3 py-2 dark:bg-white/[0.04]">
              <div class="text-[10px] font-medium uppercase tracking-wider text-slate-400">Timezone</div>
              <div class="mt-0.5 truncate font-medium text-slate-800 dark:text-slate-100">${escapeHtml(tzText)}</div>
            </div>
          </div>
        </div>
      </aside>
    </div>`;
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

export function isLocalOrPrivateIp(ip: string): boolean {
  if (!ip) return true;
  if (ip === '::1' || ip === '127.0.0.1' || ip === 'localhost') return true;
  if (ip.startsWith('10.') || ip.startsWith('192.168.') || ip.startsWith('127.')) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return true;
  if (ip.toLowerCase().startsWith('fc') || ip.toLowerCase().startsWith('fd') || ip.toLowerCase().startsWith('fe80:')) {
    return true;
  }
  return false;
}

export function sanitizeTarget(raw: string): string {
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

function jsonResponse(
  body: IpLookupResult | LookupErrorResponse,
  status = 200,
  cacheControl = 'no-store',
  extraHeaders?: Record<string, string>,
): Response {
  const headers: Record<string, string> = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': cacheControl,
    'access-control-allow-origin': '*',
    ...extraHeaders,
  };
  return new Response(JSON.stringify(body, null, 2) + '\n', {
    status,
    headers,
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

export function countryCodeToName(code: string | null): string | null {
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

async function fetchFromGeoJs(ip: string, query: string): Promise<IpLookupResult | null> {
  try {
    const endpoint = ip
      ? `https://get.geojs.io/v1/ip/geo/${encodeURIComponent(ip)}.json`
      : 'https://get.geojs.io/v1/ip/geo.json';
    const res = await fetch(endpoint);
    if (!res.ok) return null;
    const data = (await res.json()) as {
      ip?: string;
      city?: string;
      region?: string;
      country?: string;
      country_code?: string;
      continent_code?: string;
      latitude?: string;
      longitude?: string;
      timezone?: string;
      asn?: number;
      organization?: string;
      organization_name?: string;
    };
    if (!data.ip) return null;
    const lat = data.latitude != null ? Number(data.latitude) : null;
    const lon = data.longitude != null ? Number(data.longitude) : null;
    if (lat == null || lon == null || Number.isNaN(lat) || Number.isNaN(lon)) return null;

    return {
      ip: data.ip,
      query: query || data.ip,
      city: data.city || null,
      region: data.region || null,
      regionCode: null,
      country: data.country || null,
      countryCode: data.country_code?.toUpperCase() || null,
      continent: continentCodeToName(data.continent_code ?? null),
      postal: null,
      latitude: lat,
      longitude: lon,
      timezone: data.timezone || null,
      asn: typeof data.asn === 'number' ? data.asn : null,
      org: data.organization_name || data.organization || null,
      isp: data.organization_name || data.organization || null,
      source: 'geojs.io',
    };
  } catch {
    return null;
  }
}

function rejectNull(promise: Promise<IpLookupResult | null>): Promise<IpLookupResult> {
  return promise.then((value) => {
    if (!value) throw new Error('empty');
    return value;
  });
}

const HEDGE_DELAY_MS = 200;

export async function lookupIpUpstream(ip: string, query: string, env: Env): Promise<IpLookupResult | null> {
  if (env.IPINFO_TOKEN) {
    const r = await fetchFromIpInfo(ip, env.IPINFO_TOKEN, query);
    if (r) return r;
  }

  // Hedged request: query ipwho.is first so normal lookups use only 1 upstream API call.
  // Fire ip-api.com + geojs.io only if ipwho.is fails early or hasn't responded within HEDGE_DELAY_MS.
  const primary = fetchFromIpWhoIs(ip, query);
  const HEDGE = Symbol('hedge');
  let timer: ReturnType<typeof setTimeout> | undefined;

  const first = await Promise.race([
    primary,
    new Promise<typeof HEDGE>((resolve) => {
      timer = setTimeout(() => resolve(HEDGE), HEDGE_DELAY_MS);
    }),
  ]);
  if (timer !== undefined) clearTimeout(timer);

  if (first !== HEDGE && first !== null) {
    return first;
  }

  try {
    const contenders =
      first === HEDGE
        ? [
            rejectNull(primary),
            rejectNull(fetchFromIpApi(ip, query)),
            rejectNull(fetchFromGeoJs(ip, query)),
          ]
        : [rejectNull(fetchFromIpApi(ip, query)), rejectNull(fetchFromGeoJs(ip, query))];
    return await Promise.any(contenders);
  } catch {
    return fetchFromFreeIpApi(ip, query);
  }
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

  const t0 = Date.now();
  const normalizedTarget = target.toLowerCase();

  // L1 sub-millisecond in-isolate memory cache
  const memHit = getFromL1(normalizedTarget);
  if (memHit) {
    return jsonResponse(memHit, 200, 'public, max-age=3600, s-maxage=86400', {
      'x-cache': 'HIT-MEM',
      'server-timing': `edge;dur=${Date.now() - t0}`,
    });
  }

  // L2 Cloudflare Edge cache for explicit lookups
  const cacheUrl = new URL(request.url);
  cacheUrl.pathname = `/__cache/lookup/v2/${encodeURIComponent(normalizedTarget)}`;
  cacheUrl.search = '';
  const cacheKey = new Request(cacheUrl.toString(), { method: 'GET' });
  const cache = caches.default;
  const cached = await cache.match(cacheKey);
  if (cached) {
    const hitHeaders = new Headers(cached.headers);
    hitHeaders.set('x-cache', 'HIT-EDGE');
    hitHeaders.set('server-timing', `edge;dur=${Date.now() - t0}`);
    // Warm L1 asynchronously
    ctx.waitUntil(
      cached
        .clone()
        .json()
        .then((d) => setInL1(normalizedTarget, d as IpLookupResult))
        .catch(() => {}),
    );
    return new Response(cached.body, { status: cached.status, headers: hitHeaders });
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

  setInL1(normalizedTarget, result);
  const response = jsonResponse(result, 200, 'public, max-age=3600, s-maxage=86400', {
    'x-cache': 'MISS',
    'server-timing': `edge;dur=${Date.now() - t0}`,
  });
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

    // Edge-cached, TileJSON-inlined custom vector styles: /api/map-style/light | /api/map-style/dark
    if (pathname === '/api/map-style/light' || pathname === '/api/map-style/dark') {
      const theme = pathname.endsWith('/dark') ? 'dark' : 'light';
      return handleMapStyle(request, theme, ctx);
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

      const t0 = Date.now();
      const safeJson = JSON.stringify(cfBootstrap).replace(/</g, '\\u003c');
      const headers = new Headers(htmlRes.headers);
      headers.delete('etag');
      headers.delete('last-modified');
      headers.set('cache-control', 'no-store, no-cache, must-revalidate, max-age=0');
      headers.set('pragma', 'no-cache');
      headers.set('expires', '0');

      // Preconnect OpenFreeMap + Cloudflare icanhazip, and preload the exact center z=12 .pbf vector
      // tile whenever our L1 planet tile template is warm so tiles arrive before MapLibre finishes booting
      let tilePreloadHtml = '';
      if (cfBootstrap.latitude != null && cfBootstrap.longitude != null && latestPlanetTileTemplate) {
        const centerTile = latLonToTile(cfBootstrap.latitude, cfBootstrap.longitude, DEFAULT_ZOOM);
        const pbfUrl = latestPlanetTileTemplate
          .replace('{z}', String(DEFAULT_ZOOM))
          .replace('{x}', String(centerTile.x))
          .replace('{y}', String(centerTile.y));
        tilePreloadHtml = `<link rel="preload" as="fetch" crossorigin href="${pbfUrl}">`;
      }
      headers.append(
        'link',
        `<https://tiles.openfreemap.org>; rel=preconnect; crossorigin, <https://api4.ipify.org>; rel=preconnect; crossorigin`,
      );

      headers.set('server-timing', `edge;dur=${Date.now() - t0}`);
      const ssrShell = renderSsrShell(cfBootstrap);

      return new HTMLRewriter()
        .on('head', {
          element(el) {
            el.prepend(
              `<script>window.__INITIAL_LOOKUP__=${safeJson};</script>${tilePreloadHtml}`,
              { html: true },
            );
          },
        })
        .on('#root', {
          element(el) {
            el.setInnerContent(ssrShell, { html: true });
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
