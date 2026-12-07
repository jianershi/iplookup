import type { DualStackIps } from './diagnostics';
import { sameIp } from './lookup';
import type { IpLookupResult } from './types';

const regionNames =
  typeof Intl !== 'undefined' && typeof Intl.DisplayNames === 'function'
    ? new Intl.DisplayNames(['en'], { type: 'region' })
    : null;

/**
 * Normalizes ISO-3166 alpha-2 country codes (e.g. "JP" from Cloudflare request.cf) and common
 * aliases ("USA", "UK", "South Korea", "Hong Kong SAR China") into a canonical lowercase name.
 */
export function normalizeCountry(value: string): string {
  const trimmed = value.trim();
  if (/^[a-zA-Z]{2}$/.test(trimmed) && regionNames) {
    try {
      const expanded = regionNames.of(trimmed.toUpperCase());
      if (expanded) {
        return expanded
          .toLowerCase()
          .replace(/^hong kong sar china$/, 'hong kong')
          .trim();
      }
    } catch {
      // Fall through to string normalization
    }
  }
  return trimmed
    .toLowerCase()
    .replace(/^usa$/, 'united states')
    .replace(/^uk$/, 'united kingdom')
    .replace(/^south korea$/, 'korea')
    .replace(/^republic of korea$/, 'korea')
    .replace(/^hong kong sar china$/, 'hong kong')
    .trim();
}

export function countriesMatch(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  if (!a || !b) return true;
  const na = normalizeCountry(a);
  const nb = normalizeCountry(b);
  return na === nb || na.includes(nb) || nb.includes(na);
}

export interface SelfIpInfo {
  ip: string;
  type: 'IPv4' | 'IPv6';
}

export interface DualStackDisplay {
  ipv4: string | null;
  ipv6: string | null;
  alternateIpv4: string | null;
  alternateIpv6: string | null;
}

/**
 * Resolves the primary IPv4 / IPv6 cards and any alternate (split-tunnel / multi-IP proxy)
 * egress address detected by external dual-stack probes.
 * - Normal networks: primary card matches the probe IP and `alternateIpv4`/`alternateIpv6` are null.
 * - Multi-IP proxies (e.g. Zscaler): primary IPv4 stays consistent with the visitor's active edge IP
 *   (so it highlights cleanly), while the differing probe IP is surfaced as `alternateIpv4`.
 */
export function resolveDualStackDisplay(
  selfIp: SelfIpInfo | null | undefined,
  dualStack: DualStackIps | null,
): DualStackDisplay {
  let ipv4 = dualStack?.ipv4 ?? null;
  let ipv6 = dualStack?.ipv6 ?? null;
  let alternateIpv4: string | null = null;
  let alternateIpv6: string | null = null;

  if (selfIp?.type === 'IPv4') {
    if (ipv4 && !sameIp(selfIp.ip, ipv4)) {
      alternateIpv4 = ipv4;
    }
    ipv4 = selfIp.ip;
  } else if (selfIp?.type === 'IPv6') {
    if (ipv6 && !sameIp(selfIp.ip, ipv6)) {
      alternateIpv6 = ipv6;
    }
    ipv6 = selfIp.ip;
  }

  return { ipv4, ipv6, alternateIpv4, alternateIpv6 };
}

/**
 * Determines whether the currently displayed lookup result belongs to the visitor's own connection.
 * Uses `result.isSelf` and `selfIp` so multi-IP corporate proxies (e.g. Zscaler) still recognize
 * My IP even when dual-stack probes exit through a different egress IP or the user toggles between them.
 */
export function isOwnIpResult(
  result: IpLookupResult | null,
  dualStack: DualStackIps | null,
  selfIp?: SelfIpInfo | null,
): boolean {
  return Boolean(
    result &&
      (result.isSelf ||
        sameIp(result.ip, selfIp?.ip) ||
        sameIp(result.ip, dualStack?.ipv4) ||
        sameIp(result.ip, dualStack?.ipv6)),
  );
}

