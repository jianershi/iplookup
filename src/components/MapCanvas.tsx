import { useEffect, useRef } from 'react';
import {
  AttributionControl,
  Map as MapLibreMap,
  Marker,
  NavigationControl,
  setWorkerUrl,
} from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import { getMapStyle, type MapTheme } from '../lib/mapStyle';

setWorkerUrl(maplibreWorkerUrl);

interface MapCanvasProps {
  latitude: number | null;
  longitude: number | null;
  theme: MapTheme;
  recenterSignal: number;
  mobileBottomInset: number;
  isDraggingSheet: boolean;
}

/**
 * Creates the custom map pin DOM element using the original Kelly Walker SVG silhouette
 * in the original bright sky blue (#039DFC) with a soft radar pulse ring.
 */
function createPinElement(): HTMLElement {
  const wrapper = document.createElement('div');
  wrapper.className = 'ip-marker-wrapper';

  const pulse = document.createElement('div');
  pulse.className = 'ip-marker-pulse';
  wrapper.appendChild(pulse);

  const pin = document.createElement('div');
  pin.className = 'ip-marker-pin';
  pin.innerHTML = `
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="38" height="38" aria-hidden="true">
      <path
        fill="#039DFC"
        stroke="#FFFFFF"
        stroke-width="5"
        d="M50.001,3c-19.3,0-35,16.5-35,34.8c0,25.7,34.3,61.4,35,61.7c0.7,0.3,35-36,35-61.7C85.001,18.6,69.3,3,50.001,3z M50.001,56.5c-10.5,0-19-8.5-19-19s8.5-19,19-19s19,8.5,19,19S60.5,56.5,50.001,56.5z"
      />
      <circle cx="50" cy="37.5" r="10.5" fill="#FFFFFF" />
    </svg>
  `;
  wrapper.appendChild(pin);

  return wrapper;
}

