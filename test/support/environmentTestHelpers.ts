import { Container, Ticker } from "pixi.js";
import type { WorldBot, WorldSnapshot } from "../../src/server/server.ts";
import { defaultAppearanceForBotId } from "../../src/shared/avatar.ts";
import {
  compareDepthSortKeys,
  depthSortKey,
  type DepthSortKey,
  type TileCoord,
} from "../../src/world/grid.ts";
import { DEFAULT_TOWN_MAP, type TownMap } from "../../src/world/townMap.ts";

/** Builds a synthetic `WorldBot` fixture with sensible defaults. */
export function makeTestBot(
  overrides: Partial<WorldBot> & { readonly id: string; readonly name: string },
): WorldBot {
  return {
    avatar: { color: null, shape: null, version: null, photoKey: null },
    appearance: defaultAppearanceForBotId(overrides.id),
    state: "idle",
    since: 1_700_000_000_000,
    lastActivityAt: 1_700_000_000_000,
    peers: [],
    activity: null,
    activitySince: null,
    rosterOnly: false,
    ...overrides,
  };
}

/** Builds a non-stale `WorldSnapshot` fixture from a list of bots. */
export function makeTestSnapshot(
  bots: readonly WorldBot[],
  generatedAt = 1_700_000_000_000,
): WorldSnapshot {
  return {
    generatedAt,
    feedStale: false,
    error: null,
    bots,
    packages: [],
  };
}

/** Creates a manually driven Pixi `Ticker` for deterministic animation tests. */
export function createManualTicker(): {
  readonly ticker: Ticker;
  readonly advance: (totalMs: number, stepMs?: number) => void;
} {
  const ticker = new Ticker();
  ticker.autoStart = false;
  let now = 1_000;
  ticker.update(now);

  const advance = (totalMs: number, stepMs = 50): void => {
    let remaining = totalMs;
    while (remaining > 0) {
      const chunk = Math.min(stepMs, remaining);
      now += chunk;
      ticker.update(now);
      remaining -= chunk;
    }
  };
  return { ticker, advance };
}

/** Recomputes the expected painter's-order depth key for any static town scene label. */
export function depthKeyForStaticLabel(label: string, townMap: TownMap = DEFAULT_TOWN_MAP): DepthSortKey {
  if (
    label.startsWith("wall:") ||
    label.startsWith("partition:") ||
    label.startsWith("doorway:") ||
    label.startsWith("link:")
  ) {
    const parts = label.split(":");
    const edge = parts[2];
    const coordParts = (parts[3] ?? "").split(",");
    const x = Number(coordParts[0]);
    const y = Number(coordParts[1]);
    if ((edge === "north" || edge === "west") && Number.isFinite(x) && Number.isFinite(y)) {
      return depthSortKey({ kind: "wall", tile: { x, y }, edge });
    }
  }
  if (label.startsWith("prop:")) {
    const propId = label.slice("prop:".length);
    const item = townMap.furniture.find((f) => f.id === propId);
    if (item !== undefined) {
      return depthSortKey({
        kind: "footprint",
        origin: item.origin,
        width: item.footprint.width,
        height: item.footprint.height,
      });
    }
  }
  if (label.startsWith("chair:") || label.startsWith("bench:")) {
    const slotId = label.slice(label.indexOf(":") + 1);
    const slot = townMap.slots.find((s) => s.id === slotId);
    if (slot !== undefined) {
      return depthSortKey({ kind: "chair", tile: slot.tile });
    }
  }
  throw new Error(`Unknown static scene label: ${label}`);
}

/** Checks that every child in `sceneLayer` is ordered monotonically by `compareDepthSortKeys`. */
export function isSceneDepthSorted(
  sceneLayer: Container,
  botTileById: ReadonlyMap<string, TileCoord>,
  parcelById?: ReadonlyMap<string, { readonly tile: TileCoord; readonly onCounter: boolean }>,
  townMap: TownMap = DEFAULT_TOWN_MAP,
): boolean {
  const keys = sceneLayer.children.map((child) => {
    if (child.label.startsWith("bot:")) {
      const id = child.label.slice("bot:".length);
      const tile = botTileById.get(id);
      if (tile === undefined) {
        throw new Error(`Missing marker tile for ${id}`);
      }
      return depthSortKey({ kind: "avatar", tile });
    }
    if (child.label.startsWith("parcel:")) {
      const id = child.label.slice("parcel:".length);
      const parcel = parcelById?.get(id);
      if (parcel === undefined) {
        throw new Error(`Missing parcel state for ${id}`);
      }
      return depthSortKey({ kind: "parcel", tile: parcel.tile, onCounter: parcel.onCounter });
    }
    return depthKeyForStaticLabel(child.label, townMap);
  });

  for (let i = 1; i < keys.length; i += 1) {
    const prev = keys[i - 1];
    const curr = keys[i];
    if (prev !== undefined && curr !== undefined && compareDepthSortKeys(prev, curr) > 0) {
      return false;
    }
  }
  return true;
}
