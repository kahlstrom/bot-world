import {
  computeViewportEdgePadding,
  screenToTile as projectionScreenToTile,
  tileToScreen,
  type GridProjection,
  type ScreenPoint,
  type TileCoord,
} from "./grid.ts";
import type { CardinalDirection } from "./rooms.ts";

/** Interactive 2D camera state applied on top of the fitted base projection. */
export interface CameraState {
  readonly zoom: number;
  readonly panX: number;
  readonly panY: number;
}

/** Viewport dimensions in CSS pixels. */
export interface ViewportSize {
  readonly width: number;
  readonly height: number;
}

/** Computes the map viewport above a bottom footer bar, clamped to at least 1x1 px. */
export function computeMapViewport(
  windowWidth: number,
  windowHeight: number,
  footerHeight: number,
): ViewportSize {
  const safeWidth = Number.isFinite(windowWidth) ? Math.max(1, windowWidth) : 1;
  const safeHeight = Number.isFinite(windowHeight) ? Math.max(1, windowHeight) : 1;
  const safeFooter = Number.isFinite(footerHeight) ? Math.max(0, footerHeight) : 0;
  return {
    width: safeWidth,
    height: Math.max(1, safeHeight - safeFooter),
  };
}

/** Axis-aligned map bounding box in base-projection world space. */
export interface WorldBounds {
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
}

/** Inputs for rebasing camera pan/zoom across a viewport resize. */
interface ResizeCameraOptions {
  readonly camera: CameraState;
  readonly previousBaseProjection: GridProjection;
  readonly nextBaseProjection: GridProjection;
  readonly previousViewport: ViewportSize;
  readonly nextViewport: ViewportSize;
  readonly nextBounds: WorldBounds;
}

const MIN_FIT_CAMERA_ZOOM = 0.05;
const MAX_CAMERA_ZOOM = 3;
const WHEEL_DELTA_CLAMP = 300;
const WHEEL_ZOOM_SENSITIVITY = 0.0015;
const PINCH_DELTA_CLAMP = 100;
const PINCH_ZOOM_SENSITIVITY = 0.01;
const CAMERA_EPSILON = 1e-6;

/** Pointer travel in screen pixels before a press becomes a drag pan rather than a tap. */
export const DRAG_THRESHOLD_PX = 5;

/** Default fitted camera (1x zoom, zero pan). */
export const DEFAULT_CAMERA_STATE: CameraState = {
  zoom: 1,
  panX: 0,
  panY: 0,
};

/** Clamps a camera zoom factor to `[min, max]`, falling back to `1` for non-finite values. */
export function clampZoom(
  zoom: number,
  min: number,
  max: number = MAX_CAMERA_ZOOM,
): number {
  if (!Number.isFinite(zoom)) {
    return 1;
  }
  return Math.min(max, Math.max(min, zoom));
}

/** Maps a point from base-projection world space into screen space under `camera`. */
export function worldToScreen(point: ScreenPoint, camera: CameraState): ScreenPoint {
  return {
    x: point.x * camera.zoom + camera.panX,
    y: point.y * camera.zoom + camera.panY,
  };
}

/** Inverts a screen-space point back into base-projection world space under `camera`. */
export function screenToWorld(point: ScreenPoint, camera: CameraState): ScreenPoint {
  const safeZoom = Number.isFinite(camera.zoom) && camera.zoom > 0 ? camera.zoom : 1;
  return {
    x: (point.x - camera.panX) / safeZoom,
    y: (point.y - camera.panY) / safeZoom,
  };
}

/** Composes a fitted base `GridProjection` with `camera` into an effective screen-space projection. */
export function applyCameraToProjection(
  base: GridProjection,
  camera: CameraState,
): GridProjection {
  return {
    tileWidth: base.tileWidth * camera.zoom,
    tileHeight: base.tileHeight * camera.zoom,
    originX: base.originX * camera.zoom + camera.panX,
    originY: base.originY * camera.zoom + camera.panY,
  };
}

/**
 * Converts a screen-space point into fractional tile coordinates under `baseProjection` and `camera`.
 */
export function screenToTile(
  point: ScreenPoint,
  baseProjection: GridProjection,
  camera: CameraState,
): TileCoord {
  return projectionScreenToTile(point, applyCameraToProjection(baseProjection, camera));
}

/** Picked discrete tile together with its nearest cardinal edge under the pointer. */
export interface PickedTileEdge {
  readonly tile: TileCoord;
  readonly edge: CardinalDirection;
}

