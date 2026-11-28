import type { StyleSpecification } from 'maplibre-gl';

export type MapTheme = 'light' | 'dark';

const LIGHT_STYLE_URL = 'https://tiles.openfreemap.org/styles/positron';
const DARK_STYLE_URL = 'https://tiles.openfreemap.org/styles/dark';

const cachedStyles: Partial<Record<MapTheme, StyleSpecification>> = {};

function customizeLightStyle(style: StyleSpecification): StyleSpecification {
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

function customizeDarkStyle(style: StyleSpecification): StyleSpecification {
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

/**
 * Loads and caches OpenFreeMap vector styles for both light and dark themes.
 * Always returns a fresh cloned StyleSpecification object when fetch succeeds
 * so switching themes works reliably across desktop and iOS Safari WebGL.
 */
export async function getMapStyle(
  theme: MapTheme,
): Promise<StyleSpecification | string> {
  const cached = cachedStyles[theme];
  if (cached) {
    return structuredClone(cached);
  }

  const url = theme === 'dark' ? DARK_STYLE_URL : LIGHT_STYLE_URL;
  try {
    const res = await fetch(url);
    if (!res.ok) return url;
    const raw = (await res.json()) as StyleSpecification;
    const styled =
      theme === 'dark' ? customizeDarkStyle(raw) : customizeLightStyle(raw);
    cachedStyles[theme] = styled;
    return structuredClone(styled);
  } catch {
    return url;
  }
}
