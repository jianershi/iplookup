export const TILE_SIZE = 256;
export const DEFAULT_ZOOM = 12;

function clampLat(lat: number): number {
  return Math.max(-85.05112878, Math.min(85.05112878, lat));
}

/**
 * Returns the Web Mercator slippy-map tile coordinates containing (lat, lon) at zoom `z`.
 * Used by the Worker to emit `<link rel="preload">` hints for the initial center vector tile.
 */
export function latLonToTile(lat: number, lon: number, z: number): { x: number; y: number } {
  const maxTiles = Math.pow(2, z);
  const scale = TILE_SIZE * maxTiles;
  const clamped = clampLat(lat);
  const sin = Math.sin((clamped * Math.PI) / 180);
  const x = ((lon + 180) / 360) * scale;
  const y = (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * scale;
  return {
    x: Math.max(0, Math.min(maxTiles - 1, Math.floor(x / TILE_SIZE))),
    y: Math.max(0, Math.min(maxTiles - 1, Math.floor(y / TILE_SIZE))),
  };
}
