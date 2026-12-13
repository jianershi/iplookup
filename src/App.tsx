import { useErrorBoundary } from 'preact/hooks';
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import {
  Check,
  Code2,
  Copy,
  Crosshair,
  LayoutList,
  Loader2,
  Moon,
  Search,
  Share2,
  ShieldCheck,
  Sun,
  X,
} from 'lucide-react';
import { JsonView } from './components/JsonView';
import { DetailsView } from './components/DetailsView';
import { DnsLeakView } from './components/DnsLeakView';
import {
  detectDualStackIps,
  runDnsLeakTest,
  type DnsLeakReport,
  type DualStackIps,
} from './lib/diagnostics';
import { lookupIp, sameIp, sanitizeInput } from './lib/lookup';
import { getMapStyle, type MapStyle, type MapTheme } from './lib/mapStyle';
import {
  evaluateNetworkReturn,
  isOwnIpResult,
  pickReconciledIp,
  type SelfIpInfo,
} from './lib/networkPolicy';
import type { IpLookupResult } from './lib/types';

const MapCanvas = lazy(() => import('./components/MapCanvas'));

// A dropped chunk or unavailable WebGL must not take down IP diagnostics.
function MapBoundary({ children }: { children: React.ReactNode }) {
  const [error] = useErrorBoundary();
  if (error) {
    return (
      <div role="status" className="fixed inset-x-0 top-24 text-center text-sm text-slate-500 dark:text-slate-400">
        Map unavailable
      </div>
    );
  }
  return <Suspense fallback={null}>{children}</Suspense>;
}

type ViewMode = 'json' | 'details' | 'dns';
type SheetDetent = 'collapsed' | 'half' | 'expanded';

const THEME_STORAGE_KEY = 'iplookup_theme_v3';

function getInitialTheme(): MapTheme {
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === 'light' || saved === 'dark') return saved;
  } catch {
    // Ignore storage access errors
  }
  return window.matchMedia('(prefers-color-scheme: dark)').matches
    ? 'dark'
    : 'light';
}

const IS_STATIC_BUILD = typeof __STATIC_BUILD__ !== 'undefined' && __STATIC_BUILD__;

function getTargetFromLocation(): string {
  const params = new URLSearchParams(window.location.search);
  const queryParam = params.get('q');
  if (queryParam) return sanitizeInput(queryParam);

  if (IS_STATIC_BUILD) return '';

  const path = window.location.pathname.replace(/^\/+|\/+$/g, '');
  if (!path || path === 'index.html') return '';
  return sanitizeInput(path);
}

function buildTargetUrl(target: string): string {
  if (IS_STATIC_BUILD) {
    const basePath = window.location.pathname || '/';
    return target ? `${basePath}?q=${encodeURIComponent(target)}` : basePath;
  }
  return target ? `/${encodeURIComponent(target)}` : '/';
}

function consumeInitialBootstrap(): IpLookupResult | null {
  if (typeof window === 'undefined' || !window.__INITIAL_LOOKUP__) return null;
  if (getTargetFromLocation()) return null;
  const data = window.__INITIAL_LOOKUP__;
  delete window.__INITIAL_LOOKUP__;
  return data;
}

