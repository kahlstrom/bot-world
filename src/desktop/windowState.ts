import { isRecord } from "../shared/isRecord.ts";

const DEFAULT_WINDOW_WIDTH = 1280;
const DEFAULT_WINDOW_HEIGHT = 840;
export const MIN_WINDOW_WIDTH = 640;
export const MIN_WINDOW_HEIGHT = 480;

const MIN_VISIBLE_OVERLAP_PX = 80;
const MIN_TITLE_BAR_VISIBLE_PX = 40;

interface WindowBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface DisplayWorkArea {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface PersistedWindowState {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly isMaximized: boolean;
}

interface ResolvedWindowState {
  readonly bounds: WindowBounds | null;
  readonly width: number;
  readonly height: number;
  readonly isMaximized: boolean;
}

function readFiniteInteger(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return null;
  }
  return Math.round(value);
}

/**
 * Parses persisted `window-state.json` content. Returns `null` when the JSON
 * is malformed, missing fields, or has dimensions smaller than the minimum window size.
 */
export function parseWindowState(rawText: string): PersistedWindowState | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) {
    return null;
  }

  const x = readFiniteInteger(parsed.x);
  const y = readFiniteInteger(parsed.y);
  const width = readFiniteInteger(parsed.width);
  const height = readFiniteInteger(parsed.height);
  const isMaximized = parsed.isMaximized;

  if (
    x === null ||
    y === null ||
    width === null ||
    height === null ||
    typeof isMaximized !== "boolean"
  ) {
    return null;
  }

  if (width < MIN_WINDOW_WIDTH || height < MIN_WINDOW_HEIGHT) {
    return null;
  }

  return { x, y, width, height, isMaximized };
}

/** Serializes window state to pretty JSON for `userData/window-state.json`. */
export function serializeWindowState(state: PersistedWindowState): string {
  return `${JSON.stringify(
    {
      x: Math.round(state.x),
      y: Math.round(state.y),
      width: Math.round(state.width),
      height: Math.round(state.height),
      isMaximized: state.isMaximized,
    },
    null,
    2,
  )}\n`;
}

function isBoundsVisibleOnDisplay(bounds: WindowBounds, area: DisplayWorkArea): boolean {
  if (area.width <= 0 || area.height <= 0) {
    return false;
  }

  const overlapX = Math.min(bounds.x + bounds.width, area.x + area.width) - Math.max(bounds.x, area.x);
  const overlapY = Math.min(bounds.y + bounds.height, area.y + area.height) - Math.max(bounds.y, area.y);
  const requiredOverlapX = Math.min(MIN_VISIBLE_OVERLAP_PX, area.width, bounds.width);
  const requiredOverlapY = Math.min(MIN_VISIBLE_OVERLAP_PX, area.height, bounds.height);
  const titleBarLimitY = area.y + area.height - Math.min(MIN_TITLE_BAR_VISIBLE_PX, area.height);
  const titleBarReachable = bounds.y >= area.y && bounds.y <= titleBarLimitY;

  return overlapX >= requiredOverlapX && overlapY >= requiredOverlapY && titleBarReachable;
}

function isBoundsVisibleOnDisplays(
  bounds: WindowBounds,
  displays: readonly DisplayWorkArea[],
): boolean {
  if (
    !Number.isFinite(bounds.x) ||
    !Number.isFinite(bounds.y) ||
    !Number.isFinite(bounds.width) ||
    !Number.isFinite(bounds.height) ||
    bounds.width < MIN_WINDOW_WIDTH ||
    bounds.height < MIN_WINDOW_HEIGHT
  ) {
    return false;
  }
  return displays.some((area) => isBoundsVisibleOnDisplay(bounds, area));
}

function centeredDefaultBounds(primaryWorkArea: DisplayWorkArea): WindowBounds {
  const width = Math.max(1, Math.round(Math.min(DEFAULT_WINDOW_WIDTH, primaryWorkArea.width)));
  const height = Math.max(1, Math.round(Math.min(DEFAULT_WINDOW_HEIGHT, primaryWorkArea.height)));
  const x = Math.round(primaryWorkArea.x + (primaryWorkArea.width - width) / 2);
  const y = Math.round(primaryWorkArea.y + (primaryWorkArea.height - height) / 2);
  return { x, y, width, height };
}

/**
 * Chooses the initial window bounds and maximized state.
 * Restores `saved` when it is valid and sufficiently visible on at least one
 * display work area; otherwise falls back to a centered default on the primary display.
 */
export function resolveInitialWindowState(
  saved: PersistedWindowState | null,
  displays: readonly DisplayWorkArea[],
  primaryWorkArea: DisplayWorkArea | null,
): ResolvedWindowState {
  if (saved !== null && isBoundsVisibleOnDisplays(saved, displays)) {
    return {
      bounds: {
        x: saved.x,
        y: saved.y,
        width: saved.width,
        height: saved.height,
      },
      width: saved.width,
      height: saved.height,
      isMaximized: saved.isMaximized,
    };
  }

  if (primaryWorkArea !== null && primaryWorkArea.width > 0 && primaryWorkArea.height > 0) {
    const fallback = centeredDefaultBounds(primaryWorkArea);
    return {
      bounds: fallback,
      width: fallback.width,
      height: fallback.height,
      isMaximized: false,
    };
  }

  return {
    bounds: null,
    width: DEFAULT_WINDOW_WIDTH,
    height: DEFAULT_WINDOW_HEIGHT,
    isMaximized: false,
  };
}
