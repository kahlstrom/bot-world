import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createTownMap, type FloorKind, type TownMap } from "./townMap.ts";

const FIXTURE_DIR = join(process.cwd(), "src", "world", "__fixtures__");

const FLOOR_CHAR_TO_KIND: Readonly<Record<string, FloorKind>> = {
  ".": "grass",
  "=": "path",
  p: "plaza",
  o: "office-carpet",
  l: "corridor-carpet",
  m: "meeting-wood",
  w: "house-wood",
  k: "kitchen-tile",
  r: "post-office-tile",
  c: "cafe-tile",
  v: "review-carpet",
  b: "library-wood",
  g: "gym-mat",
};

interface SerializedTownMap {
  readonly cols: number;
  readonly rows: number;
  readonly floorAscii: readonly string[];
  readonly campus: TownMap["campus"];
  readonly buildings: TownMap["buildings"];
  readonly rooms: TownMap["rooms"];
  readonly regions: TownMap["regions"];
  readonly wallSegments: TownMap["wallSegments"];
  readonly doors: TownMap["doors"];
  readonly furniture: TownMap["furniture"];
  readonly slots: TownMap["slots"];
  readonly walkableTileKeys: readonly string[];
}

function serializeTownMap(map: TownMap): SerializedTownMap {
  return {
    cols: map.cols,
    rows: map.rows,
    floorAscii: map.floorAscii,
    campus: map.campus,
    buildings: map.buildings,
    rooms: map.rooms,
    regions: map.regions,
    wallSegments: map.wallSegments,
    doors: map.doors,
    furniture: [...map.furniture].sort((a, b) => a.id.localeCompare(b.id)),
    slots: map.slots,
    walkableTileKeys: [...map.walkableTileKeys].sort(),
  };
}

describe("townMap golden fixtures", () => {
  it("matches the committed default 24x24 golden fixture byte-for-byte", () => {
    const map = createTownMap();
    const actualJson = `${JSON.stringify(serializeTownMap(map), null, 2)}\n`;
    const expectedJson = readFileSync(join(FIXTURE_DIR, "townMap-default.json"), "utf8");

    expect(actualJson).toBe(expectedJson);

    expect(map.floors).toHaveLength(map.rows);
    for (let y = 0; y < map.rows; y += 1) {
      const asciiRow = map.floorAscii[y];
      const floorRow = map.floors[y];
      expect(asciiRow).toBeDefined();
      expect(floorRow).toHaveLength(map.cols);
      for (let x = 0; x < map.cols; x += 1) {
        const ch = asciiRow?.[x];
        expect(ch).toBeDefined();
        expect(floorRow?.[x]).toBe(ch !== undefined ? FLOOR_CHAR_TO_KIND[ch] : undefined);
      }
    }
  });
});
