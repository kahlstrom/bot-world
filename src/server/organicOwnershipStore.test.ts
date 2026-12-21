import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTempDirTracker } from "../../test/support/feedFixtures.ts";
import { isRecord } from "../shared/isRecord.ts";
import {
  OwnershipValidationError,
  createOwnershipStore,
  shiftOrganicOwnership,
  type OrganicOwnershipState,
} from "./organicOwnershipStore.ts";

const EMPTY_STATE: OrganicOwnershipState = {
  schemaVersion: 1,
  tiles: {},
  items: {},
  regions: {},
  edges: {},
};

const { makeTempDir, cleanup } = createTempDirTracker("bot-world-ownership-");

afterEach(async () => {
  await cleanup();
});

describe("organicOwnershipStore", () => {
  it("reads an empty ownership state when the file does not exist and persists atomically", async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, "organic-ownership.json");
    const store = createOwnershipStore(filePath);

    expect(await store.readAll()).toEqual(EMPTY_STATE);

    const state: OrganicOwnershipState = {
      schemaVersion: 1,
      tiles: { "4,5": "bot-b", "2,3": "bot-a" },
      items: { "desk-2-3": "bot-a" },
      regions: { "alpha-studio": "bot-a" },
      edges: { "N:2,3": "bot-a", "W:4,5": "bot-b" },
    };
    const saved = await store.save(state);
    expect(saved).toEqual(state);
    expect(await store.readAll()).toEqual(state);

    // Keys are persisted in sorted order.
    const rawDisk = await readFile(filePath, "utf8");
    const parsedDisk: unknown = JSON.parse(rawDisk);
    expect(isRecord(parsedDisk) && isRecord(parsedDisk.tiles)).toBe(true);
    if (isRecord(parsedDisk) && isRecord(parsedDisk.tiles)) {
      expect(Object.keys(parsedDisk.tiles)).toEqual(["2,3", "4,5"]);
    }

    await store.reset();
    expect(await store.readAll()).toEqual(EMPTY_STATE);
  });

  it("shifts tile and edge coordinates on north, west, and all-direction expansion while keeping item/region ids", () => {
    const initial: OrganicOwnershipState = {
      schemaVersion: 1,
      tiles: { "2,3": "bot-a", "10,12": "bot-b" },
      items: { "desk-2-3": "bot-a" },
      regions: { "studio-2-3": "bot-a" },
      edges: { "N:2,3": "bot-a", "W:10,12": "bot-b" },
    };

    expect(shiftOrganicOwnership(initial, 0, 0)).toBe(initial);

    expect(shiftOrganicOwnership(initial, 4, 6)).toEqual({
      schemaVersion: 1,
      tiles: { "6,9": "bot-a", "14,18": "bot-b" },
      items: { "desk-2-3": "bot-a" },
      regions: { "studio-2-3": "bot-a" },
      edges: { "N:6,9": "bot-a", "W:14,18": "bot-b" },
    });

    expect(() => shiftOrganicOwnership(initial, -1, 0)).toThrow(OwnershipValidationError);
  });

  it("fails loudly on malformed JSON, wrong schemaVersion, or invalid keys", async () => {
    const dir = await makeTempDir();

    const badJsonPath = join(dir, "bad.json");
    await writeFile(badJsonPath, "{nope", "utf8");
    await expect(createOwnershipStore(badJsonPath).readAll()).rejects.toThrow(
      OwnershipValidationError,
    );

    const badSchemaPath = join(dir, "bad-schema.json");
    await writeFile(
      badSchemaPath,
      JSON.stringify({ schemaVersion: 2, tiles: {}, items: {}, regions: {}, edges: {} }),
      "utf8",
    );
    await expect(createOwnershipStore(badSchemaPath).readAll()).rejects.toThrow(
      OwnershipValidationError,
    );

    const badTileKeyPath = join(dir, "bad-tile.json");
    await writeFile(
      badTileKeyPath,
      JSON.stringify({
        schemaVersion: 1,
        tiles: { "not-a-tile": "bot-a" },
        items: {},
        regions: {},
        edges: {},
      }),
      "utf8",
    );
    await expect(createOwnershipStore(badTileKeyPath).readAll()).rejects.toThrow(
      OwnershipValidationError,
    );

    const badEdgeKeyPath = join(dir, "bad-edge.json");
    await writeFile(
      badEdgeKeyPath,
      JSON.stringify({
        schemaVersion: 1,
        tiles: {},
        items: {},
        regions: {},
        edges: { "S:2,3": "bot-a" },
      }),
      "utf8",
    );
    await expect(createOwnershipStore(badEdgeKeyPath).readAll()).rejects.toThrow(
      OwnershipValidationError,
    );
  });
});
