import { Graphics } from "pixi.js";
import { describe, expect, it } from "vitest";
import { fillColorsOf, strokeColorsOf } from "../../test/support/graphicsHelpers.ts";
import type { GridProjection } from "./grid.ts";
import { evaluateMapEditAtTile } from "./mapEditor.ts";
import {
  PROP_FACING_COVERAGE,
  PROP_OUTLINE_COLOR,
  drawFurnitureProp,
  drawPackagePileProp,
  type PackagePileLevel,
} from "./propDraw.ts";
import {
  ITEM_CATALOG,
  isFurnitureKind,
  type CardinalDirection,
  type FurnitureItem,
  type FurnitureKind,
} from "./rooms.ts";
import {
  footprintForItemFacing,
  nextClockwiseFacing,
  placeFreeformItem,
  rotateFreeformItem,
} from "./townEdits.ts";
import { isOutdoorDecorKind, type FreeformTownSpec } from "./townSpec.ts";

const UNIT_PROJECTION: GridProjection = {
  tileWidth: 64,
  tileHeight: 32,
  originX: 0,
  originY: 0,
};

const ALL_FACINGS: readonly CardinalDirection[] = ["north", "east", "south", "west"];

const ALL_CATALOG_KINDS: readonly FurnitureKind[] =
  Object.keys(ITEM_CATALOG).filter(isFurnitureKind);

interface BaselineBounds {
  readonly facing: CardinalDirection;
  readonly instructions: number;
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
}

/**
 * Exact pre-rotation geometry baseline for every `ITEM_CATALOG` kind at its default facing
 * (captured at `UNIT_PROJECTION`, rounded to 2 decimal places).
 */
