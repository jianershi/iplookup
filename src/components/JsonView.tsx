import type { IpLookupResult } from '../lib/types';

interface JsonViewProps {
  data: IpLookupResult;
  onSelectIp: (ip: string) => void;
  mobileExpanded?: boolean;
}

/**
 * Renders formatted JSON with syntax coloring anchored by Nippon Colors Kurenai (#CB1B45).
 * Resolved IP entries remain clickable so users can jump between A/AAAA records.
 */
export function JsonView({
  data,
  onSelectIp,
  mobileExpanded = false,
}: JsonViewProps) {
  const entries = Object.entries(data).filter(([, value]) => value !== undefined);

  return (
    <pre
      className={`thin-scrollbar overflow-auto rounded-xl bg-slate-900/[0.03] p-3.5 font-mono text-[12.5px] leading-relaxed dark:bg-white/[0.04] md:max-h-[46vh] ${
        mobileExpanded ? 'max-h-[56dvh]' : 'max-h-[27dvh]'
      }`}
    >
      <code>
        <span className="text-slate-400 dark:text-slate-500">{'{\n'}</span>
        {entries.map(([key, value], index) => {
          const isLast = index === entries.length - 1;
          const comma = isLast ? '' : ',';

          return (
            <div key={key} className="whitespace-pre-wrap break-all">
              {'  '}
              <span className="font-medium text-kurenai dark:text-rose-400">
                "{key}"
              </span>
              <span className="text-slate-400 dark:text-slate-500">: </span>
              {Array.isArray(value) ? (
                <span>
                  <span className="text-slate-400 dark:text-slate-500">[</span>
                  {value.map((item, idx) => (
                    <span key={String(item)}>
                      <button
                        type="button"
                        onClick={() => onSelectIp(String(item))}
                        className="cursor-pointer rounded px-0.5 text-sky-700 underline decoration-sky-400/50 underline-offset-2 transition hover:bg-sky-100 hover:text-sky-900 dark:text-sky-300 dark:hover:bg-sky-900/40"
                        title={`Look up ${String(item)}`}
                      >
                        "{String(item)}"
                      </button>
                      {idx < value.length - 1 ? (
                        <span className="text-slate-400 dark:text-slate-500">, </span>
                      ) : null}
                    </span>
                  ))}
                  <span className="text-slate-400 dark:text-slate-500">]</span>
                </span>
              ) : typeof value === 'string' ? (
                <span className="text-slate-800 dark:text-slate-200">
                  "{value}"
                </span>
              ) : typeof value === 'number' ? (
                <span className="text-sky-700 dark:text-sky-300">{value}</span>
              ) : value === null ? (
                <span className="italic text-slate-400 dark:text-slate-500">
                  null
                </span>
              ) : (
                <span className="text-emerald-700 dark:text-emerald-400">
                  {String(value)}
                </span>
              )}
              <span className="text-slate-400 dark:text-slate-500">{comma}</span>
            </div>
          );
        })}
        <span className="text-slate-400 dark:text-slate-500">{'}'}</span>
      </code>
    </pre>
  );
}