export default function App() {
  const [initialBootstrap] = useState<IpLookupResult | null>(consumeInitialBootstrap);
  const [theme, setTheme] = useState<MapTheme>(getInitialTheme);
  const [mapStyle, setMapStyle] = useState<MapStyle | null>(null);
  const [viewMode, setViewMode] = useState<ViewMode>('details');
  const [sheetDetent, setSheetDetent] = useState<SheetDetent>('half');
  const [mobileSearchOpen, setMobileSearchOpen] = useState(false);
  const [inputValue, setInputValue] = useState('');
  const [result, setResult] = useState<IpLookupResult | null>(initialBootstrap);
  const [loading, setLoading] = useState(!initialBootstrap);
  const [error, setError] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<'copy' | 'link' | null>(null);
  const [recenterSignal, setRecenterSignal] = useState(0);
  const [dragOffset, setDragOffset] = useState(0);
  const [isDraggingSheet, setIsDraggingSheet] = useState(false);
  const [sheetHeight, setSheetHeight] = useState(0);
  const [dualStack, setDualStack] = useState<DualStackIps | null>(null);
  // Only completed probes participate in network-change and QUIC reconciliation.
  const [pendingIps, setPendingIps] = useState<DualStackIps | null>({ ipv4: null, ipv6: null });
  const dualStackLoading = pendingIps !== null;
  const displayIps = pendingIps ?? dualStack;
  const [selfCountry, setSelfCountry] = useState<string | null>(
    initialBootstrap?.country ?? null,
  );
  const [selfIp, setSelfIp] = useState<SelfIpInfo | null>(() =>
    initialBootstrap?.ip
      ? {
          ip: initialBootstrap.ip,
          type: initialBootstrap.ip.includes(':') ? 'IPv6' : 'IPv4',
        }
      : null,
  );
  const [dnsReport, setDnsReport] = useState<DnsLeakReport | null>(null);
  const [dnsTesting, setDnsTesting] = useState(false);
  const [dnsError, setDnsError] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const dnsAbortRef = useRef<AbortController | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const mobileInputRef = useRef<HTMLInputElement | null>(null);
  const sheetRef = useRef<HTMLElement | null>(null);
  const dualStackRef = useRef<DualStackIps | null>(null);
  const selfIpRef = useRef<SelfIpInfo | null>(selfIp);
  const dragStateRef = useRef<{
    startY: number;
    startTime: number;
    lastDeltaY: number;
    moved: boolean;
    isGrabHandle: boolean;
  } | null>(null);
  dualStackRef.current = dualStack;
  selfIpRef.current = selfIp;

  // Fetch the selected style in parallel with the lazy MapLibre bundle.
  useEffect(() => {
    let cancelled = false;
    void getMapStyle(theme).then((style) => {
      if (!cancelled) setMapStyle(style);
    });
    return () => {
      cancelled = true;
    };
  }, [theme]);

  // Sync Tailwind dark class and persist theme choice
  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
    try {
      localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // Ignore storage errors
    }
  }, [theme]);

  const performLookup = useCallback(
    async (rawTarget: string, pushHistory: boolean) => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;

      const cleanTarget = sanitizeInput(rawTarget);
      setLoading(true);
      setError(null);

      if (pushHistory) {
        const nextUrl = buildTargetUrl(cleanTarget);
        const currentUrl = `${window.location.pathname}${window.location.search}`;
        if (currentUrl !== nextUrl) {
          window.history.pushState({ target: cleanTarget }, '', nextUrl);
        }
      }

      try {
        const data = await lookupIp(cleanTarget || undefined, controller.signal);
        if (controller.signal.aborted) return;
        setResult(data);
        if (!cleanTarget) {
          setSelfIp({ ip: data.ip, type: data.ip.includes(':') ? 'IPv6' : 'IPv4' });
          if (data.country) {
            setSelfCountry(data.country);
          }
        }
        const isSelfLookup =
          !cleanTarget ||
          sameIp(cleanTarget, selfIpRef.current?.ip) ||
          sameIp(cleanTarget, dualStackRef.current?.ipv4) ||
          sameIp(cleanTarget, dualStackRef.current?.ipv6);
        setInputValue(isSelfLookup ? '' : cleanTarget);
        setRecenterSignal((n) => n + 1);
      } catch (err) {
        if ((err as Error).name === 'AbortError') return;
        setError(err instanceof Error ? err.message : 'Lookup failed.');
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false);
        }
      }
    },
    [],
  );

  const dualStackAbortRef = useRef<AbortController | null>(null);
  const refreshDualStack = useCallback(async () => {
    dualStackAbortRef.current?.abort();
    const controller = new AbortController();
    dualStackAbortRef.current = controller;
    setPendingIps({ ipv4: null, ipv6: null });
    try {
      const ips = await detectDualStackIps(controller.signal, setPendingIps);
      if (!controller.signal.aborted) setDualStack(ips);
    } finally {
      if (!controller.signal.aborted) setPendingIps(null);
    }
  }, []);

  useEffect(() => {
    void refreshDualStack();
    return () => dualStackAbortRef.current?.abort();
  }, [refreshDualStack]);

  const triggerDnsLeakTest = useCallback(async () => {
    dnsAbortRef.current?.abort();
    const controller = new AbortController();
    dnsAbortRef.current = controller;

    setDnsTesting(true);
    setDnsError(null);

    try {
      const report = await runDnsLeakTest(controller.signal, (partial) => {
        if (!controller.signal.aborted) {
          setDnsReport(partial);
        }
      });
      if (!controller.signal.aborted) {
        setDnsReport(report);
      }
    } catch (err) {
      if ((err as Error).name === 'AbortError') return;
      setDnsError(err instanceof Error ? err.message : 'DNS leak test failed.');
    } finally {
      if (!controller.signal.aborted) {
        setDnsTesting(false);
      }
    }
  }, []);

  const isOwnIp = isOwnIpResult(result, dualStack, selfIp);

  // Reconcile stale Cloudflare HTTP/3 QUIC connection-migrated IPs after Cellular <-> Wi-Fi handoff:
  // Only run when Cloudflare Edge may have served the lookup over HTTP/3 (QUIC) on a reload or manual
  // My IP refresh. Corporate multi-IP egress proxies (e.g. Zscaler over HTTP/2 or split-tunnel NAT pools)
  // legitimately route Cloudflare and ipify out of different egress IPs and must NOT be overwritten.
  const reconciledStaleIpRef = useRef<string | null>(null);
  const manualMyIpRefreshRef = useRef(false);
  useEffect(() => {
    if (!result || !result.isSelf || !dualStack || dualStackLoading || loading) return;
    if (!dualStack.ipv4 && !dualStack.ipv6) return;

    const wasManualRefresh = manualMyIpRefreshRef.current;
    manualMyIpRefreshRef.current = false;

    if (sameIp(result.ip, dualStack.ipv4) || sameIp(result.ip, dualStack.ipv6)) {
      reconciledStaleIpRef.current = null;
      return;
    }

    let navType: string | undefined;
    let navProtocol: string | undefined;
    let latestLookupProtocol: string | undefined;
    let hasLookupResourceEntry = false;

    if (typeof performance !== 'undefined') {
      if (wasManualRefresh) {
        const resources = performance.getEntriesByType('resource') as PerformanceResourceTiming[];
        for (let i = resources.length - 1; i >= 0; i -= 1) {
          if (resources[i].name.includes('/api/lookup')) {
            hasLookupResourceEntry = true;
            latestLookupProtocol = resources[i].nextHopProtocol;
            break;
          }
        }
      } else {
        const nav = performance.getEntriesByType('navigation')[0] as
          | PerformanceNavigationTiming
          | undefined;
        navType = nav?.type;
        navProtocol = nav?.nextHopProtocol;
      }
    }

    const freshIp = pickReconciledIp({
      result,
      dualStack,
      wasManualRefresh,
      navType,
      navProtocol,
      latestLookupProtocol,
      hasLookupResourceEntry,
    });
    if (!freshIp) return;

    const key = `${result.ip}->${freshIp}`;
    if (reconciledStaleIpRef.current === key) return;
    reconciledStaleIpRef.current = key;

    let cancelled = false;
    void lookupIp(freshIp)
      .then((freshData) => {
        if (cancelled) return;
        setResult({ ...freshData, isSelf: true, query: freshData.ip });
        setSelfIp({
          ip: freshData.ip,
          type: freshData.ip.includes(':') ? 'IPv6' : 'IPv4',
        });
        if (freshData.country) setSelfCountry(freshData.country);
        setRecenterSignal((n) => n + 1);
        void triggerDnsLeakTest();
      })
      .catch(() => {
        // Keep existing result if reconciliation fails
      });

    return () => {
      cancelled = true;
    };
  }, [result, dualStack, dualStackLoading, loading, triggerDnsLeakTest]);

  // Auto-check for network/IP changes when returning to the tab (visibilitychange) or coming back online,
  // only when viewing My IP. Stays completely silent (no flicker or map jump) if IPs have not changed.
  const hiddenAtRef = useRef<number | null>(null);
  const networkCheckInFlightRef = useRef(false);
  const resultRef = useRef<IpLookupResult | null>(result);
  const isOwnIpRef = useRef(isOwnIp);
  resultRef.current = result;
  isOwnIpRef.current = isOwnIp;

  useEffect(() => {
    let settleTimer: number | undefined;

    const checkForNetworkChange = async () => {
      if (networkCheckInFlightRef.current || !isOwnIpRef.current) return;
      const currentResult = resultRef.current;
      if (!currentResult) return;

      networkCheckInFlightRef.current = true;
      try {
        const freshIps = await detectDualStackIps();
        if (!freshIps.ipv4 && !freshIps.ipv6) return;

        const prevDual = dualStackRef.current;
        const decision = evaluateNetworkReturn(currentResult, prevDual, freshIps);
        if (!decision.shouldUpdate) {
          return;
        }

        setDualStack(freshIps);

        // If the displayed IP is no longer one of our live interface IPs, update geo, pin, and DNS leak test
        if (decision.nextIp) {
          const freshData = await lookupIp(decision.nextIp);
          setResult({ ...freshData, isSelf: true, query: freshData.ip });
          setSelfIp({
            ip: freshData.ip,
            type: freshData.ip.includes(':') ? 'IPv6' : 'IPv4',
          });
          if (freshData.country) setSelfCountry(freshData.country);
          setRecenterSignal((n) => n + 1);
        }

        // Refresh DNS leak resolvers whenever the network stack changed
        void triggerDnsLeakTest();
      } catch {
        // Ignore transient handoff failures; user can still tap My IP manually
      } finally {
        networkCheckInFlightRef.current = false;
      }
    };

    const scheduleCheck = (delayMs: number) => {
      window.clearTimeout(settleTimer);
      settleTimer = window.setTimeout(() => {
        void checkForNetworkChange();
      }, delayMs);
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        hiddenAtRef.current = Date.now();
        window.clearTimeout(settleTimer);
      } else if (document.visibilityState === 'visible') {
        const awayMs = hiddenAtRef.current ? Date.now() - hiddenAtRef.current : 0;
        hiddenAtRef.current = null;
        if (awayMs >= 1000) {
          scheduleCheck(350);
        }
      }
    };

    const onOnline = () => {
      if (document.visibilityState === 'visible') {
        scheduleCheck(450);
      }
    };

    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('online', onOnline);
    return () => {
      window.clearTimeout(settleTimer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('online', onOnline);
    };
  }, [triggerDnsLeakTest]);

  // Run DNS leak test immediately (no artificial delay now that the map is lightweight tiles
  // and probes stream results progressively as the very first probe resolves)
  useEffect(() => {
    const needsDns = viewMode === 'dns' || (viewMode === 'details' && isOwnIp);
    if (!needsDns || dnsReport || dnsTesting || dnsError) return;
    void triggerDnsLeakTest();
  }, [viewMode, isOwnIp, dnsReport, dnsTesting, dnsError, triggerDnsLeakTest]);

  // If returning to My IP while on the standalone DNS tab, fold into Details (which includes DNS)
  useEffect(() => {
    if (isOwnIp && viewMode === 'dns') {
      setViewMode('details');
    }
  }, [isOwnIp, viewMode]);

  // Abort any in-flight DNS test on unmount
  useEffect(() => {
    return () => dnsAbortRef.current?.abort();
  }, []);

  // Initial load (backfill geolocation if Worker SSR only had IP without coordinates) and browser back/forward
  useEffect(() => {
    const initialTarget = getTargetFromLocation();
    if (initialTarget) {
      setInputValue(initialTarget);
      void performLookup(initialTarget, false);
    } else if (
      !initialBootstrap ||
      initialBootstrap.latitude == null ||
      initialBootstrap.longitude == null
    ) {
      void performLookup('', false);
    }

    const onPopState = () => {
      const target = getTargetFromLocation();
      setInputValue(target);
      void performLookup(target, false);
    };
    window.addEventListener('popstate', onPopState);
    return () => {
      window.removeEventListener('popstate', onPopState);
      abortRef.current?.abort();
    };
  }, [performLookup, initialBootstrap]);

  // Focus the mobile search input cleanly when opened
  useEffect(() => {
    if (mobileSearchOpen) {
      mobileInputRef.current?.focus();
    }
  }, [mobileSearchOpen]);

  // If viewport shrinks to mobile while on JSON view, fall back to Details (JSON tab is desktop-only)
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 767px)');
    const sync = () => {
      if (mq.matches) {
        setViewMode((curr) => (curr === 'json' ? 'details' : curr));
      }
    };
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, []);

  // Measure actual mobile sheet height so the map pin stays dead-center in the open map area
  useEffect(() => {
    const el = sheetRef.current;
    if (!el) return;

    const updateHeight = () => {
      setSheetHeight(Math.round(el.getBoundingClientRect().height));
    };
    updateHeight();

    const observer = new ResizeObserver(updateHeight);
    observer.observe(el);
    window.addEventListener('resize', updateHeight);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', updateHeight);
    };
  }, []);

  // Press "/" to focus the search input from anywhere on the page
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key === '/' &&
        document.activeElement !== inputRef.current &&
        !(document.activeElement instanceof HTMLInputElement) &&
        !(document.activeElement instanceof HTMLTextAreaElement)
      ) {
        event.preventDefault();
        setSheetDetent((d) => (d === 'collapsed' ? 'half' : d));
        inputRef.current?.focus();
        inputRef.current?.select();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const handleSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setMobileSearchOpen(false);
    mobileInputRef.current?.blur();
    if (sheetDetent === 'collapsed') {
      setSheetDetent('half');
    }
    void performLookup(inputValue, true);
  };

  const handleCopy = async (kind: 'copy' | 'link') => {
    if (!result) return;
    const text =
      kind === 'copy'
        ? viewMode === 'json'
          ? JSON.stringify(result, null, 2)
          : result.ip
        : `${window.location.origin}${buildTargetUrl(result.query)}`;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(kind);
      window.setTimeout(() => setCopiedKey((curr) => (curr === kind ? null : curr)), 1600);
    } catch {
      // Ignore clipboard permission denials
    }
  };

  const copyLabel = viewMode === 'json' ? 'Copy JSON' : 'Copy IP address';

  const handleSheetPointerDown = (event: React.PointerEvent<HTMLElement>) => {
    // Only handle mobile sheet gestures; ignore taps inside inputs/buttons unless it's the grab handle
    if (window.innerWidth >= 768) return;
    const target = event.target as HTMLElement;
    const isGrabHandle = Boolean(target.closest('[data-sheet-handle="true"]'));
    if (!isGrabHandle && target.closest('input, button, a')) return;

    dragStateRef.current = {
      startY: event.clientY,
      startTime: performance.now(),
      lastDeltaY: 0,
      moved: false,
      isGrabHandle,
    };
    setIsDraggingSheet(true);
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Ignore if pointer capture is unsupported
    }
  };

  const handleSheetPointerMove = (event: React.PointerEvent<HTMLElement>) => {
    const drag = dragStateRef.current;
    if (!drag) return;

    const deltaY = event.clientY - drag.startY;
    drag.lastDeltaY = deltaY;
    if (Math.abs(deltaY) > 6) {
      drag.moved = true;
    }

    if (sheetDetent === 'expanded') {
      const offset =
        deltaY >= 0 ? Math.min(deltaY, 260) : Math.max(deltaY * 0.16, -16);
      setDragOffset(offset);
    } else if (sheetDetent === 'half') {
      const offset =
        deltaY >= 0 ? Math.min(deltaY, 240) : Math.max(deltaY * 0.55, -140);
      setDragOffset(offset);
    } else {
      const offset =
        deltaY <= 0 ? Math.max(deltaY * 0.5, -140) : Math.min(deltaY * 0.15, 16);
      setDragOffset(offset);
    }
  };

  const toggleDetentOnTap = () => {
    setSheetDetent((curr) => (curr === 'half' ? 'collapsed' : 'half'));
  };

  const finishSheetDrag = () => {
    const drag = dragStateRef.current;
    if (!drag) return;
    dragStateRef.current = null;

    const elapsed = Math.max(1, performance.now() - drag.startTime);
    const velocity = drag.lastDeltaY / elapsed; // px per ms

    if (drag.moved) {
      const dY = drag.lastDeltaY;
      if (sheetDetent === 'expanded') {
        if (dY > 160) {
          setMobileSearchOpen(false);
          setSheetDetent('collapsed');
        } else if (dY > 40 || (velocity > 0.35 && dY > 18)) {
          setSheetDetent('half');
        }
      } else if (sheetDetent === 'half') {
        if (dY > 40 || (velocity > 0.35 && dY > 18)) {
          setMobileSearchOpen(false);
          setSheetDetent('collapsed');
        } else if (dY < -40 || (velocity < -0.35 && dY < -18)) {
          setSheetDetent('expanded');
        }
      } else {
        if (dY < -160) {
          setSheetDetent('expanded');
        } else if (dY < -28 || (velocity < -0.35 && dY < -14)) {
          setSheetDetent('half');
        }
      }
    } else if (drag.isGrabHandle) {
      // Short tap on grab handle toggles cleanly (safe with pointer capture on iOS Safari)
      toggleDetentOnTap();
    }

    setIsDraggingSheet(false);
    setDragOffset(0);
  };

  const handleGrabHandleClick = (event: React.MouseEvent<HTMLButtonElement>) => {
    // Handle keyboard activation (Enter/Space has detail === 0); pointer taps are handled in finishSheetDrag
    if (event.detail === 0) {
      toggleDetentOnTap();
    }
  };

  const isCollapsed = sheetDetent === 'collapsed';
  const isMobileExpanded = sheetDetent === 'expanded';

  return (
    <div className="relative h-dvh w-screen overflow-hidden select-none bg-[#f4f5f4] dark:bg-[#0f141c]">
      {/* Wait for the initial lookup before fetching tiles. Keep the map visible during later searches. */}
      <MapBoundary>
        <MapCanvas
          latitude={result?.latitude ?? null}
          longitude={result?.longitude ?? null}
          mapStyle={
            loading && (result?.latitude == null || result?.longitude == null) ? null : mapStyle
          }
          recenterSignal={recenterSignal}
          mobileBottomInset={sheetHeight}
          isDraggingSheet={isDraggingSheet}
        />
      </MapBoundary>

      {/* Top floating bar */}
      <header className="pointer-events-none fixed inset-x-0 top-0 z-20 flex items-center justify-between gap-2 px-3 pb-2 pt-[max(0.75rem,env(safe-area-inset-top))] sm:p-4">
        <div className="pointer-events-auto">
          <button
            type="button"
            onClick={() => {
              setMobileSearchOpen(false);
              manualMyIpRefreshRef.current = true;
              void performLookup('', true);
              void refreshDualStack();
              void triggerDnsLeakTest();
            }}
            className="inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-full border border-slate-200/80 bg-white/85 px-3.5 text-xs font-medium text-slate-700 shadow-lg shadow-slate-900/5 ring-1 ring-inset ring-white/60 backdrop-blur-md transition hover:text-sky-600 dark:border-slate-800/80 dark:bg-slate-900/85 dark:text-slate-200 dark:ring-white/10 dark:hover:text-sky-400"
            title="Center on your current IP"
          >
            <Crosshair className="h-3.5 w-3.5 text-sky-500 dark:text-sky-400" />
            <span>My IP</span>
          </button>
        </div>

        <div className="pointer-events-auto flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setTheme((t) => (t === 'light' ? 'dark' : 'light'))}
            className="inline-flex h-9 w-9 cursor-pointer items-center justify-center rounded-full border border-slate-200/80 bg-white/85 text-slate-600 shadow-lg shadow-slate-900/5 ring-1 ring-inset ring-white/60 backdrop-blur-md transition hover:text-sky-600 dark:border-slate-800/80 dark:bg-slate-900/85 dark:text-slate-300 dark:ring-white/10 dark:hover:text-sky-400"
            title={theme === 'light' ? 'Enable dark mode' : 'Enable light mode'}
            aria-label={theme === 'light' ? 'Enable dark mode' : 'Enable light mode'}
          >
            {theme === 'light' ? <Moon className="h-4 w-4" /> : <Sun className="h-4 w-4" />}
          </button>

          <a
            href="https://github.com/jianershi/iplookup"
            target="_blank"
            rel="noreferrer"
            className="inline-flex h-9 items-center gap-1.5 rounded-full border border-slate-200/80 bg-white/85 px-3 text-xs font-medium text-slate-700 shadow-lg shadow-slate-900/5 ring-1 ring-inset ring-white/60 backdrop-blur-md transition hover:text-sky-600 dark:border-slate-800/80 dark:bg-slate-900/85 dark:text-slate-200 dark:ring-white/10 dark:hover:text-sky-400"
            title="View source on GitHub"
          >
            <svg viewBox="0 0 24 24" className="h-4 w-4 fill-current" aria-hidden="true">
              <path d="M12 0.3C5.37 0.3 0 5.67 0 12.3c0 5.3 3.44 9.8 8.21 11.39.6.11.82-.26.82-.58v-2.03c-3.34.73-4.04-1.61-4.04-1.61-.55-1.39-1.33-1.76-1.33-1.76-1.09-.74.08-.73.08-.73 1.2.09 1.84 1.24 1.84 1.24 1.07 1.83 2.81 1.3 3.49 1 .11-.78.42-1.3.76-1.6-2.67-.3-5.47-1.33-5.47-5.93 0-1.31.47-2.38 1.24-3.22-.12-.3-.54-1.52.12-3.18 0 0 1.01-.32 3.3 1.23.96-.27 1.98-.4 3-.4 1.02 0 2.04.14 3 .4 2.29-1.55 3.3-1.23 3.3-1.23.66 1.66.24 2.88.12 3.18.77.84 1.24 1.91 1.24 3.22 0 4.61-2.81 5.62-5.48 5.92.43.37.81 1.1.81 2.22v3.29c0 .32.22.7.83.58C20.57 22.1 24 17.6 24 12.3 24 5.67 18.63 0.3 12 0.3Z" />
            </svg>
            <span className="hidden sm:inline">GitHub</span>
          </a>
        </div>
      </header>

      {/* Main lookup card — flush edge-to-edge bottom sheet on mobile, floating bottom-right card on desktop */}
      <main className="pointer-events-none fixed inset-x-0 bottom-0 z-20 flex justify-center md:inset-x-auto md:right-4 md:bottom-4 md:justify-end">
        <section
          ref={sheetRef}
          style={
            dragOffset !== 0
              ? { transform: `translate3d(0, ${dragOffset}px, 0)` }
              : undefined
          }
          className={`pointer-events-auto w-full select-text overflow-hidden rounded-t-2xl border-t border-slate-200/85 bg-white/94 pb-[env(safe-area-inset-bottom)] shadow-2xl shadow-slate-900/12 ring-1 ring-inset ring-white/60 backdrop-blur-xl dark:border-slate-800/85 dark:bg-slate-900/94 dark:ring-white/10 md:w-[436px] md:max-w-md md:rounded-2xl md:border md:bg-white/90 md:pb-0 md:dark:bg-slate-900/90 ${
            isDraggingSheet ? 'transition-none' : 'transition-transform duration-200 ease-out'
          }`}
        >
          {/* Draggable header zone on mobile (swipe down/up across collapsed, half, and expanded detents) */}
          <div
            onPointerDown={handleSheetPointerDown}
            onPointerMove={handleSheetPointerMove}
            onPointerUp={finishSheetDrag}
            onPointerCancel={finishSheetDrag}
            className="touch-none md:touch-auto"
          >
            {/* Apple Maps-style mobile grab handle */}
            <button
              type="button"
              data-sheet-handle="true"
              onClick={handleGrabHandleClick}
              aria-label={
                isCollapsed
                  ? 'Expand details sheet'
                  : isMobileExpanded
                    ? 'Restore half sheet'
                    : 'Collapse details sheet'
              }
              className="flex w-full cursor-grab items-center justify-center pt-2.5 pb-1 active:cursor-grabbing md:hidden"
            >
              <span className="h-1 w-10 rounded-full bg-slate-300/90 transition hover:bg-slate-400 dark:bg-slate-600/80" />
            </button>

            {/* Mobile compact header: single row with IP + Search/Copy/Share, morphing into search bar on tap */}
            <div className="border-b border-slate-200/70 px-3 pt-1 pb-2.5 md:hidden dark:border-slate-800/80">
              {mobileSearchOpen ? (
                <form onSubmit={handleSubmit} className="flex items-center gap-2">
                  <div className="relative flex-1">
                    <Search className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-slate-400" />
                    <input
                      ref={mobileInputRef}
                      type="text"
                      value={inputValue}
                      onChange={(e) => setInputValue(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape') setMobileSearchOpen(false);
                      }}
                      placeholder="IP or domain..."
                      spellCheck={false}
                      autoCapitalize="none"
                      autoCorrect="off"
                      className="w-full rounded-xl border border-sky-400/80 bg-white/95 py-2 pr-9 pl-9 font-mono text-base text-slate-900 placeholder-slate-400 outline-none ring-2 ring-sky-500/15 dark:border-sky-500/70 dark:bg-slate-950/80 dark:text-slate-100 dark:placeholder-slate-500"
                    />
                    {inputValue ? (
                      <button
                        type="button"
                        onClick={() => {
                          setInputValue('');
                          mobileInputRef.current?.focus();
                        }}
                        className="absolute top-1/2 right-2 -translate-y-1/2 cursor-pointer rounded-md p-1 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
                        aria-label="Clear search"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    ) : null}
                  </div>
                  {inputValue.trim() ? (
                    <button
                      type="submit"
                      disabled={loading}
                      className="inline-flex h-[40px] cursor-pointer items-center justify-center rounded-xl bg-accent px-3.5 text-sm font-medium text-white shadow-xs transition hover:bg-accent-hover disabled:opacity-70"
                    >
                      {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : 'Go'}
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setMobileSearchOpen(false)}
                      className="inline-flex h-[40px] cursor-pointer items-center justify-center rounded-xl px-2.5 text-sm font-medium text-slate-500 transition hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200"
                    >
                      Cancel
                    </button>
                  )}
                </form>
              ) : (
                <div className="flex items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => setRecenterSignal((n) => n + 1)}
                    className="min-w-0 flex-1 cursor-pointer text-left transition hover:opacity-80"
                    title="Recenter map on pin"
                  >
                    <div className="[overflow-wrap:anywhere] font-mono text-[15px] font-semibold text-slate-900 dark:text-slate-100">
                      {result?.ip ?? (loading ? 'Locating...' : 'IP Lookup')}
                    </div>
                    {result && result.query !== result.ip ? (
                      <div className="truncate font-mono text-[11px] text-slate-500 dark:text-slate-400">
                        {result.query}
                      </div>
                    ) : null}
                  </button>

                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      onClick={() => setMobileSearchOpen(true)}
                      className="inline-flex h-8 w-8 cursor-pointer items-center justify-center rounded-full bg-slate-900/[0.06] text-slate-600 transition hover:bg-sky-500/15 hover:text-sky-600 dark:bg-white/[0.08] dark:text-slate-300 dark:hover:text-sky-400"
                      title="Look up IP or domain"
                      aria-label="Look up IP or domain"
                    >
                      {loading ? (
                        <Loader2 className="h-4 w-4 animate-spin text-sky-500" />
                      ) : (
                        <Search className="h-4 w-4" />
                      )}
                    </button>
                    {result ? (
                      <>
                        <button
                          type="button"
                          onClick={() => void handleCopy('copy')}
                          className="inline-flex h-8 w-8 cursor-pointer items-center justify-center rounded-full text-slate-500 transition hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
                          title={copyLabel}
                          aria-label={copyLabel}
                        >
                          {copiedKey === 'copy' ? (
                            <Check className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                          ) : (
                            <Copy className="h-4 w-4" />
                          )}
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleCopy('link')}
                          className="inline-flex h-8 w-8 cursor-pointer items-center justify-center rounded-full text-slate-500 transition hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
                          title="Copy shareable link"
                          aria-label="Copy shareable link"
                        >
                          {copiedKey === 'link' ? (
                            <Check className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                          ) : (
                            <Share2 className="h-4 w-4" />
                          )}
                        </button>
                      </>
                    ) : null}
                  </div>
                </div>
              )}
            </div>

            {/* Desktop search bar (always visible on md+) */}
            <div className="hidden border-b border-slate-200/70 p-3 md:block dark:border-slate-800/80">
              <form onSubmit={handleSubmit} className="flex items-center gap-2">
                <div className="relative flex-1">
                  <Search className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-slate-400" />
                  <input
                    ref={inputRef}
                    type="text"
                    value={inputValue}
                    onChange={(e) => setInputValue(e.target.value)}
                    placeholder="Look up IP or domain..."
                    spellCheck={false}
                    autoCapitalize="none"
                    autoCorrect="off"
                    className="w-full rounded-xl border border-slate-200/90 bg-white/90 py-2 pr-14 pl-9 font-mono text-sm text-slate-900 placeholder-slate-400 outline-none transition focus:border-sky-500 focus:ring-2 focus:ring-sky-500/20 dark:border-slate-700/80 dark:bg-slate-950/70 dark:text-slate-100 dark:placeholder-slate-500 dark:focus:border-sky-400 dark:focus:ring-sky-400/20"
                  />
                  {inputValue ? (
                    <button
                      type="button"
                      onClick={() => {
                        setInputValue('');
                        inputRef.current?.focus();
                      }}
                      className="absolute top-1/2 right-2.5 -translate-y-1/2 cursor-pointer rounded-md p-1 text-slate-400 transition hover:bg-slate-100 hover:text-slate-600 dark:hover:bg-slate-800 dark:hover:text-slate-200"
                      aria-label="Clear search"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  ) : (
                    <kbd className="pointer-events-none absolute top-1/2 right-2.5 hidden -translate-y-1/2 rounded border border-slate-200 bg-slate-50 px-1.5 py-0.5 font-mono text-[10px] text-slate-400 sm:inline-block dark:border-slate-700 dark:bg-slate-800 dark:text-slate-500">
                      /
                    </kbd>
                  )}
                </div>

                <button
                  type="submit"
                  disabled={loading}
                  className="inline-flex h-[38px] cursor-pointer items-center justify-center rounded-xl bg-accent px-3.5 text-sm font-medium text-white shadow-xs transition hover:bg-accent-hover disabled:cursor-wait disabled:opacity-70"
                >
                  {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : 'Lookup'}
                </button>
              </form>
            </div>
          </div>

          {/* Result body */}
          {!isCollapsed ? (
            <div className="p-2.5 md:p-3">
              {error ? (
                <div className="rounded-xl border border-rose-200 bg-rose-50/90 px-3.5 py-3 text-sm text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/50 dark:text-rose-300">
                  {error}
                </div>
              ) : result ? (
                <div
                  className={`transition-opacity duration-200 ${
                    loading ? 'opacity-55' : 'opacity-100'
                  }`}
                >
                  {/* Mobile switcher: only shown when inspecting another IP/domain (Details vs DNS Leak; no JSON on mobile) */}
                  {!isOwnIp ? (
                    <div className="mb-2 grid auto-cols-fr grid-flow-col rounded-lg bg-slate-900/[0.05] p-0.5 md:hidden dark:bg-white/[0.06]">
                      <button
                        type="button"
                        onClick={() => setViewMode('details')}
                        className={`inline-flex cursor-pointer items-center justify-center gap-1 rounded-md px-2 py-1 text-xs font-medium transition ${
                          viewMode === 'details'
                            ? 'bg-white text-sky-600 shadow-xs dark:bg-slate-800 dark:text-sky-400'
                            : 'text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200'
                        }`}
                      >
                        <LayoutList className="h-3.5 w-3.5" />
                        Details
                      </button>
                      <button
                        type="button"
                        onClick={() => setViewMode('dns')}
                        className={`inline-flex cursor-pointer items-center justify-center gap-1 whitespace-nowrap rounded-md px-2 py-1 text-xs font-medium transition ${
                          viewMode === 'dns'
                            ? 'bg-white text-sky-600 shadow-xs dark:bg-slate-800 dark:text-sky-400'
                            : 'text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200'
                        }`}
                      >
                        <ShieldCheck className="h-3.5 w-3.5" />
                        DNS Leak
                      </button>
                    </div>
                  ) : null}

                  {/* Desktop toolbar (IP headline + Details / JSON / DNS Leak + Copy / Share) */}
                  <div className="mb-2.5 hidden items-center justify-between gap-2 md:flex">
                    <button
                      type="button"
                      onClick={() => setRecenterSignal((n) => n + 1)}
                      className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left transition hover:opacity-80"
                      title="Recenter map on pin"
                    >
                      <span className="[overflow-wrap:anywhere] font-mono text-sm font-semibold text-slate-900 dark:text-slate-100">
                        {result.ip}
                      </span>
                    </button>

                    <div className="flex shrink-0 items-center gap-1">
                      <div className="inline-flex rounded-lg bg-slate-900/[0.05] p-0.5 dark:bg-white/[0.06]">
                        <button
                          type="button"
                          onClick={() => setViewMode('details')}
                          className={`inline-flex cursor-pointer items-center justify-center gap-1 rounded-md px-2 py-1 text-xs font-medium transition ${
                            viewMode === 'details'
                              ? 'bg-white text-sky-600 shadow-xs dark:bg-slate-800 dark:text-sky-400'
                              : 'text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200'
                          }`}
                        >
                          <LayoutList className="h-3.5 w-3.5" />
                          Details
                        </button>
                        <button
                          type="button"
                          onClick={() => setViewMode('json')}
                          className={`inline-flex cursor-pointer items-center justify-center gap-1 rounded-md px-2 py-1 text-xs font-medium transition ${
                            viewMode === 'json'
                              ? 'bg-white text-sky-600 shadow-xs dark:bg-slate-800 dark:text-sky-400'
                              : 'text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200'
                          }`}
                        >
                          <Code2 className="h-3.5 w-3.5" />
                          JSON
                        </button>
                        {!isOwnIp ? (
                          <button
                            type="button"
                            onClick={() => setViewMode('dns')}
                            className={`inline-flex cursor-pointer items-center justify-center gap-1 whitespace-nowrap rounded-md px-2 py-1 text-xs font-medium transition ${
                              viewMode === 'dns'
                                ? 'bg-white text-sky-600 shadow-xs dark:bg-slate-800 dark:text-sky-400'
                                : 'text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200'
                            }`}
                          >
                            <ShieldCheck className="h-3.5 w-3.5" />
                            DNS Leak
                          </button>
                        ) : null}
                      </div>

                      <button
                        type="button"
                        onClick={() => void handleCopy('copy')}
                        className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg text-slate-500 transition hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
                        title={copyLabel}
                        aria-label={copyLabel}
                      >
                        {copiedKey === 'copy' ? (
                          <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                        ) : (
                          <Copy className="h-3.5 w-3.5" />
                        )}
                      </button>

                      <button
                        type="button"
                        onClick={() => void handleCopy('link')}
                        className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg text-slate-500 transition hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
                        title="Copy shareable link"
                        aria-label="Copy shareable link"
                      >
                        {copiedKey === 'link' ? (
                          <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                        ) : (
                          <Share2 className="h-3.5 w-3.5" />
                        )}
                      </button>
                    </div>
                  </div>

                  {viewMode === 'json' ? (
                    <JsonView
                      data={result}
                      onSelectIp={(ip) => void performLookup(ip, true)}
                      mobileExpanded={isMobileExpanded}
                    />
                  ) : viewMode === 'details' ? (
                    <DetailsView
                      data={result}
                      onSelectIp={(ip) => void performLookup(ip, true)}
                      mobileExpanded={isMobileExpanded}
                      ownIpDiagnostics={
                        isOwnIp
                          ? {
                              dualStack: displayIps,
                              dualStackLoading,
                              selfIp,
                              report: dnsReport,
                              testing: dnsTesting,
                              error: dnsError,
                              activeIp: result.ip,
                              exitCountry: selfCountry ?? result.country,
                              onRunTest: () => void triggerDnsLeakTest(),
                              onSelectIp: (ip) => void performLookup(ip, true),
                            }
                          : null
                      }
                    />
                  ) : (
                    <DnsLeakView
                      dualStack={displayIps}
                      dualStackLoading={dualStackLoading}
                      selfIp={selfIp}
                      report={dnsReport}
                      testing={dnsTesting}
                      error={dnsError}
                      activeIp={result.ip}
                      exitCountry={selfCountry ?? result.country}
                      onRunTest={() => void triggerDnsLeakTest()}
                      onSelectIp={(ip) => void performLookup(ip, true)}
                      mobileExpanded={isMobileExpanded}
                    />
                  )}
                </div>
              ) : (
                <div className="flex items-center justify-center gap-2 py-8 text-sm text-slate-500 dark:text-slate-400">
                  <Loader2 className="h-4 w-4 animate-spin text-sky-500" />
                  Locating IP address...
                </div>
              )}
            </div>
          ) : null}
        </section>
      </main>
    </div>
  );
}