const DEFAULT_FACING_BASELINE: Readonly<Record<FurnitureKind, BaselineBounds>> = {
  desk: { facing: "west", instructions: 68, minX: -28, maxX: 28, minY: -47.16, maxY: 13.11 },
  "meeting-table": {
    facing: "south",
    instructions: 43,
    minX: -56.16,
    maxX: 56.16,
    minY: -37.64,
    maxY: 40.63,
  },
  whiteboard: {
    facing: "south",
    instructions: 15,
    minX: -3.04,
    maxX: 59.36,
    minY: -62.24,
    maxY: 1.91,
  },
  plant: { facing: "south", instructions: 15, minX: -15.68, maxX: 15.68, minY: -35, maxY: 7.99 },
  "water-cooler": {
    facing: "south",
    instructions: 17,
    minX: -15.2,
    maxX: 15.2,
    minY: -45.24,
    maxY: 7.99,
  },
  fountain: {
    facing: "south",
    instructions: 30,
    minX: -56.16,
    maxX: 56.16,
    minY: -30.5,
    maxY: 45,
  },
  "bench-seat": {
    facing: "south",
    instructions: 25,
    minX: -21.6,
    maxX: 21.6,
    minY: -35.36,
    maxY: 10.23,
  },
  tree: { facing: "south", instructions: 15, minX: -21.9, maxX: 21.9, minY: -55.55, maxY: 9.3 },
  "lamp-post": {
    facing: "south",
    instructions: 26,
    minX: -12,
    maxX: 12,
    minY: -62.24,
    maxY: 5.43,
  },
  "flower-bed": {
    facing: "south",
    instructions: 26,
    minX: -26.72,
    maxX: 26.72,
    minY: -19.38,
    maxY: 13.75,
  },
  fridge: {
    facing: "east",
    instructions: 8,
    minX: -26.08,
    maxX: 22.88,
    minY: -59.24,
    maxY: 11.19,
  },
  stove: {
    facing: "east",
    instructions: 22,
    minX: -27.36,
    maxX: 23.52,
    minY: -43.24,
    maxY: 12.15,
  },
  counter: {
    facing: "east",
    instructions: 14,
    minX: -29.28,
    maxX: 26.08,
    minY: -39.2,
    maxY: 12.47,
  },
  bed: {
    facing: "south",
    instructions: 42,
    minX: -60.64,
    maxX: 29.28,
    minY: -42.2,
    maxY: 30.71,
  },
  nightstand: {
    facing: "south",
    instructions: 21,
    minX: -17.76,
    maxX: 20.96,
    minY: -34.08,
    maxY: 9.27,
  },
  sofa: {
    facing: "south",
    instructions: 31,
    minX: -27.36,
    maxX: 59.36,
    minY: -36.92,
    maxY: 27.07,
  },
  "small-table": {
    facing: "north",
    instructions: 33,
    minX: -30.56,
    maxX: 30.56,
    minY: -23.08,
    maxY: 15.34,
  },
  "mail-cubbies": {
    facing: "south",
    instructions: 111,
    minX: -20.96,
    maxX: 61.92,
    minY: -63.04,
    maxY: 25.91,
  },
  "sorting-counter": {
    facing: "west",
    instructions: 56,
    minX: -27.36,
    maxX: 28,
    minY: -37.24,
    maxY: 13.43,
  },
  "package-pile": {
    facing: "south",
    instructions: 105,
    minX: -27.69,
    maxX: 59.69,
    minY: -39.96,
    maxY: 30.37,
  },
  "cafe-counter": {
    facing: "south",
    instructions: 32,
    minX: -28,
    maxX: 29.92,
    minY: -50.5,
    maxY: 13.43,
  },
  "snack-counter": {
    facing: "south",
    instructions: 46,
    minX: -28,
    maxX: 29.92,
    minY: -47.14,
    maxY: 13.43,
  },
  "food-counter": {
    facing: "south",
    instructions: 29,
    minX: -28,
    maxX: 29.92,
    minY: -47.84,
    maxY: 13.43,
  },
  "cafe-table": {
    facing: "south",
    instructions: 30,
    minX: -24.16,
    maxX: 24.16,
    minY: -34.14,
    maxY: 9,
  },
  "review-table": {
    facing: "south",
    instructions: 46,
    minX: -56.16,
    maxX: 56.16,
    minY: -37.14,
    maxY: 40.63,
  },
  "stamp-desk": {
    facing: "west",
    instructions: 56,
    minX: -26.72,
    maxX: 26.72,
    minY: -36.92,
    maxY: 12.47,
  },
  bookshelf: {
    facing: "south",
    instructions: 84,
    minX: -21.6,
    maxX: 62.56,
    minY: -62.84,
    maxY: 26.23,
  },
  "reading-table": {
    facing: "south",
    instructions: 54,
    minX: -26.72,
    maxX: 26.72,
    minY: -39.96,
    maxY: 12.47,
  },
  "reading-chair": {
    facing: "east",
    instructions: 55,
    minX: -20.96,
    maxX: 20.96,
    minY: -41.28,
    maxY: 9.91,
  },
  "clock-tower": {
    facing: "south",
    instructions: 66,
    minX: -38.28,
    maxX: 38.28,
    minY: -105.5,
    maxY: 20,
  },
  "weight-rack": {
    facing: "south",
    instructions: 52,
    minX: -22,
    maxX: 56.16,
    minY: -50.64,
    maxY: 25.91,
  },
  treadmill: {
    facing: "west",
    instructions: 35,
    minX: -22.88,
    maxX: 22.24,
    minY: -36.36,
    maxY: 11.51,
  },
  "weight-bench": {
    facing: "west",
    instructions: 50,
    minX: -20.32,
    maxX: 24.74,
    minY: -32.66,
    maxY: 9,
  },
  chair: {
    facing: "south",
    instructions: 49,
    minX: -17.12,
    maxX: 17.12,
    minY: -38.96,
    maxY: 8.63,
  },
  "waiting-chair": {
    facing: "south",
    instructions: 55,
    minX: -17.12,
    maxX: 17.12,
    minY: -39.84,
    maxY: 8.63,
  },
  "waiting-sofa": {
    facing: "south",
    instructions: 37,
    minX: -27.36,
    maxX: 59.36,
    minY: -37.78,
    maxY: 27.07,
  },
  "usage-vault": {
    facing: "south",
    instructions: 136,
    minX: -124,
    maxX: 124,
    minY: -71.92,
    maxY: 110.39,
  },
};

