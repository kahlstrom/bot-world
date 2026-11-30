/** Discrete or fractional isometric tile coordinates. */
export interface TileCoord {
  readonly x: number;
  readonly y: number;
}

/** 2D pixel coordinates in screen / canvas space. */
export interface ScreenPoint {
  readonly x: number;
  readonly y: number;
}

/** Static 2:1 diamond isometric camera projection parameters. */
export interface GridProjection {
  readonly tileWidth: number;
  readonly tileHeight: number;
  readonly originX: number;
  readonly originY: number;
}

const BASE_TILE_WIDTH = 64;
const DEFAULT_TILE_HEIGHT = 32;
const MIN_FITTED_TILE_HEIGHT = 12;
const MAX_FITTED_TILE_HEIGHT = 64;
const VIEWPORT_EDGE_PADDING_PX = 32;

/** Computes the edge margin (in screen px) used by camera pan clamps and overflow framing. */
export function computeViewportEdgePadding(viewportSpan: number): number {
  return Math.min(VIEWPORT_EDGE_PADDING_PX, Math.max(0, viewportSpan * 0.2));
}

const DEFAULT_GRID_PROJECTION: GridProjection = {
  tileWidth: BASE_TILE_WIDTH,
  tileHeight: DEFAULT_TILE_HEIGHT,
  originX: 0,
  originY: 0,
};

/** Uniform world scale factor (`projection.tileWidth / 64`) shared by floors, walls, props, and avatars. */
export function worldScaleForProjection(projection: GridProjection): number {
  return projection.tileWidth / BASE_TILE_WIDTH;
}

/**
 * Projects a tile coordinate onto 2:1 diamond screen space using a static camera.
 * Moving +1 in x shifts (+tileWidth/2, +tileHeight/2); +1 in y shifts (-tileWidth/2, +tileHeight/2).
 */
export function tileToScreen(
  tile: TileCoord,
  projection: GridProjection = DEFAULT_GRID_PROJECTION,
): ScreenPoint {
  const halfW = projection.tileWidth / 2;
  const halfH = projection.tileHeight / 2;
  return {
    x: projection.originX + (tile.x - tile.y) * halfW,
    y: projection.originY + (tile.x + tile.y) * halfH,
  };
}

/**
 * Inverts a screen coordinate back into tile space for the same static camera projection.
 */
export function screenToTile(
  point: ScreenPoint,
  projection: GridProjection = DEFAULT_GRID_PROJECTION,
): TileCoord {
  const halfW = projection.tileWidth / 2;
  const halfH = projection.tileHeight / 2;
  const dx = (point.x - projection.originX) / halfW;
  const dy = (point.y - projection.originY) / halfH;
  return {
    x: (dx + dy) / 2,
    y: (dy - dx) / 2,
  };
}

/** Canonical string key for a discrete tile coordinate. */
export function tileKey(tile: TileCoord): string {
  return `${tile.x},${tile.y}`;
}

/** Painter's-order depth key for back-to-front sorting on a diamond grid. */
export function tileDepth(tile: TileCoord): number {
  return tile.x + tile.y;
}

/** Two-part painter's-order depth sort key: primary `cx + cy`, tie-breaker `cy - cx` (larger draws later). */
export interface DepthSortKey {
  readonly primary: number;
  readonly tie: number;
}

/** Scene element whose depth sort key is computed in tile space. */
type DepthSubject =
  | { readonly kind: "avatar"; readonly tile: TileCoord }
  | { readonly kind: "chair"; readonly tile: TileCoord }
  | { readonly kind: "parcel"; readonly tile: TileCoord; readonly onCounter?: boolean }
  | {
      readonly kind: "footprint";
      readonly origin: TileCoord;
      readonly width: number;
      readonly height: number;
    }
  | { readonly kind: "wall"; readonly tile: TileCoord; readonly edge: "north" | "west" };

/**
 * Pure depth sort key for walls, props, chairs, parcels, and avatars in one sorted scene:
 * - footprint centre `(cx, cy)` -> `primary = cx + cy`, `tie = cy - cx`
 * - avatar at discrete or fractional `(x, y)` -> `primary = x + y`, `tie = y - x`
 * - parcel on counter `(x, y)` -> `primary = x + y + 0.05` (draws atop the counter, behind front tiles)
 * - parcel in travel/delivered `(x, y)` -> `primary = x + y - 0.05` (above chairs/walls, behind same-tile avatar)
 * - chair on seat tile `(x, y)` -> `primary = x + y - 0.25`, `tie = y - x`
 * - wall on north or west edge of `(x, y)` -> `primary = x + y - 0.5`, `tie = cy - cx`
 */
