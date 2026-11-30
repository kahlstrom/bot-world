import { describe, expect, it } from "vitest";
import {
  compareDepthSortKeys,
  depthSortKey,
  fitGridProjection,
  screenToTile,
  tileDepth,
  tileDiamondPoints,
  tileKey,
  tileToScreen,
  type GridProjection,
  type TileCoord,
} from "./grid.ts";

describe("isometric 2:1 diamond grid projection", () => {
  const defaultProjection: GridProjection = {
    tileWidth: 64,
    tileHeight: 32,
    originX: 0,
    originY: 0,
  };

  const projections: readonly { readonly name: string; readonly projection: GridProjection }[] = [
    { name: "default origin", projection: defaultProjection },
    {
      name: "offset static camera",
      projection: { tileWidth: 48, tileHeight: 24, originX: 420, originY: 135 },
    },
    {
      name: "large tiles with negative origin",
      projection: { tileWidth: 80, tileHeight: 40, originX: -50, originY: 90 },
    },
  ];

  const sampleTiles: readonly TileCoord[] = [
    { x: 0, y: 0 },
    { x: 1, y: 0 },
    { x: 0, y: 1 },
    { x: 5, y: 3 },
    { x: 12, y: 11 },
    { x: -2, y: 4 },
    { x: 3.5, y: 2.25 },
  ];

  it.each(projections)("round-trips tile -> screen -> tile ($name)", ({ projection }) => {
    for (const tile of sampleTiles) {
      const screen = tileToScreen(tile, projection);
      const back = screenToTile(screen, projection);
      expect(back.x).toBeCloseTo(tile.x, 10);
      expect(back.y).toBeCloseTo(tile.y, 10);
    }
  });

  it.each(projections)("round-trips screen -> tile -> screen ($name)", ({ projection }) => {
    const screenPoints = [
      { x: 0, y: 0 },
      { x: 128, y: 64 },
      { x: 512.5, y: 277.25 },
      { x: -120, y: 310 },
    ];
    for (const point of screenPoints) {
      const tile = screenToTile(point, projection);
      const back = tileToScreen(tile, projection);
      expect(back.x).toBeCloseTo(point.x, 10);
      expect(back.y).toBeCloseTo(point.y, 10);
    }
  });

  it("uses 2:1 diamond step geometry", () => {
    const p = defaultProjection;
    expect(p.tileWidth / p.tileHeight).toBe(2);

    const origin = tileToScreen({ x: 0, y: 0 });
    const stepX = tileToScreen({ x: 1, y: 0 });
    const stepY = tileToScreen({ x: 0, y: 1 });

    expect(stepX.x - origin.x).toBe(p.tileWidth / 2);
    expect(stepX.y - origin.y).toBe(p.tileHeight / 2);
    expect(stepY.x - origin.x).toBe(-p.tileWidth / 2);
    expect(stepY.y - origin.y).toBe(p.tileHeight / 2);
  });

  it("computes depth as x + y matching vertical screen order", () => {
    expect(tileDepth({ x: 0, y: 0 })).toBe(0);
    expect(tileDepth({ x: 4, y: 2 })).toBe(6);
    expect(tileDepth({ x: 2, y: 4 })).toBe(6);
    expect(tileDepth({ x: 5, y: 4 })).toBe(9);

    const back = { x: 2, y: 1 };
    const front = { x: 3, y: 2 };
    expect(tileDepth(back)).toBeLessThan(tileDepth(front));
    expect(tileToScreen(back).y).toBeLessThan(tileToScreen(front).y);
  });

  it("builds touching 2:1 diamond corners for adjacent tiles", () => {
    const [, rightA, bottomA] = tileDiamondPoints({ x: 2, y: 3 });
    const [topB, , , leftB] = tileDiamondPoints({ x: 3, y: 3 });
    expect(topB).toEqual(rightA);
    expect(leftB).toEqual(bottomA);
  });

  function assertFittedGridBounds(
    cols: number,
    rows: number,
    width: number,
    height: number,
    padding: number,
    proj: GridProjection,
  ): void {
    expect(proj.tileWidth).toBe(proj.tileHeight * 2);

    const [topCorner] = tileDiamondPoints({ x: 0, y: 0 }, proj);
    const [, rightCorner] = tileDiamondPoints({ x: cols - 1, y: 0 }, proj);
    const [, , bottomCorner] = tileDiamondPoints({ x: cols - 1, y: rows - 1 }, proj);
    const [, , , leftCorner] = tileDiamondPoints({ x: 0, y: rows - 1 }, proj);

    expect((leftCorner.x + rightCorner.x) / 2).toBeCloseTo(width / 2, 6);
    expect((topCorner.y + bottomCorner.y) / 2).toBeCloseTo(height / 2, 6);
    expect(leftCorner.x).toBeGreaterThanOrEqual(padding);
    expect(rightCorner.x).toBeLessThanOrEqual(width - padding);
    expect(topCorner.y).toBeGreaterThanOrEqual(padding);
    expect(bottomCorner.y).toBeLessThanOrEqual(height - padding);
  }

  it("fits and centers a grid inside a viewport with a 2:1 ratio", () => {
    const proj = fitGridProjection(14, 14, 1000, 700, 40);
    assertFittedGridBounds(14, 14, 1000, 700, 40, proj);
  });

  it("scales tiles above the 32px default in a 1440x900 viewport without cropping, and caps huge viewports", () => {
    const proj = fitGridProjection(14, 14, 1440, 900);
    expect(proj.tileHeight).toBeGreaterThan(32);
    expect(proj.tileHeight).toBe(48);
    assertFittedGridBounds(14, 14, 1440, 900, 48, proj);

    const ultraWide = fitGridProjection(14, 14, 3200, 1800);
    expect(ultraWide.tileHeight).toBe(64);
    expect(ultraWide.tileWidth).toBe(128);
  });

  it("enforces a 12 px minimum tile height for 13- and 30-home maps while keeping the 8-home default view unchanged", () => {
    // 8-home town (29x48) fits inside both 1440x900 and 960x640, staying centered and unchanged.
    for (const [width, height, expectedTileHeight] of [
      [1440, 900, 17],
      [960, 640, 12],
    ] as const) {
      const proj = fitGridProjection(29, 48, width, height);
      expect(proj.tileHeight).toBe(expectedTileHeight);
      expect(proj.tileWidth).toBe(expectedTileHeight * 2);

      const [topCorner] = tileDiamondPoints({ x: 0, y: 0 }, proj);
      const [, rightCorner] = tileDiamondPoints({ x: 28, y: 0 }, proj);
      const [, , bottomCorner] = tileDiamondPoints({ x: 28, y: 47 }, proj);
      const [, , , leftCorner] = tileDiamondPoints({ x: 0, y: 47 }, proj);
      expect((leftCorner.x + rightCorner.x) / 2).toBeCloseTo(width / 2, 6);
      expect((topCorner.y + bottomCorner.y) / 2).toBeCloseTo(height / 2, 6);
      expect(leftCorner.x).toBeGreaterThanOrEqual(0);
      expect(rightCorner.x).toBeLessThanOrEqual(width);
      expect(topCorner.y).toBeGreaterThanOrEqual(0);
      expect(bottomCorner.y).toBeLessThanOrEqual(height);
    }

    // 13-home (29x68) and 30-home (29x118) maps stay readable at >= 12 px and frame the civic core (y0..y18).
    for (const [rows, width, height, expectedTileHeight] of [
      [68, 1440, 900, 13],
      [68, 960, 640, 12],
      [118, 1440, 900, 12],
      [118, 960, 640, 12],
    ] as const) {
      const proj = fitGridProjection(29, rows, width, height);
      expect(proj.tileHeight).toBe(expectedTileHeight);
      expect(proj.tileHeight).toBeGreaterThanOrEqual(12);
      expect(proj.tileWidth).toBe(expectedTileHeight * 2);

      for (const civicCorner of [
        { x: 0, y: 0 },
        { x: 28, y: 0 },
        { x: 0, y: 18 },
        { x: 28, y: 18 },
      ] as const) {
        for (const pt of tileDiamondPoints(civicCorner, proj)) {
          expect(pt.x).toBeGreaterThanOrEqual(0);
          expect(pt.x).toBeLessThanOrEqual(width);
          expect(pt.y).toBeGreaterThanOrEqual(0);
          expect(pt.y).toBeLessThanOrEqual(height);
        }
      }
    }
  });

  it("formats canonical tile keys", () => {
    expect(tileKey({ x: 0, y: 0 })).toBe("0,0");
    expect(tileKey({ x: 7, y: 12 })).toBe("7,12");
  });
});