/**
 * Returns true only when the browser explicitly reports a non-QUIC TCP protocol (`h2` or `http/1.*`).
 * Empty strings (`""`, common on iOS Safari with a Service Worker) and `h3*` return false.
 */
export function isConfirmedTcpProtocol(proto: string | undefined): boolean {
  const p = (proto ?? '').toLowerCase();
  return p === 'h2' || p.startsWith('http/1');
}

export interface StaleIpReconciliationInput {
  result: IpLookupResult | null;
  dualStack: DualStackIps | null;
  wasManualRefresh: boolean;
  navType?: string;
  navProtocol?: string;
  latestLookupProtocol?: string;
  hasLookupResourceEntry?: boolean;
}

/**
 * Decides whether a `cloudflare-edge` self-lookup likely came from a stale HTTP/3 QUIC
 * connection-migrated socket (iOS Safari Cellular <-> Wi-Fi / VPN switch) and returns the fresh
 * interface IP to reconcile to, or `null` if the current IP must be preserved (e.g. Zscaler TCP proxy).
 */
export function pickReconciledIp({
  result,
  dualStack,
  wasManualRefresh,
  navType,
  navProtocol,
  latestLookupProtocol,
  hasLookupResourceEntry,
}: StaleIpReconciliationInput): string | null {
  if (!result || !result.isSelf || !dualStack) return null;
  if (!dualStack.ipv4 && !dualStack.ipv6) return null;

  if (sameIp(result.ip, dualStack.ipv4) || sameIp(result.ip, dualStack.ipv6)) {
    return null;
  }

  // Only Cloudflare Edge responses over HTTP/3 QUIC can carry a connection-migrated stale IP.
  if (result.source !== 'cloudflare-edge') return null;

  const mayBeMigratedQuic = wasManualRefresh
    ? hasLookupResourceEntry
      ? !isConfirmedTcpProtocol(latestLookupProtocol)
      : true
    : navType === 'reload' && !isConfirmedTcpProtocol(navProtocol);

  if (!mayBeMigratedQuic) return null;

  return result.type === 'IPv6'
    ? (dualStack.ipv6 ?? dualStack.ipv4)
    : (dualStack.ipv4 ?? dualStack.ipv6);
}

export interface NetworkReturnDecision {
  shouldUpdate: boolean;
  nextIp: string | null;
}

function sameOptionalIp(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  if (!a && !b) return true;
  return sameIp(a, b);
}

/**
 * Decides what to refresh when returning to the tab (`visibilitychange`) or coming back online.
 * If we already had a dual-stack baseline and neither IPv4 nor IPv6 changed, stays completely silent
 * even behind multi-IP egress proxies like Zscaler where `currentResult.ip !== freshDual.ipv4`.
 */
export function evaluateNetworkReturn(
  currentResult: IpLookupResult | null,
  prevDual: DualStackIps | null,
  freshDual: DualStackIps,
): NetworkReturnDecision {
  if (!currentResult || (!freshDual.ipv4 && !freshDual.ipv6)) {
    return { shouldUpdate: false, nextIp: null };
  }

  const activeStillMatches =
    sameIp(currentResult.ip, freshDual.ipv4) ||
    sameIp(currentResult.ip, freshDual.ipv6);
  const dualChanged =
    !sameOptionalIp(prevDual?.ipv4, freshDual.ipv4) ||
    !sameOptionalIp(prevDual?.ipv6, freshDual.ipv6);

  if ((prevDual && !dualChanged) || (activeStillMatches && !dualChanged)) {
    return { shouldUpdate: false, nextIp: null };
  }

  const nextIp = activeStillMatches
    ? null
    : currentResult.type === 'IPv6'
      ? (freshDual.ipv6 ?? freshDual.ipv4)
      : (freshDual.ipv4 ?? freshDual.ipv6);

  return { shouldUpdate: true, nextIp };
}