export function depthSortKey(subject: DepthSubject): DepthSortKey {
  switch (subject.kind) {
    case "avatar":
      return {
        primary: subject.tile.x + subject.tile.y,
        tie: subject.tile.y - subject.tile.x,
      };
    case "chair":
      return {
        primary: subject.tile.x + subject.tile.y - 0.25,
        tie: subject.tile.y - subject.tile.x,
      };
    case "parcel": {
      const offset = subject.onCounter ? 0.05 : -0.05;
      return {
        primary: subject.tile.x + subject.tile.y + offset,
        tie: subject.tile.y - subject.tile.x,
      };
    }
    case "footprint": {
      const cx = subject.origin.x + (subject.width - 1) / 2;
      const cy = subject.origin.y + (subject.height - 1) / 2;
      return {
        primary: cx + cy,
        tie: cy - cx,
      };
    }
    case "wall": {
      const cx = subject.edge === "west" ? subject.tile.x - 0.5 : subject.tile.x;
      const cy = subject.edge === "north" ? subject.tile.y - 0.5 : subject.tile.y;
      return {
        primary: cx + cy,
        tie: cy - cx,
      };
    }
    default: {
      const unreachable: never = subject;
      throw new Error(`Unhandled depth subject: ${String(unreachable)}`);
    }
  }
}

/** Back-to-front comparator for `DepthSortKey` (smaller draws earlier; ties break by `cy - cx`). */
export function compareDepthSortKeys(a: DepthSortKey, b: DepthSortKey): number {
  return a.primary - b.primary || a.tie - b.tie;
}

/** Returns the four diamond corners (top, right, bottom, left) of a tile in screen space. */
export function tileDiamondPoints(
  tile: TileCoord,
  projection: GridProjection = DEFAULT_GRID_PROJECTION,
): readonly [ScreenPoint, ScreenPoint, ScreenPoint, ScreenPoint] {
  const center = tileToScreen(tile, projection);
  const halfW = projection.tileWidth / 2;
  const halfH = projection.tileHeight / 2;
  return [
    { x: center.x, y: center.y - halfH },
    { x: center.x + halfW, y: center.y },
    { x: center.x, y: center.y + halfH },
    { x: center.x - halfW, y: center.y },
  ];
}

/**
 * Computes a 2:1 diamond projection fitting a `cols x rows` grid inside a viewport
 * with padding, capped at a readable 12 px minimum tile height. When the map exceeds
 * the viewport at that minimum scale, the initial view frames the top of the map
 * (the civic core) so pan controls can explore the full residential district.
 */
export function fitGridProjection(
  cols: number,
  rows: number,
  viewportWidth: number,
  viewportHeight: number,
  padding = 48,
): GridProjection {
  const span = Math.max(1, cols + rows);
  const availW = Math.max(64, viewportWidth - padding * 2);
  const availH = Math.max(64, viewportHeight - padding * 2);

  // For a 2:1 diamond, grid width = span * tileHeight and grid height = span * (tileHeight / 2).
  const rawTileHeight = Math.floor(Math.min(availW / span, (2 * availH) / span));
  const tileHeight = Math.max(
    MIN_FITTED_TILE_HEIGHT,
    Math.min(MAX_FITTED_TILE_HEIGHT, rawTileHeight),
  );
  const tileWidth = tileHeight * 2;

  const halfW = tileWidth / 2;
  const halfH = tileHeight / 2;
  const mapWidth = span * halfW;
  const mapHeight = span * halfH;
  const edgePadX = computeViewportEdgePadding(viewportWidth);
  const edgePadY = computeViewportEdgePadding(viewportHeight);

  let originX = viewportWidth / 2 - ((cols - rows) * halfW) / 2;
  if (mapWidth > viewportWidth) {
    if (rows > cols) {
      // Tall residential maps extend down-left; frame the top-right civic core inside the right edge.
      originX = viewportWidth - edgePadX - cols * halfW;
    } else if (cols > rows) {
      originX = edgePadX + rows * halfW;
    }
  }

  let originY = viewportHeight / 2 - ((cols + rows - 2) * halfH) / 2;
  if (mapHeight > viewportHeight - edgePadY * 2) {
    // Frame the top of the map (civic core) when the map is taller than the padded viewport at minimum scale.
    originY = edgePadY + halfH;
  }

  return { tileWidth, tileHeight, originX, originY };
}
