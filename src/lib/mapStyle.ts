import type { StyleSpecification } from 'maplibre-gl';

export type MapTheme = 'light' | 'dark';
export type MapStyle = StyleSpecification | string;

const LIGHT_STYLE_URL = 'https://tiles.openfreemap.org/styles/positron';
const DARK_STYLE_URL = 'https://tiles.openfreemap.org/styles/dark';
const STYLE_CACHE_PREFIX = 'iplookup_mapstyle_v2_';
const STYLE_CACHE_TTL_MS = 12 * 60 * 60 * 1000;
const IS_STATIC_BUILD = typeof __STATIC_BUILD__ !== 'undefined' && __STATIC_BUILD__;

const cachedStyles: Partial<Record<MapTheme, StyleSpecification>> = {};

export function customizeLightStyle(style: StyleSpecification): StyleSpecification {
  if (Array.isArray(style.layers)) {
    for (const layer of style.layers) {
      const id = layer.id.toLowerCase();
      if (!layer.paint) continue;
      const paint = layer.paint as Record<string, unknown>;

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
    }
  }
  return style;
}

export function customizeDarkStyle(style: StyleSpecification): StyleSpecification {
  if (Array.isArray(style.layers)) {
    for (const layer of style.layers) {
      const id = layer.id.toLowerCase();
      if (!layer.paint) continue;
      const paint = layer.paint as Record<string, unknown>;

      if (layer.type === 'background') {
        paint['background-color'] = '#0f141c';
      } else if (layer.type === 'fill' && id.includes('water')) {
        // Clean deep navy water (also avoids upstream malformed "rgb(27 ,27 ,29)" syntax)
        paint['fill-color'] = '#16273c';
      } else if (layer.type === 'line' && id.includes('waterway')) {
        paint['line-color'] = '#1b314a';
      }
    }
  }
  return style;
}

function readCachedStyleFromStorage(
  theme: MapTheme,
): { style: StyleSpecification; fresh: boolean } | null {
  try {
    const raw = localStorage.getItem(`${STYLE_CACHE_PREFIX}${theme}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { savedAt?: number; style?: StyleSpecification };
    if (!parsed?.style || typeof parsed.savedAt !== 'number') return null;
    return {
      style: parsed.style,
      fresh: Date.now() - parsed.savedAt < STYLE_CACHE_TTL_MS,
    };
  } catch {
    return null;
  }
}

function writeCachedStyleToStorage(theme: MapTheme, style: StyleSpecification): void {
  try {
    localStorage.setItem(
      `${STYLE_CACHE_PREFIX}${theme}`,
      JSON.stringify({ savedAt: Date.now(), style }),
    );
  } catch {
    // Ignore storage quota or private-browsing errors
  }
}

async function fetchAndCacheStyle(theme: MapTheme): Promise<StyleSpecification | null> {
  // On Cloudflare Workers, fetch the pre-customized, TileJSON-inlined style from our same-origin
  // L1/L2 edge cache (eliminates both the cross-origin style fetch AND the serial /planet TileJSON hop).
  if (!IS_STATIC_BUILD) {
    try {
      const edgeRes = await fetch(`/api/map-style/${theme}`);
      if (edgeRes.ok) {
        const styled = (await edgeRes.json()) as StyleSpecification;
        cachedStyles[theme] = styled;
        writeCachedStyleToStorage(theme, styled);
        return styled;
      }
    } catch {
      // Fall through to direct OpenFreeMap fetch
    }
  }

  const url = theme === 'dark' ? DARK_STYLE_URL : LIGHT_STYLE_URL;
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    const raw = (await res.json()) as StyleSpecification;
    const styled =
      theme === 'dark' ? customizeDarkStyle(raw) : customizeLightStyle(raw);
    cachedStyles[theme] = styled;
    writeCachedStyleToStorage(theme, styled);
    return styled;
  } catch {
    return null;
  }
}

/**
 * Loads and caches OpenFreeMap vector styles for both light and dark themes.
 * Uses localStorage stale-while-revalidate so repeat visits resolve in 0ms.
 */
export async function getMapStyle(theme: MapTheme): Promise<MapStyle> {
  const inMemory = cachedStyles[theme];
  if (inMemory) {
    return structuredClone(inMemory);
  }

  const stored = readCachedStyleFromStorage(theme);
  if (stored) {
    cachedStyles[theme] = stored.style;
    if (!stored.fresh) {
      void fetchAndCacheStyle(theme);
    }
    return structuredClone(stored.style);
  }

  const fetched = await fetchAndCacheStyle(theme);
  if (fetched) {
    return structuredClone(fetched);
  }
  return theme === 'dark' ? DARK_STYLE_URL : LIGHT_STYLE_URL;
}