describe("depthSortKey", () => {
  it("orders office chair behind seated avatar and desk (+x) in front of the avatar", () => {
    const chair = depthSortKey({ kind: "chair", tile: { x: 2, y: 2 } });
    const avatar = depthSortKey({ kind: "avatar", tile: { x: 2, y: 2 } });
    const desk = depthSortKey({
      kind: "footprint",
      origin: { x: 3, y: 2 },
      width: 1,
      height: 1,
    });
    const walkingInFront = depthSortKey({ kind: "avatar", tile: { x: 4, y: 2 } });

    expect(chair).toEqual({ primary: 3.75, tie: 0 });
    expect(avatar).toEqual({ primary: 4, tie: 0 });
    expect(desk).toEqual({ primary: 5, tie: -1 });
    expect(compareDepthSortKeys(chair, avatar)).toBeLessThan(0);
    expect(compareDepthSortKeys(avatar, desk)).toBeLessThan(0);
    expect(compareDepthSortKeys(desk, walkingInFront)).toBeLessThan(0);
  });

  it("orders a 1x2 bed in front of its bedside avatar and behind avatars at the foot of the bed", () => {
    // House local coordinates shifted to Home 1 at (1, 12): Bed A at (3, 12..13), bedside at (2, 13).
    const northWall = depthSortKey({ kind: "wall", tile: { x: 3, y: 12 }, edge: "north" });
    const bedsideAvatar = depthSortKey({ kind: "avatar", tile: { x: 2, y: 13 } });
    const bed = depthSortKey({
      kind: "footprint",
      origin: { x: 3, y: 12 },
      width: 1,
      height: 2,
    });
    const frontAvatar = depthSortKey({ kind: "avatar", tile: { x: 3, y: 14 } });

    // Bed centre is (3, 12.5) -> primary 15.5, tie 9.5.
    expect(bed).toEqual({ primary: 15.5, tie: 9.5 });
    expect(northWall.primary).toBe(14.5);
    expect(bedsideAvatar.primary).toBe(15);
    expect(compareDepthSortKeys(northWall, bedsideAvatar)).toBeLessThan(0);
    expect(compareDepthSortKeys(bedsideAvatar, bed)).toBeLessThan(0);
    expect(compareDepthSortKeys(bed, frontAvatar)).toBeLessThan(0);
  });

  it("orders a 2x2 fountain in front of avatars behind it and behind avatars in front of it", () => {
    const fountain = depthSortKey({
      kind: "footprint",
      origin: { x: 22, y: 4 },
      width: 2,
      height: 2,
    });
    // Fountain centre is (22.5, 4.5) -> primary 27, tie -18.
    expect(fountain).toEqual({ primary: 27, tie: -18 });

    const behindTiles: readonly TileCoord[] = [
      { x: 22, y: 3 },
      { x: 23, y: 3 },
      { x: 21, y: 4 },
      { x: 21, y: 5 },
    ];
    for (const tile of behindTiles) {
      expect(compareDepthSortKeys(depthSortKey({ kind: "avatar", tile }), fountain)).toBeLessThan(0);
    }

    const frontTiles: readonly TileCoord[] = [
      { x: 22, y: 6 },
      { x: 23, y: 6 },
      { x: 24, y: 4 },
      { x: 24, y: 5 },
    ];
    for (const tile of frontTiles) {
      expect(
        compareDepthSortKeys(fountain, depthSortKey({ kind: "avatar", tile })),
      ).toBeLessThan(0);
    }
  });

  it("places north and west back walls behind interior avatars and in front of exterior avatars behind them", () => {
    const northWall = depthSortKey({ kind: "wall", tile: { x: 5, y: 1 }, edge: "north" });
    const insideNorth = depthSortKey({ kind: "avatar", tile: { x: 5, y: 1 } });
    const chairInsideNorth = depthSortKey({ kind: "chair", tile: { x: 5, y: 1 } });
    const outsideNorth = depthSortKey({ kind: "avatar", tile: { x: 5, y: 0 } });

    expect(northWall.primary).toBe(5.5);
    expect(compareDepthSortKeys(outsideNorth, northWall)).toBeLessThan(0);
    expect(compareDepthSortKeys(northWall, chairInsideNorth)).toBeLessThan(0);
    expect(compareDepthSortKeys(northWall, insideNorth)).toBeLessThan(0);

    const westWall = depthSortKey({ kind: "wall", tile: { x: 1, y: 4 }, edge: "west" });
    const insideWest = depthSortKey({ kind: "avatar", tile: { x: 1, y: 4 } });
    const outsideWest = depthSortKey({ kind: "avatar", tile: { x: 0, y: 4 } });

    expect(westWall.primary).toBe(4.5);
    expect(compareDepthSortKeys(outsideWest, westWall)).toBeLessThan(0);
    expect(compareDepthSortKeys(westWall, insideWest)).toBeLessThan(0);
  });

  it("breaks equal primary depth ties by cy - cx (larger draws later) and supports fractional avatar coordinates", () => {
    const rightTile = depthSortKey({ kind: "avatar", tile: { x: 6, y: 2 } });
    const leftTile = depthSortKey({ kind: "avatar", tile: { x: 2, y: 6 } });

    expect(rightTile.primary).toBe(8);
    expect(leftTile.primary).toBe(8);
    expect(rightTile.tie).toBe(-4);
    expect(leftTile.tie).toBe(4);
    expect(compareDepthSortKeys(rightTile, leftTile)).toBeLessThan(0);

    const fractional = depthSortKey({ kind: "avatar", tile: { x: 2.5, y: 3.25 } });
    expect(fractional).toEqual({ primary: 5.75, tie: 0.75 });
  });

  it("orders counter parcels above their sorting counter and floor/travel parcels between chairs and same-tile avatars", () => {
    const counter = depthSortKey({
      kind: "footprint",
      origin: { x: 19, y: 13 },
      width: 1,
      height: 1,
    });
    const onCounter = depthSortKey({
      kind: "parcel",
      tile: { x: 19, y: 13 },
      onCounter: true,
    });
    const frontNeighbor = depthSortKey({ kind: "avatar", tile: { x: 19, y: 14 } });

    expect(onCounter).toEqual({ primary: 32.05, tie: -6 });
    expect(compareDepthSortKeys(counter, onCounter)).toBeLessThan(0);
    expect(compareDepthSortKeys(onCounter, frontNeighbor)).toBeLessThan(0);

    const chair = depthSortKey({ kind: "chair", tile: { x: 18, y: 13 } });
    const floorParcel = depthSortKey({ kind: "parcel", tile: { x: 18, y: 13 } });
    const sameTileAvatar = depthSortKey({ kind: "avatar", tile: { x: 18, y: 13 } });

    expect(floorParcel).toEqual({ primary: 30.95, tie: -5 });
    expect(compareDepthSortKeys(chair, floorParcel)).toBeLessThan(0);
    expect(compareDepthSortKeys(floorParcel, sameTileAvatar)).toBeLessThan(0);
  });
});