function makeItem(kind: FurnitureKind, facing: CardinalDirection): FurnitureItem {
  return {
    id: `baseline-${kind}`,
    kind,
    origin: { x: 2, y: 2 },
    footprint: footprintForItemFacing(kind, facing),
    facing,
  };
}

/** Deterministic geometry signature capturing every drawn path coordinate, fill, and stroke. */
function geometrySignature(g: Graphics): string {
  const parts: string[] = [];
  for (const inst of g.context.instructions) {
    if (inst.action === "fill" || inst.action === "stroke") {
      const style = inst.data.style;
      const pathParts: string[] = [];
      for (const pathInst of inst.data.path.instructions) {
        const nums = pathInst.data.map((value) =>
          typeof value === "number" ? value.toFixed(2) : String(value),
        );
        pathParts.push(`${pathInst.action}(${nums.join(",")})`);
      }
      parts.push(
        `${inst.action}:${style.color.toString(16)}:${style.alpha.toFixed(2)}:[${pathParts.join(";")}]`,
      );
    }
  }
  return parts.join("|");
}

function captureDrawnBounds(draw: (g: Graphics) => void): {
  readonly signature: string;
  readonly fills: readonly number[];
  readonly strokes: readonly number[];
  readonly instructions: number;
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
} {
  const g = new Graphics();
  draw(g);
  const bounds = g.getLocalBounds();
  const result = {
    signature: geometrySignature(g),
    fills: fillColorsOf(g),
    strokes: strokeColorsOf(g),
    instructions: g.context.instructions.length,
    minX: Number(bounds.minX.toFixed(2)),
    maxX: Number(bounds.maxX.toFixed(2)),
    minY: Number(bounds.minY.toFixed(2)),
    maxY: Number(bounds.maxY.toFixed(2)),
  };
  g.destroy();
  return result;
}

function drawPropWithBounds(
  kind: FurnitureKind,
  facing: CardinalDirection,
): ReturnType<typeof captureDrawnBounds> {
  return captureDrawnBounds((g) => {
    drawFurnitureProp(g, makeItem(kind, facing), UNIT_PROJECTION);
  });
}

