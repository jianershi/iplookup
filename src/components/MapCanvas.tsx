import { useEffect, useRef } from 'react';
import {
  AttributionControl,
  Map as MapLibreMap,
  Marker,
  NavigationControl,
  clearPrewarmedResources,
  prewarm,
  setWorkerUrl,
} from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import type { MapStyle } from '../lib/mapStyle';

setWorkerUrl(maplibreWorkerUrl);

interface MapCanvasProps {
  latitude: number | null;
  longitude: number | null;
  mapStyle: MapStyle | null;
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
  mapStyle,
  recenterSignal,
  mobileBottomInset,
  isDraggingSheet,
}: MapCanvasProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  const markerRef = useRef<Marker | null>(null);
  const mobileInsetRef = useRef(mobileBottomInset);
  const flyingToFocusRef = useRef(false);
  const hasPositionedInitialRef = useRef(false);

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

  // Start the map worker while a deep link's first lookup or the style is pending.
  // The real style is attached once ready, so no zoom-2 world tiles are fetched in between.
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const needsPrewarm = !mapStyle;
    if (needsPrewarm) prewarm();
    const hasCoords = latitude != null && longitude != null;
    const map = new MapLibreMap({
      container,
      center: hasCoords ? [longitude, latitude] : [0, 20],
      zoom: hasCoords ? 12 : 2,
      attributionControl: false,
    });

    map.addControl(new AttributionControl({ compact: true }), 'bottom-left');
    map.addControl(new NavigationControl({ showCompass: false }), 'bottom-left');
    mapRef.current = map;

    return () => {
      markerRef.current?.remove();
      markerRef.current = null;
      map.remove();
      mapRef.current = null;
      hasPositionedInitialRef.current = false;
      if (needsPrewarm) clearPrewarmedResources();
    };
  }, []);

  // Use full style swaps for reliable WebGL updates on iOS Safari.
  useEffect(() => {
    if (mapStyle) mapRef.current?.setStyle(mapStyle, { diff: false });
  }, [mapStyle]);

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

  return (
    <div
      ref={containerRef}
      className="fixed inset-0 h-full w-full"
      aria-label="Interactive IP location map"
    />
  );
}

export default MapCanvas;
