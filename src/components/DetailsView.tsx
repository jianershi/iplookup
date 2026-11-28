import { useMemo } from 'react';
import { Clock, Globe2, MapPin, Network, Server } from 'lucide-react';
import { countryCodeToFlag, sameIp } from '../lib/lookup';
import type { IpLookupResult } from '../lib/types';
import { DnsLeakView, type DnsDiagnosticsProps } from './DnsLeakView';

interface DetailsViewProps {
  data: IpLookupResult;
  onSelectIp: (ip: string) => void;
  ownIpDiagnostics?: DnsDiagnosticsProps | null;
  mobileExpanded?: boolean;
}

function formatLocalTime(timezone: string | null): string | null {
  if (!timezone) return null;
  try {
    return new Intl.DateTimeFormat(undefined, {
      timeZone: timezone,
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
    }).format(new Date());
  } catch {
    return null;
  }
}

export function DetailsView({
  data,
  onSelectIp,
  ownIpDiagnostics,
  mobileExpanded = false,
}: DetailsViewProps) {
  const flag = countryCodeToFlag(data.countryCode);
  const localTime = useMemo(() => formatLocalTime(data.timezone), [data.timezone]);

  const locationLine = [data.city, data.region, data.country]
    .filter((part): part is string => Boolean(part))
    .filter((part, idx, arr) => idx === 0 || part.toLowerCase() !== arr[idx - 1].toLowerCase())
    .join(', ');

  return (
    <div
      className={`thin-scrollbar space-y-2 overflow-auto pr-0.5 text-sm md:max-h-[54vh] md:space-y-2.5 ${
        mobileExpanded ? 'max-h-[62dvh]' : 'max-h-[33dvh]'
      }`}
    >
      <div className="rounded-xl bg-slate-900/[0.03] p-2.5 md:p-3 dark:bg-white/[0.04]">
        <div className="flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wider text-slate-500 dark:text-slate-400">
          <MapPin className="h-3.5 w-3.5 text-sky-500 dark:text-sky-400" />
          Location
        </div>
        <div className="mt-1 font-medium text-slate-900 dark:text-slate-100">
          {flag ? <span className="mr-1.5">{flag}</span> : null}
          {locationLine || 'Unknown location'}
        </div>
        {data.postal || data.continent ? (
          <div className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
            {[data.postal ? `Postal ${data.postal}` : null, data.continent]
              .filter(Boolean)
              .join(' · ')}
          </div>
        ) : null}
      </div>

      <div className="grid grid-cols-2 gap-2 md:gap-2.5">
        <div className="rounded-xl bg-slate-900/[0.03] p-2.5 md:p-3 dark:bg-white/[0.04]">
          <div className="flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wider text-slate-500 dark:text-slate-400">
            <Network className="h-3.5 w-3.5 text-sky-500 dark:text-sky-400" />
            Network
          </div>
          <div
            className="mt-1 truncate text-xs font-medium text-slate-900 dark:text-slate-100"
            title={data.org || data.isp || undefined}
          >
            {data.org || data.isp || 'Unknown'}
          </div>
          {data.asn != null ? (
            <div className="mt-0.5 font-mono text-[11px] text-slate-500 dark:text-slate-400">
              AS{data.asn}
            </div>
          ) : null}
        </div>

        <div className="rounded-xl bg-slate-900/[0.03] p-2.5 md:p-3 dark:bg-white/[0.04]">
          <div className="flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wider text-slate-500 dark:text-slate-400">
            <Clock className="h-3.5 w-3.5 text-sky-500 dark:text-sky-400" />
            Timezone
          </div>
          <div className="mt-1 truncate text-xs font-medium text-slate-800 dark:text-slate-200">
            {data.timezone || 'Unknown'}
          </div>
          {localTime ? (
            <div className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
              {localTime}
            </div>
          ) : null}
        </div>
      </div>

      {data.resolvedIps && data.resolvedIps.length > 0 ? (
        <div className="rounded-xl bg-slate-900/[0.03] p-3 dark:bg-white/[0.04]">
          <div className="flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wider text-slate-500 dark:text-slate-400">
            <Globe2 className="h-3.5 w-3.5 text-sky-500 dark:text-sky-400" />
            DNS Records ({data.resolvedIps.length})
          </div>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {data.resolvedIps.map((ip) => {
              const isSelectedMulti =
                data.resolvedIps!.length > 1 && sameIp(ip, data.ip);
              return (
                <button
                  key={ip}
                  type="button"
                  onClick={() => onSelectIp(ip)}
                  className={`cursor-pointer rounded-lg px-2.5 py-1 font-mono text-xs transition ${
                    isSelectedMulti
                      ? 'bg-white text-sky-700 ring-1 ring-sky-400/70 dark:bg-slate-800 dark:text-sky-300 dark:ring-sky-500/60'
                      : 'bg-white/85 text-slate-700 ring-1 ring-slate-200/80 hover:text-sky-600 hover:ring-sky-300 dark:bg-slate-800/80 dark:text-slate-200 dark:ring-slate-700/80 dark:hover:text-sky-400'
                  }`}
                >
                  {ip}
                </button>
              );
            })}
          </div>
        </div>
      ) : null}

      {/* Include local IPv4/IPv6 & DNS leak diagnostics directly in Details when viewing My IP */}
      {ownIpDiagnostics ? <DnsLeakView {...ownIpDiagnostics} embedded /> : null}

      <div className="flex items-center justify-between px-1 text-[11px] text-slate-400 dark:text-slate-500">
        <span className="inline-flex items-center gap-1">
          <Server className="h-3 w-3" />
          Source: {data.source}
        </span>
        {data.query !== data.ip ? (
          <span className="font-mono">Resolved from {data.query}</span>
        ) : null}
      </div>
    </div>
  );
}