/**
 * Picks the discrete integer tile and nearest cardinal edge (`north`, `south`, `east`, `west`)
 * containing `point` in screen space under `baseProjection` and `camera`.
 * Returns `null` if `point` is non-finite or falls outside `bounds` (when provided).
 */
export function pickTileEdgeAtScreen(
  point: ScreenPoint,
  baseProjection: GridProjection,
  camera: CameraState,
  bounds?: { readonly cols: number; readonly rows: number },
): PickedTileEdge | null {
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) {
    return null;
  }
  const fractional = screenToTile(point, baseProjection, camera);
  if (!Number.isFinite(fractional.x) || !Number.isFinite(fractional.y)) {
    return null;
  }
  const x = Math.floor(fractional.x + 0.5);
  const y = Math.floor(fractional.y + 0.5);
  if (bounds !== undefined && (x < 0 || x >= bounds.cols || y < 0 || y >= bounds.rows)) {
    return null;
  }
  const fx = fractional.x - x;
  const fy = fractional.y - y;
  const edge: CardinalDirection =
    Math.abs(fy) >= Math.abs(fx) ? (fy < 0 ? "north" : "south") : fx < 0 ? "west" : "east";
  return { tile: { x, y }, edge };
}

/**
 * Picks the discrete integer tile containing `point` in screen space under `baseProjection` and `camera`.
 * Returns `null` if `point` is non-finite or falls outside `bounds` (when provided).
 */
export function pickTileAtScreen(
  point: ScreenPoint,
  baseProjection: GridProjection,
  camera: CameraState,
  bounds?: { readonly cols: number; readonly rows: number },
): TileCoord | null {
  return pickTileEdgeAtScreen(point, baseProjection, camera, bounds)?.tile ?? null;
}

/** Computes the exact screen-aligned diamond bounding box of a `cols x rows` grid in base-projection world space. */
export function computeGridWorldBounds(
  cols: number,
  rows: number,
  baseProjection: GridProjection,
): WorldBounds {
  const safeCols = Math.max(1, cols);
  const safeRows = Math.max(1, rows);
  const halfW = baseProjection.tileWidth / 2;
  const halfH = baseProjection.tileHeight / 2;
  const top = tileToScreen({ x: 0, y: 0 }, baseProjection);
  const bottom = tileToScreen({ x: safeCols - 1, y: safeRows - 1 }, baseProjection);
  const left = tileToScreen({ x: 0, y: safeRows - 1 }, baseProjection);
  const right = tileToScreen({ x: safeCols - 1, y: 0 }, baseProjection);

  return {
    minX: left.x - halfW,
    maxX: right.x + halfW,
    minY: top.y - halfH,
    maxY: bottom.y + halfH,
  };
}

/**
 * Computes the minimum allowed camera zoom for `bounds` in `viewport`:
 * `1` when the map already fits at default zoom, or down to the whole-map fit
 * zoom so large generated maps zoom out to fit the entire town without shrinking past fit.
 */
function computeMinCameraZoom(bounds: WorldBounds, viewport: ViewportSize): number {
  const padX = computeViewportEdgePadding(viewport.width);
  const padY = computeViewportEdgePadding(viewport.height);
  const availW = Math.max(1, viewport.width - padX * 2);
  const availH = Math.max(1, viewport.height - padY * 2);
  const worldW = Math.max(1, bounds.maxX - bounds.minX);
  const worldH = Math.max(1, bounds.maxY - bounds.minY);
  const fitZoom = Math.min(availW / worldW, availH / worldH);
  return Math.max(MIN_FIT_CAMERA_ZOOM, Math.min(1, fitZoom));
}

function clampAxisPan(
  pan: number,
  minWorld: number,
  maxWorld: number,
  zoom: number,
  viewportSpan: number,
): number {
  const safePan = Number.isFinite(pan) ? pan : 0;
  const pad = computeViewportEdgePadding(viewportSpan);
  const limitA = viewportSpan - pad - maxWorld * zoom;
  const limitB = pad - minWorld * zoom;
  const minPan = Math.min(limitA, limitB);
  const maxPan = Math.max(limitA, limitB);
  return Math.min(maxPan, Math.max(minPan, safePan));
}

/**
 * Clamps `camera.zoom` and `camera.panX`/`panY` so the map stays on screen:
 * when smaller than the padded viewport it remains wholly inside the viewport,
 * and when larger than the viewport it can be panned to every edge without leaving it.
 */