export function MapCanvas({
  latitude,
  longitude,
  theme,
  recenterSignal,
  mobileBottomInset,
  isDraggingSheet,
}: MapCanvasProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  const markerRef = useRef<Marker | null>(null);
  const appliedThemeRef = useRef<MapTheme | null>(null);
  const latestThemeRef = useRef<MapTheme>(theme);
  const latestCoordsRef = useRef<{ lat: number | null; lon: number | null }>({
    lat: latitude,
    lon: longitude,
  });
  const mobileInsetRef = useRef(mobileBottomInset);
  const flyingToFocusRef = useRef(false);
  const hasPositionedInitialRef = useRef(false);

  latestThemeRef.current = theme;
  latestCoordsRef.current = { lat: latitude, lon: longitude };
  mobileInsetRef.current = mobileBottomInset;

  const getCameraPadding = (insetOverride?: number) => {
    const isMobile = window.innerWidth < 768;
    if (!isMobile) {
      return { top: 64, bottom: 48, left: 48, right: 460 };
    }
    const measured = insetOverride ?? mobileInsetRef.current;
    const fallback = Math.round(window.innerHeight * 0.43);
    const bottom = Math.min(
      Math.max(measured > 0 ? Math.round(measured + 16) : fallback, 80),
      Math.round(window.innerHeight * 0.74),
    );
    return { top: 64, bottom, left: 20, right: 20 };
  };

  const updateMarkerAndCamera = (
    map: MapLibreMap,
    lat: number,
    lon: number,
    animate: boolean,
  ) => {
    markerRef.current?.remove();
    const marker = new Marker({
      element: createPinElement(),
      anchor: 'bottom',
    })
      .setLngLat([lon, lat])
      .addTo(map);
    markerRef.current = marker;

    const padding = getCameraPadding();
    hasPositionedInitialRef.current = true;

    if (animate) {
      flyingToFocusRef.current = true;
      map.flyTo({
        center: [lon, lat],
        zoom: 12,
        duration: 950,
        essential: true,
        padding,
      });
      map.once('moveend', () => {
        flyingToFocusRef.current = false;
      });
    } else {
      flyingToFocusRef.current = false;
      map.jumpTo({
        center: [lon, lat],
        zoom: 12,
        padding,
      });
    }
  };

  // Initialize MapLibre instance once, starting directly at target coordinates when available
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    let cancelled = false;

    const init = async () => {
      const startTheme = latestThemeRef.current;
      const style = await getMapStyle(startTheme);
      if (cancelled || !containerRef.current) return;

      const { lat: startLat, lon: startLon } = latestCoordsRef.current;
      const hasInitialCoords = startLat != null && startLon != null;

      const map = new MapLibreMap({
        container: containerRef.current,
        style,
        center: hasInitialCoords ? [startLon, startLat] : [0, 20],
        zoom: hasInitialCoords ? 12 : 2,
        attributionControl: false,
      });

      map.addControl(
        new AttributionControl({ compact: true }),
        'bottom-left',
      );

      map.addControl(
        new NavigationControl({ showCompass: false }),
        'bottom-left',
      );

      appliedThemeRef.current = startTheme;
      mapRef.current = map;

      // Apply latest theme immediately if user toggled dark/light mode while init was loading
      if (latestThemeRef.current !== startTheme) {
        const nextTheme = latestThemeRef.current;
        const nextStyle = await getMapStyle(nextTheme);
        if (!cancelled && mapRef.current) {
          appliedThemeRef.current = nextTheme;
          mapRef.current.setStyle(nextStyle, { diff: false });
        }
      }

      // Jump straight to initial coordinates with exact padding (no wasted zoom-2 world tiles or 1.1s delay)
      const { lat, lon } = latestCoordsRef.current;
      if (lat != null && lon != null) {
        updateMarkerAndCamera(map, lat, lon, false);
      }
    };

    void init();

    return () => {
      cancelled = true;
      markerRef.current?.remove();
      markerRef.current = null;
      mapRef.current?.remove();
      mapRef.current = null;
      appliedThemeRef.current = null;
      hasPositionedInitialRef.current = false;
    };
  }, []);

  // Update pin and camera when coordinates change (instant jump on very first position, smooth flyTo thereafter)
  useEffect(() => {
    const map = mapRef.current;
    if (!map || latitude == null || longitude == null) return;
    const animate = hasPositionedInitialRef.current;
    updateMarkerAndCamera(map, latitude, longitude, animate);
  }, [latitude, longitude, recenterSignal]);

  // Smoothly re-center pin in the visible mobile map window whenever sheet detent height changes
  useEffect(() => {
    const map = mapRef.current;
    if (
      !map ||
      isDraggingSheet ||
      window.innerWidth >= 768 ||
      latitude == null ||
      longitude == null ||
      mobileBottomInset <= 0
    ) {
      return;
    }

    const timer = window.setTimeout(() => {
      if (!mapRef.current) return;
      const padding = getCameraPadding(mobileBottomInset);
      if (flyingToFocusRef.current) {
        mapRef.current.flyTo({
          center: [longitude, latitude],
          zoom: 12,
          padding,
          duration: 750,
          essential: true,
        });
        mapRef.current.once('moveend', () => {
          flyingToFocusRef.current = false;
        });
      } else {
        mapRef.current.easeTo({
          center: [longitude, latitude],
          padding,
          duration: 240,
          essential: true,
        });
      }
    }, 60);

    return () => window.clearTimeout(timer);
  }, [mobileBottomInset, isDraggingSheet, latitude, longitude]);

  // Switch map theme style dynamically with diff: false for reliable WebGL swaps on iOS Safari
  useEffect(() => {
    const map = mapRef.current;
    if (!map || appliedThemeRef.current === theme) return;

    let cancelled = false;
    const applyStyle = async () => {
      const style = await getMapStyle(theme);
      if (cancelled || !mapRef.current) return;
      appliedThemeRef.current = theme;
      mapRef.current.setStyle(style, { diff: false });
    };
    void applyStyle();

    return () => {
      cancelled = true;
    };
  }, [theme]);

  return (
    <div
      ref={containerRef}
      className="fixed inset-0 h-full w-full"
      aria-label="Interactive IP location map"
    />
  );
}

export default MapCanvas;
