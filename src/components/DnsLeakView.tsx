import {
  AlertTriangle,
  ArrowLeftRight,
  CheckCircle2,
  Loader2,
  RefreshCw,
  Server,
  ShieldAlert,
  ShieldCheck,
  Wifi,
} from 'lucide-react';
import type { DnsLeakReport, DualStackIps } from '../lib/diagnostics';
import { sameIp } from '../lib/lookup';
import {
  countriesMatch,
  resolveDualStackDisplay,
  type SelfIpInfo,
} from '../lib/networkPolicy';

export interface DnsDiagnosticsProps {
  dualStack: DualStackIps | null;
  dualStackLoading: boolean;
  selfIp?: SelfIpInfo | null;
  report: DnsLeakReport | null;
  testing: boolean;
  error: string | null;
  activeIp?: string;
  exitCountry?: string | null;
  onRunTest: () => void;
  onSelectIp: (ip: string) => void;
}

interface DnsLeakViewProps extends DnsDiagnosticsProps {
  embedded?: boolean;
  mobileExpanded?: boolean;
}

export function DnsLeakView({
  dualStack,
  dualStackLoading,
  selfIp,
  report,
  testing,
  error,
  activeIp,
  exitCountry,
  onRunTest,
  onSelectIp,
  embedded = false,
  mobileExpanded = false,
}: DnsLeakViewProps) {
  const uniqueCountries = report
    ? [
        ...new Set(
          report.resolvers
            .map((r) => r.country)
            .filter((c): c is string => Boolean(c)),
        ),
      ]
    : [];

  const countryMismatch = Boolean(
    report &&
      exitCountry &&
      report.resolvers.some((r) => r.country && !countriesMatch(r.country, exitCountry)),
  );
  const multiCountry = uniqueCountries.length > 1;
  const hasEcsLeak = Boolean(report?.ednsSubnet);
  const hasWarning = hasEcsLeak || countryMismatch || multiCountry;
  const isPartial = Boolean(report && (testing || report.partial));

  const display = resolveDualStackDisplay(selfIp, dualStack);
  const isIpv4Active = sameIp(activeIp, display.ipv4);
  const isIpv6Active = sameIp(activeIp, display.ipv6);
  const alternateEntries = [
    display.alternateIpv4 ? { label: 'Alternate / split-tunnel IPv4', ip: display.alternateIpv4 } : null,
    display.alternateIpv6 ? { label: 'Alternate / split-tunnel IPv6', ip: display.alternateIpv6 } : null,
  ].filter((item): item is { label: string; ip: string } => item !== null);

  const content = (
    <>
      {/* Dual-stack IPv4 / IPv6 full-box clickable cards */}
      <div className="rounded-xl bg-slate-900/[0.03] p-2.5 md:p-3 dark:bg-white/[0.04]">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wider text-slate-500 dark:text-slate-400">
            <Wifi className="h-3.5 w-3.5 text-sky-500 dark:text-sky-400" />
            Your IPv4 &amp; IPv6
          </div>
          {dualStackLoading ? (
            <Loader2 className="h-3 w-3 animate-spin text-slate-400" />
          ) : null}
        </div>

        <div className="mt-2 grid grid-cols-2 gap-1.5">
          <button
            type="button"
            disabled={!display.ipv4}
            onClick={() => {
              if (display.ipv4) onSelectIp(display.ipv4);
            }}
            title={display.ipv4 ? `Look up ${display.ipv4}` : undefined}
            className={`w-full rounded-lg px-2.5 py-2 text-left transition ${
              display.ipv4
                ? isIpv4Active
                  ? 'cursor-pointer bg-accent text-white shadow-xs'
                  : 'cursor-pointer bg-white/85 text-slate-800 hover:bg-sky-50 hover:ring-1 hover:ring-sky-300/80 dark:bg-slate-800/75 dark:text-slate-100 dark:hover:bg-slate-700/80 dark:hover:ring-sky-500/40'
                : 'cursor-default bg-white/50 text-slate-400 dark:bg-slate-800/40 dark:text-slate-500'
            }`}
          >
            <div
              className={`text-[10px] font-medium uppercase tracking-wider ${
                isIpv4Active ? 'text-sky-100' : 'text-slate-400'
              }`}
            >
              IPv4
            </div>
            <div className="mt-0.5 [overflow-wrap:anywhere] font-mono text-xs font-medium">
              {display.ipv4 ?? (dualStackLoading ? 'Checking...' : 'Not detected')}
            </div>
          </button>

          <button
            type="button"
            disabled={!display.ipv6}
            onClick={() => {
              if (display.ipv6) onSelectIp(display.ipv6);
            }}
            title={display.ipv6 ? `Look up ${display.ipv6}` : undefined}
            className={`w-full rounded-lg px-2.5 py-2 text-left transition ${
              display.ipv6
                ? isIpv6Active
                  ? 'cursor-pointer bg-accent text-white shadow-xs'
                  : 'cursor-pointer bg-white/85 text-slate-800 hover:bg-sky-50 hover:ring-1 hover:ring-sky-300/80 dark:bg-slate-800/75 dark:text-slate-100 dark:hover:bg-slate-700/80 dark:hover:ring-sky-500/40'
                : 'cursor-default bg-white/50 text-slate-400 dark:bg-slate-800/40 dark:text-slate-500'
            }`}
          >
            <div
              className={`text-[10px] font-medium uppercase tracking-wider ${
                isIpv6Active ? 'text-sky-100' : 'text-slate-400'
              }`}
            >
              IPv6
            </div>
            <div className="mt-0.5 [overflow-wrap:anywhere] font-mono text-xs font-medium">
              {display.ipv6 ?? (dualStackLoading ? 'Checking...' : 'Not detected')}
            </div>
          </button>
        </div>

        {/* Multi-IP proxy / split-tunnel egress row (only shown when dual-stack probe exits on a different IP) */}
        {alternateEntries.length > 0 ? (
          <div className="mt-1.5 space-y-1.5">
            {alternateEntries.map((alt) => {
              const isAltActive = sameIp(activeIp, alt.ip);
              return (
                <button
                  key={alt.ip}
                  type="button"
                  onClick={() => onSelectIp(alt.ip)}
                  title={`Detected via secondary IP probe (split-tunnel or multi-IP proxy). Click to look up ${alt.ip}`}
                  className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left transition ${
                    isAltActive
                      ? 'bg-accent text-white shadow-xs'
                      : 'bg-white/75 text-slate-700 hover:bg-sky-50 hover:ring-1 hover:ring-sky-300/80 dark:bg-slate-800/60 dark:text-slate-200 dark:hover:bg-slate-700/80 dark:hover:ring-sky-500/40'
                  }`}
                >
                  <span
                    className={`inline-flex items-center gap-1.5 text-[10px] font-medium uppercase tracking-wider ${
                      isAltActive ? 'text-sky-100' : 'text-slate-400'
                    }`}
                  >
                    <ArrowLeftRight className="h-3 w-3 shrink-0" />
                    {alt.label}
                  </span>
                  <span className="min-w-0 [overflow-wrap:anywhere] font-mono text-xs font-medium">
                    {alt.ip}
                  </span>
                </button>
              );
            })}
          </div>
        ) : null}
      </div>

      {/* DNS Leak Test */}
      <div className="rounded-xl bg-slate-900/[0.03] p-3 dark:bg-white/[0.04]">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wider text-slate-500 dark:text-slate-400">
            {hasWarning ? (
              <ShieldAlert className="h-3.5 w-3.5 text-amber-500" />
            ) : (
              <ShieldCheck className="h-3.5 w-3.5 text-sky-500 dark:text-sky-400" />
            )}
            DNS Resolvers
          </div>

          <button
            type="button"
            onClick={onRunTest}
            disabled={testing}
            className="inline-flex cursor-pointer items-center gap-1 rounded-lg bg-white/85 px-2 py-1 text-[11px] font-medium text-slate-600 shadow-2xs transition hover:text-sky-600 disabled:cursor-wait disabled:opacity-60 dark:bg-slate-800/90 dark:text-slate-300 dark:hover:text-sky-400"
          >
            <RefreshCw className={`h-3 w-3 ${testing ? 'animate-spin' : ''}`} />
            {testing ? 'Testing...' : 'Re-test'}
          </button>
        </div>

        {error ? (
          <div className="mt-2.5 rounded-lg border border-amber-200 bg-amber-50/90 px-3 py-2 text-xs text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-300">
            {error}
          </div>
        ) : testing && !report ? (
          <div className="flex items-center justify-center gap-2 py-5 text-xs text-slate-500 dark:text-slate-400">
            <Loader2 className="h-4 w-4 animate-spin text-sky-500" />
            Probing DNS resolvers...
          </div>
        ) : report ? (
          <div className="mt-2.5 space-y-2">
            {/* Status summary */}
            <div
              className={`flex items-start gap-2 rounded-lg px-2.5 py-2 text-xs ${
                hasWarning
                  ? 'bg-amber-500/10 text-amber-800 dark:text-amber-300'
                  : isPartial
                    ? 'bg-slate-500/10 text-slate-700 dark:text-slate-300'
                    : 'bg-emerald-500/10 text-emerald-800 dark:text-emerald-300'
              }`}
            >
              {hasWarning ? (
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              ) : testing ? (
                <Loader2 className="mt-0.5 h-3.5 w-3.5 shrink-0 animate-spin text-sky-500" />
              ) : report.partial ? (
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-500" />
              ) : (
                <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              )}
              <div>
                <div className="font-medium">
                  {report.resolvers.length}{' '}
                  {report.resolvers.length === 1 ? 'DNS server' : 'DNS servers'} detected
                </div>
                <div className="mt-0.5 opacity-85">
                  {hasEcsLeak
                    ? 'EDNS Client Subnet is exposed by your resolver.'
                    : countryMismatch
                      ? 'Resolver country differs from your current IP location.'
                      : multiCountry
                        ? 'Resolvers span multiple countries.'
                        : testing
                          ? `Partial results (${report.probesSucceeded}/${report.probesSent} probes responded)...`
                          : report.partial
                            ? `Partial check (${report.probesSucceeded}/${report.probesSent} probes responded) — some probes timed out.`
                            : 'Resolvers are consistent with no EDNS subnet leak.'}
                </div>
              </div>
            </div>

            {/* EDNS Client Subnet warning if exposed */}
            {report.ednsSubnet ? (
              <button
                type="button"
                onClick={() => onSelectIp(report.ednsSubnet!.ip)}
                className="w-full cursor-pointer rounded-lg border border-amber-200/80 bg-white/80 px-2.5 py-2 text-left text-xs transition hover:bg-amber-50/80 dark:border-amber-900/50 dark:bg-slate-800/70 dark:hover:bg-slate-700/70"
              >
                <div className="text-[10px] font-medium uppercase tracking-wider text-amber-600 dark:text-amber-400">
                  EDNS Client Subnet (ECS)
                </div>
                <div className="mt-0.5 flex items-center justify-between gap-2">
                  <span className="font-mono font-medium text-sky-600 dark:text-sky-400">
                    {report.ednsSubnet.ip}
                  </span>
                  <span className="truncate text-[11px] text-slate-500 dark:text-slate-400">
                    {report.ednsSubnet.geo}
                  </span>
                </div>
              </button>
            ) : null}

            {/* Resolver rows */}
            <div className="space-y-1.5">
              {report.resolvers.map((resolver) => {
                const isSelected = sameIp(activeIp, resolver.ip);
                return (
                  <button
                    key={resolver.ip}
                    type="button"
                    onClick={() => onSelectIp(resolver.ip)}
                    className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left transition ${
                      isSelected
                        ? 'bg-accent text-white shadow-xs'
                        : 'bg-white/85 text-slate-800 hover:bg-sky-50 dark:bg-slate-800/80 dark:text-slate-100 dark:hover:bg-slate-700/80'
                    }`}
                    title={`Locate ${resolver.ip} on map`}
                  >
                    <div className="min-w-0">
                      <div className="min-w-0 [overflow-wrap:anywhere] font-mono text-xs font-medium">
                        {resolver.ip}
                      </div>
                      <div
                        className={`truncate text-[11px] ${
                          isSelected
                            ? 'text-sky-100'
                            : 'text-slate-500 dark:text-slate-400'
                        }`}
                      >
                        {resolver.provider || resolver.geo || 'Unknown provider'}
                        {resolver.provider && resolver.country ? ` · ${resolver.country}` : ''}
                      </div>
                    </div>
                    <span
                      className={`shrink-0 rounded-md px-1.5 py-0.5 font-mono text-[10px] ${
                        isSelected
                          ? 'bg-white/20 text-white'
                          : 'bg-slate-900/[0.05] text-slate-500 dark:bg-white/[0.07] dark:text-slate-400'
                      }`}
                    >
                      {resolver.hits}/{report.probesSent}
                    </span>
                  </button>
                );
              })}
            </div>

            <div className="flex items-center justify-between px-0.5 pt-0.5 text-[11px] text-slate-400 dark:text-slate-500">
              <span className="inline-flex items-center gap-1">
                <Server className="h-3 w-3" />
                via {report.source}
              </span>
              <span>Click any IP to plot on map</span>
            </div>
          </div>
        ) : null}
      </div>
    </>
  );

  if (embedded) {
    return <div className="space-y-2 md:space-y-2.5">{content}</div>;
  }

  return (
    <div
      className={`thin-scrollbar space-y-2 overflow-auto pr-0.5 text-sm md:max-h-[52vh] md:space-y-2.5 ${
        mobileExpanded ? 'max-h-[62dvh]' : 'max-h-[33dvh]'
      }`}
    >
      {content}
    </div>
  );
}