describe("propDraw facing coverage and procedural rotation", () => {
  it("maps every ITEM_CATALOG kind (all 37) to per-facing, mirrored, or symmetric with no gaps", () => {
    expect(ALL_CATALOG_KINDS).toHaveLength(37);
    expect(ALL_CATALOG_KINDS).toHaveLength(Object.keys(ITEM_CATALOG).length);
    const rawCoverageKeys = Object.keys(PROP_FACING_COVERAGE);
    const coverageKinds = rawCoverageKeys.filter(isFurnitureKind);
    expect(coverageKinds).toHaveLength(rawCoverageKeys.length);
    expect([...coverageKinds].sort()).toEqual([...ALL_CATALOG_KINDS].sort());

    const perFacingKinds = coverageKinds
      .filter((kind) => PROP_FACING_COVERAGE[kind].mode === "per-facing")
      .sort();
    expect(perFacingKinds).toEqual(["bench-seat", "chair", "reading-chair", "waiting-chair"]);

    const symmetricKinds = coverageKinds
      .filter((kind) => PROP_FACING_COVERAGE[kind].mode === "symmetric")
      .sort();
    expect(symmetricKinds).toEqual([
      "clock-tower",
      "flower-bed",
      "fountain",
      "lamp-post",
      "plant",
      "tree",
    ]);

    const flipOnlyKinds = coverageKinds
      .filter((kind) => {
        const entry = PROP_FACING_COVERAGE[kind];
        return entry.mode === "mirrored" && entry.variant === "flip-only";
      })
      .sort();
    expect(flipOnlyKinds).toEqual([
      "cafe-table",
      "meeting-table",
      "package-pile",
      "reading-table",
      "review-table",
      "small-table",
      "usage-vault",
    ]);

    for (const kind of ALL_CATALOG_KINDS) {
      const entry = PROP_FACING_COVERAGE[kind];
      if (entry.mode === "mirrored" && entry.variant === "front-and-back") {
        expect(entry.baseFacing, `${kind} baseFacing should match catalog defaultFacing`).toBe(
          ITEM_CATALOG[kind].defaultFacing,
        );
      }
    }
  });

  it("keeps default-facing (and south-facing for south-default kinds) geometry and bounds unchanged", () => {
    for (const kind of ALL_CATALOG_KINDS) {
      const expected = DEFAULT_FACING_BASELINE[kind];
      expect(expected.facing).toBe(ITEM_CATALOG[kind].defaultFacing);

      const actual = drawPropWithBounds(kind, expected.facing);
      expect(actual.instructions, `${kind} instruction count`).toBe(expected.instructions);
      expect(actual.minX, `${kind} minX`).toBe(expected.minX);
      expect(actual.maxX, `${kind} maxX`).toBe(expected.maxX);
      expect(actual.minY, `${kind} minY`).toBe(expected.minY);
      expect(actual.maxY, `${kind} maxY`).toBe(expected.maxY);
    }
  });

  it("honors item facing for every non-symmetric kind and keeps symmetric kinds invariant", () => {
    for (const kind of ALL_CATALOG_KINDS) {
      const entry = PROP_FACING_COVERAGE[kind];
      const byFacing = new Map(
        ALL_FACINGS.map((facing) => [facing, drawPropWithBounds(kind, facing)] as const),
      );

      for (const facing of ALL_FACINGS) {
        const drawn = byFacing.get(facing);
        expect(drawn, `${kind}:${facing}`).toBeDefined();
        if (drawn === undefined) {
          continue;
        }
        expect(drawn.instructions, `${kind}:${facing} instructions`).toBeGreaterThan(0);
        expect(drawn.fills.length, `${kind}:${facing} fills`).toBeGreaterThan(0);
        expect(drawn.strokes, `${kind}:${facing} outline`).toContain(PROP_OUTLINE_COLOR);
      }

      const north = byFacing.get("north");
      const east = byFacing.get("east");
      const south = byFacing.get("south");
      const west = byFacing.get("west");
      if (
        north === undefined ||
        east === undefined ||
        south === undefined ||
        west === undefined
      ) {
        throw new Error(`Missing drawn result for ${kind}`);
      }

      if (entry.mode === "symmetric") {
        expect(new Set([north.signature, east.signature, south.signature, west.signature]).size, kind).toBe(1);
        continue;
      }

      if (entry.mode === "per-facing") {
        expect(new Set([north.signature, east.signature, south.signature, west.signature]).size, kind).toBe(4);
        continue;
      }

      if (entry.variant === "flip-only") {
        expect(south.signature, `${kind} N/S share base drawing`).toBe(north.signature);
        expect(east.signature, `${kind} E/W share flipped drawing`).toBe(west.signature);
        expect(east.signature, `${kind} flipped differs from base`).not.toBe(south.signature);
        expect(east.minX, `${kind} mirrored minX`).toBeCloseTo(-south.maxX, 1);
        expect(east.maxX, `${kind} mirrored maxX`).toBeCloseTo(-south.minX, 1);
        expect(east.minY, `${kind} mirrored minY`).toBeCloseTo(south.minY, 1);
        expect(east.maxY, `${kind} mirrored maxY`).toBeCloseTo(south.maxY, 1);
        continue;
      }

      // Front-and-back mirrored kinds produce 4 distinct facings with exact S<->E and N<->W horizontal reflection.
      expect(
        new Set([north.signature, east.signature, south.signature, west.signature]).size,
        `${kind} should produce 4 distinct facings`,
      ).toBe(4);
      expect(east.minX, `${kind} S<->E minX`).toBeCloseTo(-south.maxX, 1);
      expect(east.maxX, `${kind} S<->E maxX`).toBeCloseTo(-south.minX, 1);
      expect(east.minY, `${kind} S<->E minY`).toBeCloseTo(south.minY, 1);
      expect(east.maxY, `${kind} S<->E maxY`).toBeCloseTo(south.maxY, 1);
      expect(west.minX, `${kind} N<->W minX`).toBeCloseTo(-north.maxX, 1);
      expect(west.maxX, `${kind} N<->W maxX`).toBeCloseTo(-north.minX, 1);
      expect(west.minY, `${kind} N<->W minY`).toBeCloseTo(north.minY, 1);
      expect(west.maxY, `${kind} N<->W maxY`).toBeCloseTo(north.maxY, 1);
    }
  });

  it("keeps all mirrored and per-facing props inside their footprint diamond in all 4 facings", () => {
    const halfW = UNIT_PROJECTION.tileWidth / 2;
    const halfH = UNIT_PROJECTION.tileHeight / 2;

    for (const kind of ALL_CATALOG_KINDS) {
      if (PROP_FACING_COVERAGE[kind].mode === "symmetric") {
        continue;
      }
      for (const facing of ALL_FACINGS) {
        const footprint = footprintForItemFacing(kind, facing);
        const diamondMinX = -footprint.height * halfW;
        const diamondMaxX = footprint.width * halfW;
        const diamondMaxY = (footprint.width + footprint.height - 1) * halfH;

        const drawn = drawPropWithBounds(kind, facing);
        expect(
          drawn.minX,
          `${kind}:${facing} (${footprint.width}x${footprint.height}) minX ${drawn.minX} < ${diamondMinX}`,
        ).toBeGreaterThanOrEqual(diamondMinX);
        expect(
          drawn.maxX,
          `${kind}:${facing} (${footprint.width}x${footprint.height}) maxX ${drawn.maxX} > ${diamondMaxX}`,
        ).toBeLessThanOrEqual(diamondMaxX);
        expect(
          drawn.maxY,
          `${kind}:${facing} (${footprint.width}x${footprint.height}) maxY ${drawn.maxY} > ${diamondMaxY}`,
        ).toBeLessThanOrEqual(diamondMaxY);
      }
    }
  });

  it("renders distinct front/back visual cues for desk, sofa, bed, cafe-counter, and bookshelf", () => {
    // Bookshelf: front (S/E) shows colorful book spines; back (N/W) shows dark mahogany back panel.
    for (const front of ["south", "east"] as const) {
      const fills = drawPropWithBounds("bookshelf", front).fills;
      expect(fills, `bookshelf:${front} book spines`).toContain(0x15803d);
      expect(fills, `bookshelf:${front} no back panel`).not.toContain(0x361610);
    }
    for (const back of ["north", "west"] as const) {
      const fills = drawPropWithBounds("bookshelf", back).fills;
      expect(fills, `bookshelf:${back} back panel`).toContain(0x361610);
      expect(fills, `bookshelf:${back} hides front book spines`).not.toContain(0x15803d);
    }

    // Cafe counter: front (S/E) shows warm wood panel; back (N/W) shows recessed staff shelf.
    for (const front of ["south", "east"] as const) {
      expect(drawPropWithBounds("cafe-counter", front).fills).toContain(0x734e32);
    }
    for (const back of ["north", "west"] as const) {
      expect(drawPropWithBounds("cafe-counter", back).fills).toContain(0x3b2618);
    }

    // Non-square swaps: sofa & bookshelf extend +x in S/N (2x1) and -x in E/W (1x2); bed is inverse (1x2 in S/N, 2x1 in E/W).
    for (const wideKind of ["sofa", "bookshelf"] as const) {
      expect(drawPropWithBounds(wideKind, "south").maxX).toBeGreaterThan(50);
      expect(drawPropWithBounds(wideKind, "north").maxX).toBeGreaterThan(50);
      expect(drawPropWithBounds(wideKind, "east").minX).toBeLessThan(-50);
      expect(drawPropWithBounds(wideKind, "west").minX).toBeLessThan(-50);
    }
    expect(drawPropWithBounds("bed", "south").minX).toBeLessThan(-55);
    expect(drawPropWithBounds("bed", "north").minX).toBeLessThan(-55);
    expect(drawPropWithBounds("bed", "east").maxX).toBeGreaterThan(55);
    expect(drawPropWithBounds("bed", "west").maxX).toBeGreaterThan(55);

    // Desk keeps cyan screen glow in all 4 facings and flips monitor/keyboard sides between W/N and E/S.
    for (const facing of ALL_FACINGS) {
      const fills = drawPropWithBounds("desk", facing).fills;
      expect(fills, `desk:${facing} cyan screen`).toContain(0x38bdf8);
      expect(fills, `desk:${facing} cyan highlight`).toContain(0x7dd3fc);
    }
  });

  it("matches editor ghost, placeFreeformItem, rotateFreeformItem, and drawFurnitureProp diamond bounds across all 37 ITEM_CATALOG kinds and all 4 facings", () => {
    const indoorFloors: { readonly x: number; readonly y: number; readonly kind: "house-wood" }[] =
      [];
    for (let x = 2; x <= 7; x += 1) {
      for (let y = 2; y <= 7; y += 1) {
        indoorFloors.push({ x, y, kind: "house-wood" });
      }
    }
    const baseSpec: FreeformTownSpec = {
      cols: 16,
      rows: 16,
      floors: indoorFloors,
      wallEdges: [],
      doors: [{ x: 4, y: 7, edge: "south" }],
      items: [],
      regions: [],
    };
    const halfW = UNIT_PROJECTION.tileWidth / 2;
    const halfH = UNIT_PROJECTION.tileHeight / 2;

    const assertPropInsideStoredDiamond = (item: FurnitureItem, label: string): void => {
      const g = new Graphics();
      drawFurnitureProp(g, item, UNIT_PROJECTION);
      const bounds = g.getLocalBounds();
      const minX = Number(bounds.minX.toFixed(2));
      const maxX = Number(bounds.maxX.toFixed(2));
      const maxY = Number(bounds.maxY.toFixed(2));
      g.destroy();

      // Symmetric clock-tower pedestal overhangs its 1x1 base diamond.
      if (item.kind === "clock-tower") {
        const baseline = DEFAULT_FACING_BASELINE[item.kind];
        expect(minX, `${label} symmetric minX`).toBe(baseline.minX);
        expect(maxX, `${label} symmetric maxX`).toBe(baseline.maxX);
        expect(maxY, `${label} symmetric maxY`).toBe(baseline.maxY);
        return;
      }

      const diamondMinX = -item.footprint.height * halfW;
      const diamondMaxX = item.footprint.width * halfW;
      const diamondMaxY = (item.footprint.width + item.footprint.height - 1) * halfH;
      expect(
        minX,
        `${label} (${item.footprint.width}x${item.footprint.height}) minX ${minX} < ${diamondMinX}`,
      ).toBeGreaterThanOrEqual(diamondMinX);
      expect(
        maxX,
        `${label} (${item.footprint.width}x${item.footprint.height}) maxX ${maxX} > ${diamondMaxX}`,
      ).toBeLessThanOrEqual(diamondMaxX);
      expect(
        maxY,
        `${label} (${item.footprint.width}x${item.footprint.height}) maxY ${maxY} > ${diamondMaxY}`,
      ).toBeLessThanOrEqual(diamondMaxY);
    };

    for (const kind of ALL_CATALOG_KINDS) {
      const def = ITEM_CATALOG[kind];
      const origin = def.surface === "indoor" ? { x: 4, y: 4 } : { x: 10, y: 4 };

      // 1. Direct placement in every facing: editor ghost footprint === placeFreeformItem footprint === footprintForItemFacing.
      for (const facing of ALL_FACINGS) {
        const expected = footprintForItemFacing(kind, facing);
        const placeEval = evaluateMapEditAtTile(
          baseSpec,
          baseSpec,
          { kind: "place-item", itemKind: kind, facing },
          origin,
        );
        expect(placeEval.ghost.valid, `${kind}:${facing} place-item ghost valid`).toBe(true);
        expect(placeEval.ghost.facing, `${kind}:${facing} place-item ghost facing`).toBe(facing);
        expect(
          { width: placeEval.ghost.rect.width, height: placeEval.ghost.rect.height },
          `${kind}:${facing} place-item ghost footprint`,
        ).toEqual(expected);

        if (isOutdoorDecorKind(kind)) {
          const decorEval = evaluateMapEditAtTile(
            baseSpec,
            baseSpec,
            { kind: "place-decor", decorKind: kind, facing },
            origin,
          );
          expect(decorEval.ghost.valid, `${kind}:${facing} place-decor ghost valid`).toBe(true);
          expect(
            { width: decorEval.ghost.rect.width, height: decorEval.ghost.rect.height },
            `${kind}:${facing} place-decor ghost footprint`,
          ).toEqual(expected);
        }

        const placedSpec = placeFreeformItem(baseSpec, kind, origin.x, origin.y, { facing });
        const placedItem = placedSpec.items[0];
        expect(placedItem, `${kind}:${facing} placed item`).toBeDefined();
        if (placedItem === undefined) {
          throw new Error(`Missing placed item for ${kind}:${facing}`);
        }
        expect(placedItem.facing, `${kind}:${facing} stored facing`).toBe(facing);
        expect(placedItem.footprint, `${kind}:${facing} stored footprint`).toEqual(expected);
        assertPropInsideStoredDiamond(placedItem, `place:${kind}:${facing}`);
      }

      // 2. Full 4-step clockwise rotation: rotate ghost footprint === rotateFreeformItem footprint === footprintForItemFacing.
      let currentSpec = placeFreeformItem(baseSpec, kind, origin.x, origin.y);
      const visitedFacings: CardinalDirection[] = [];
      for (let step = 0; step < 4; step += 1) {
        const currentItem = currentSpec.items[0];
        if (currentItem === undefined) {
          throw new Error(`Missing item before rotation step ${step} for ${kind}`);
        }
        const nextFacing = nextClockwiseFacing(currentItem.facing);
        const expectedNext = footprintForItemFacing(kind, nextFacing);

        const rotateEval = evaluateMapEditAtTile(
          currentSpec,
          baseSpec,
          { kind: "rotate" },
          origin,
        );
        expect(rotateEval.ghost.valid, `${kind}->${nextFacing} rotate ghost valid`).toBe(true);
        expect(rotateEval.ghost.facing, `${kind}->${nextFacing} rotate ghost facing`).toBe(
          nextFacing,
        );
        expect(
          { width: rotateEval.ghost.rect.width, height: rotateEval.ghost.rect.height },
          `${kind}->${nextFacing} rotate ghost footprint`,
        ).toEqual(expectedNext);

        currentSpec = rotateFreeformItem(currentSpec, currentItem.id);
        const rotatedItem = currentSpec.items[0];
        if (rotatedItem === undefined) {
          throw new Error(`Missing rotated item at step ${step} for ${kind}`);
        }
        expect(rotatedItem.facing, `${kind} step ${step} facing`).toBe(nextFacing);
        expect(rotatedItem.footprint, `${kind} step ${step} footprint`).toEqual(expectedNext);
        assertPropInsideStoredDiamond(rotatedItem, `rotate:${kind}:${nextFacing}`);
        visitedFacings.push(rotatedItem.facing);
      }
      expect(new Set(visitedFacings).size, `${kind} visits all 4 facings`).toBe(4);
      expect(currentSpec.items[0]?.facing, `${kind} returns to defaultFacing`).toBe(
        def.defaultFacing,
      );
    }
  });

  it("draws all package-pile fill levels in all 4 facings inside the stored footprint diamond", () => {
    const levels: readonly PackagePileLevel[] = [0, 1, 2, 3];
    const halfW = UNIT_PROJECTION.tileWidth / 2;
    const halfH = UNIT_PROJECTION.tileHeight / 2;

    const drawPileAt = (
      level: PackagePileLevel,
      facing?: CardinalDirection,
    ): ReturnType<typeof captureDrawnBounds> =>
      captureDrawnBounds((g) => {
        if (facing === undefined) {
          drawPackagePileProp(g, UNIT_PROJECTION, level);
        } else {
          drawPackagePileProp(g, UNIT_PROJECTION, level, facing);
        }
      });

    for (const facing of ALL_FACINGS) {
      const footprint = footprintForItemFacing("package-pile", facing);
      const diamondMinX = -footprint.height * halfW;
      const diamondMaxX = footprint.width * halfW;
      const diamondMaxY = (footprint.width + footprint.height - 1) * halfH;

      const instructionCounts: number[] = [];
      for (const level of levels) {
        const drawn = drawPileAt(level, facing);
        instructionCounts.push(drawn.instructions);

        expect(drawn.minX, `package-pile:${facing}:L${level} minX`).toBeGreaterThanOrEqual(
          diamondMinX,
        );
        expect(drawn.maxX, `package-pile:${facing}:L${level} maxX`).toBeLessThanOrEqual(
          diamondMaxX,
        );
        expect(drawn.maxY, `package-pile:${facing}:L${level} maxY`).toBeLessThanOrEqual(
          diamondMaxY,
        );

        if (level === 0) {
          expect(drawn.fills, `package-pile:${facing}:L0 empty pallet`).not.toContain(0xc99663);
        } else {
          expect(drawn.fills, `package-pile:${facing}:L${level} kraft carton`).toContain(0xc99663);
        }

        const furnitureGraphics = new Graphics();
        drawFurnitureProp(furnitureGraphics, makeItem("package-pile", facing), UNIT_PROJECTION, {
          packagePileLevel: level,
        });
        expect(drawn.signature, `package-pile:${facing}:L${level} matches drawFurnitureProp`).toBe(
          geometrySignature(furnitureGraphics),
        );
        furnitureGraphics.destroy();
      }

      expect(instructionCounts[0] ?? 0).toBeLessThan(instructionCounts[1] ?? 0);
      expect(instructionCounts[1] ?? 0).toBeLessThan(instructionCounts[2] ?? 0);
      expect(instructionCounts[2] ?? 0).toBeLessThan(instructionCounts[3] ?? 0);
    }

    for (const level of levels) {
      const defaultDrawn = drawPileAt(level);
      const south = drawPileAt(level, "south");
      const north = drawPileAt(level, "north");
      const east = drawPileAt(level, "east");
      const west = drawPileAt(level, "west");

      expect(defaultDrawn.signature, `L${level} default facing is south`).toBe(south.signature);
      expect(north.signature, `L${level} N/S share unflipped drawing`).toBe(south.signature);
      expect(west.signature, `L${level} E/W share flipped drawing`).toBe(east.signature);
      expect(east.signature, `L${level} E/W differs from S/N`).not.toBe(south.signature);
      expect(east.minX, `L${level} mirrored minX`).toBeCloseTo(-south.maxX, 1);
      expect(east.maxX, `L${level} mirrored maxX`).toBeCloseTo(-south.minX, 1);
      expect(east.minY, `L${level} mirrored minY`).toBeCloseTo(south.minY, 1);
      expect(east.maxY, `L${level} mirrored maxY`).toBeCloseTo(south.maxY, 1);
    }

    // Redrawing an existing Graphics node clears prior geometry across facing and level changes.
    const reused = new Graphics();
    drawPackagePileProp(reused, UNIT_PROJECTION, 3, "east");
    drawPackagePileProp(reused, UNIT_PROJECTION, 1, "west");
    expect(geometrySignature(reused)).toBe(drawPileAt(1, "west").signature);
    reused.destroy();
  });
});