export function clampCameraPan(
  camera: CameraState,
  bounds: WorldBounds,
  viewport: ViewportSize,
): CameraState {
  const minZoom = computeMinCameraZoom(bounds, viewport);
  const zoom = clampZoom(camera.zoom, minZoom);
  const panX = clampAxisPan(camera.panX, bounds.minX, bounds.maxX, zoom, viewport.width);
  const panY = clampAxisPan(camera.panY, bounds.minY, bounds.maxY, zoom, viewport.height);
  return { zoom, panX, panY };
}

/**
 * Zooms `camera` by multiplicative `factor` while keeping `anchorScreen` pinned
 * to the same underlying world point, then clamps zoom (down to whole-map fit) and pan.
 */
export function zoomCameraAtPoint(
  camera: CameraState,
  factor: number,
  anchorScreen: ScreenPoint,
  bounds: WorldBounds,
  viewport: ViewportSize,
): CameraState {
  if (!Number.isFinite(factor) || factor <= 0) {
    return clampCameraPan(camera, bounds, viewport);
  }
  const minZoom = computeMinCameraZoom(bounds, viewport);
  const nextZoom = clampZoom(camera.zoom * factor, minZoom);
  if (Math.abs(nextZoom - camera.zoom) <= CAMERA_EPSILON) {
    return clampCameraPan(camera, bounds, viewport);
  }
  const worldAnchor = screenToWorld(anchorScreen, camera);
  return clampCameraPan(
    {
      zoom: nextZoom,
      panX: anchorScreen.x - worldAnchor.x * nextZoom,
      panY: anchorScreen.y - worldAnchor.y * nextZoom,
    },
    bounds,
    viewport,
  );
}

/** Translates `camera` by `(deltaX, deltaY)` screen pixels and clamps pan to keep the map on screen. */
export function panCameraBy(
  camera: CameraState,
  deltaX: number,
  deltaY: number,
  bounds: WorldBounds,
  viewport: ViewportSize,
): CameraState {
  const dx = Number.isFinite(deltaX) ? deltaX : 0;
  const dy = Number.isFinite(deltaY) ? deltaY : 0;
  return clampCameraPan(
    {
      zoom: camera.zoom,
      panX: camera.panX + dx,
      panY: camera.panY + dy,
    },
    bounds,
    viewport,
  );
}

/**
 * Converts a browser `WheelEvent.deltaY` (positive zooms out, negative zooms in) into a smooth
 * zoom factor. Trackpad pinch gestures (`ctrlKey: true`) use higher sensitivity for their smaller deltas.
 */
export function wheelZoomFactor(deltaY: number, ctrlKey = false): number {
  if (!Number.isFinite(deltaY) || deltaY === 0) {
    return 1;
  }
  const deltaClamp = ctrlKey ? PINCH_DELTA_CLAMP : WHEEL_DELTA_CLAMP;
  const sensitivity = ctrlKey ? PINCH_ZOOM_SENSITIVITY : WHEEL_ZOOM_SENSITIVITY;
  const clampedDelta = Math.min(deltaClamp, Math.max(-deltaClamp, deltaY));
  return Math.exp(-clampedDelta * sensitivity);
}

/** Returns true when two `CameraState` values are equal within floating-point tolerance. */
export function camerasEqual(a: CameraState, b: CameraState): boolean {
  return (
    Math.abs(a.zoom - b.zoom) <= CAMERA_EPSILON &&
    Math.abs(a.panX - b.panX) <= CAMERA_EPSILON &&
    Math.abs(a.panY - b.panY) <= CAMERA_EPSILON
  );
}

/**
 * Preserves the user's relative zoom and centered tile across a viewport resize,
 * keeping the default fitted view exact at `(zoom = 1, pan = 0)` and clamping pan
 * to the resized viewport.
 */
export function rebaseCameraOnResize(options: ResizeCameraOptions): CameraState {
  const {
    camera,
    previousBaseProjection,
    nextBaseProjection,
    previousViewport,
    nextViewport,
    nextBounds,
  } = options;

  if (camerasEqual(camera, DEFAULT_CAMERA_STATE)) {
    return DEFAULT_CAMERA_STATE;
  }

  const centerTile = screenToTile(
    { x: previousViewport.width / 2, y: previousViewport.height / 2 },
    previousBaseProjection,
    camera,
  );
  const nextZoom = clampZoom(camera.zoom, computeMinCameraZoom(nextBounds, nextViewport));
  const nextWorldCenter = tileToScreen(centerTile, nextBaseProjection);

  return clampCameraPan(
    {
      zoom: nextZoom,
      panX: nextViewport.width / 2 - nextWorldCenter.x * nextZoom,
      panY: nextViewport.height / 2 - nextWorldCenter.y * nextZoom,
    },
    nextBounds,
    nextViewport,
  );
}
