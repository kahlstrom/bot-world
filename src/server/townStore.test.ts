import { Buffer } from "node:buffer";
import { chmod, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { URL, fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTempDirTracker } from "../../test/support/feedFixtures.ts";
import {
  assertMigratedTownMatchesPreMigration,
  buildOfficeDoorOnParkBenchTownSpec,
  withSolidTreeAtTile,
} from "../../test/support/townFixtures.ts";
import { fnv1a32 } from "../shared/hash.ts";
import { ITEM_CATALOG } from "../world/rooms.ts";
import { getWalkableNeighbors } from "../world/route.ts";
import {
  expandTown,
  placeRoom,
  rotateFreeformItem,
  setFreeformFloorLook,
  setFreeformWallEdge,
  setFreeformWallLook,
  setPathTile,
} from "../world/townEdits.ts";
import { townMapRegions } from "../world/townMap.ts";
import {
  BLANK_ORGANIC_TOWN_SPEC,
  DEFAULT_FREEFORM_TOWN_SPEC,
  DEFAULT_TOWN_SPEC,
  TownSpecValidationError,
  compileFreeformTownSpec,
  isFreeformTownSpec,
  isTileInRect,
  migrateTownSpecToFreeform,
  validateFreeformTownSpec,
  validateTownSpec,
  type FreeformTownSpec,
  type TownSpec,
} from "../world/townSpec.ts";
import {
  DEFAULT_ORGANIC_TOWN_FILE,
  DEFAULT_TOWN_FILE,
  createTownStore,
} from "./townStore.ts";

const ELEVEN_ROOM_NO_HOME_FIXTURE = resolve(
  fileURLToPath(new URL("../../test/fixtures/town-v3-11-rooms-no-homes.json", import.meta.url)),
);

const LIVE_V4_TOWN_FIXTURE = resolve(
  fileURLToPath(new URL("../../test/fixtures/town-v4-live-m16.json", import.meta.url)),
);

function asFreeformSpec(spec: FreeformTownSpec | null): FreeformTownSpec {
  expect(spec).not.toBeNull();
  if (spec === null || !isFreeformTownSpec(spec)) {
    throw new Error("Expected a schema 4 FreeformTownSpec");
  }
  return spec;
}

async function listBackupFiles(
  dir: string,
  baseName: string,
  tag?: number | "reset",
): Promise<string[]> {
  const tagPattern =
    tag === "reset" ? "reset" : tag !== undefined ? `v${tag}` : "(?:v[1-3]|reset)";
  const escapedBase = baseName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(
    `^${escapedBase}\\.backup-${tagPattern}-\\d{8}T\\d{9}Z(?:-\\d+)?\\.json$`,
  );
  const entries = await readdir(dir);
  return entries.filter((entry) => pattern.test(entry)).sort((a, b) => a.localeCompare(b));
}

const { makeTempDir, cleanup } = createTempDirTracker("bot-world-town-");

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await cleanup();
});

function spyStderr(): { readonly chunks: string[] } {
  const chunks: string[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  });
  return { chunks };
}

async function assertInvalidFileFallsBackUntouched(options: {
  readonly dir: string;
  readonly fileName: string;
  readonly raw: string;
  readonly pattern: RegExp;
  readonly verifySecondLoad?: boolean;
}): Promise<void> {
  const { dir, fileName, raw, pattern, verifySecondLoad = false } = options;
  const filePath = join(dir, fileName);
  await writeFile(filePath, raw, "utf8");
  const before = await readFile(filePath);
  const stderr = spyStderr();

  const store = createTownStore(filePath);
  const first = await store.load();
  if (verifySecondLoad) {
    const second = await store.load();
    expect(second).toEqual(first);
  }

  expect(first.spec).toBeNull();
  expect(first.source).toBe("default");
  expect(first.error).toMatch(pattern);
  expect(stderr.chunks).toHaveLength(1);
  expect(stderr.chunks[0]).toContain(filePath);
  expect(stderr.chunks[0]?.endsWith("\n")).toBe(true);
  expect(stderr.chunks[0]?.slice(0, -1)).not.toContain("\n");

  const after = await readFile(filePath);
  expect(after.equals(before)).toBe(true);
  expect(await listBackupFiles(dir, fileName.replace(/\.json$/, ""))).toEqual([]);
  vi.restoreAllMocks();
}

describe("createTownStore", () => {
  it("returns default quietly when the town file is missing without creating it", async () => {
    const dir = await makeTempDir();
    const townFile = join(dir, "nested", "town.json");
    const stderr = spyStderr();

    const store = createTownStore(townFile);
    const result = await store.load();

    expect(result).toEqual({ spec: null, source: "default", error: null });
    expect(stderr.chunks).toEqual([]);
    await expect(readFile(townFile, "utf8")).rejects.toThrow();
  });

  it("writes { schemaVersion: 4, spec } atomically without a backup on explicit save, replaces inode, leaves no temp files, and reloads cleanly", async () => {
    const dir = await makeTempDir();
    const dataDir = join(dir, "data");
    const townFile = join(dataDir, "town.json");
    const stderr = spyStderr();
    const store = createTownStore(townFile);

    const firstSpec = placeRoom(DEFAULT_TOWN_SPEC(), "library", 1, 17);
    const expectedFirst = migrateTownSpecToFreeform(firstSpec);
    const savedFirst = await store.save(firstSpec);
    expect(savedFirst).toEqual(expectedFirst);

    const firstStat = await stat(townFile);
    const secondSpec = setPathTile(firstSpec, { x: 2, y: 23 }, true);
    const expectedSecond = migrateTownSpecToFreeform(secondSpec);
    const savedSecond = await store.save(secondSpec);
    expect(savedSecond).toEqual(expectedSecond);

    const secondStat = await stat(townFile);
    expect(secondStat.ino).not.toBe(firstStat.ino);
    expect(await readdir(dataDir)).toEqual(["town.json"]);

    const rawOnDisk: unknown = JSON.parse(await readFile(townFile, "utf8"));
    expect(rawOnDisk).toEqual({
      schemaVersion: 4,
      spec: expectedSecond,
    });

    const reloaded = createTownStore(townFile);
    expect(await reloaded.load()).toEqual({
      spec: expectedSecond,
      source: "saved",
      error: null,
    });
    expect(await readdir(dataDir)).toEqual(["town.json"]);
    expect(stderr.chunks).toEqual([]);
  });

  it("cleans up temp files when atomic rename fails", async () => {
    const dir = await makeTempDir();
    const targetAsDir = join(dir, "town.json");
    await mkdir(targetAsDir);
    spyStderr();
    const store = createTownStore(targetAsDir);

    await expect(store.save(DEFAULT_TOWN_SPEC())).rejects.toThrow();
    expect(await readdir(dir)).toEqual(["town.json"]);
  });

  it("falls back safely with one loud stderr line and leaves the file untouched on bad JSON", async () => {
    const dir = await makeTempDir();
    const cases: readonly { readonly name: string; readonly raw: string; readonly pattern: RegExp }[] = [
      { name: "bad-syntax.json", raw: "{not-valid-json\n", pattern: /JSON/i },
      { name: "array-root.json", raw: "[]\n", pattern: /JSON object/i },
    ];

    for (const testCase of cases) {
      await assertInvalidFileFallsBackUntouched({
        dir,
        fileName: testCase.name,
        raw: testCase.raw,
        pattern: testCase.pattern,
        verifySecondLoad: true,
      });
    }
  });

  it("falls back safely with one loud stderr line and leaves the file untouched on bad schema", async () => {
    const dir = await makeTempDir();
    const baseSpec = DEFAULT_TOWN_SPEC();
    const cases: readonly { readonly name: string; readonly payload: unknown; readonly pattern: RegExp }[] = [
      { name: "missing-version.json", payload: { spec: baseSpec }, pattern: /missing schemaVersion/i },
      {
        name: "wrong-version.json",
        payload: { schemaVersion: 5, spec: baseSpec },
        pattern: /schemaVersion.*expected 1, 2, 3, or 4/i,
      },
      {
        name: "v3-spec-under-v4.json",
        payload: { schemaVersion: 4, spec: baseSpec },
        pattern: /FreeformTownSpec floors must be an array/i,
      },
      {
        name: "string-version.json",
        payload: { schemaVersion: "1", spec: baseSpec },
        pattern: /schemaVersion.*expected 1, 2, 3, or 4/i,
      },
      {
        name: "missing-spec.json",
        payload: { schemaVersion: 1 },
        pattern: /missing spec/i,
      },
      {
        name: "unknown-key.json",
        payload: { schemaVersion: 1, spec: baseSpec, extra: true },
        pattern: /unknown key "extra"/i,
      },
    ];

    for (const testCase of cases) {
      await assertInvalidFileFallsBackUntouched({
        dir,
        fileName: testCase.name,
        raw: `${JSON.stringify(testCase.payload, null, 2)}\n`,
        pattern: testCase.pattern,
      });
    }
  });

  it("falls back safely with one loud stderr line and leaves the file untouched on invalid TownSpec or unreadable file", async () => {
    const dir = await makeTempDir();

    // Spec failing validateTownSpec (overlapping rooms).
    const invalidSpecPath = join(dir, "invalid-spec.json");
    const overlappingSpec = placeRoom(DEFAULT_TOWN_SPEC(), "cafe", 1, 11);
    const invalidRaw = JSON.stringify({ schemaVersion: 1, spec: overlappingSpec }, null, 2);
    await writeFile(invalidSpecPath, invalidRaw, "utf8");
    const invalidBefore = await readFile(invalidSpecPath);

    const stderrInvalid = spyStderr();
    const invalidResult = await createTownStore(invalidSpecPath).load();
    expect(invalidResult.spec).toBeNull();
    expect(invalidResult.source).toBe("default");
    expect(invalidResult.error).toMatch(/overlaps room/i);
    expect(stderrInvalid.chunks).toHaveLength(1);
    expect(stderrInvalid.chunks[0]).toContain(invalidSpecPath);
    expect((await readFile(invalidSpecPath)).equals(invalidBefore)).toBe(true);
    expect(await listBackupFiles(dir, "invalid-spec")).toEqual([]);
    vi.restoreAllMocks();

    // Unreadable file (chmod 0o000): clear error without leaking local path, loud stderr with path.
    const unreadablePath = join(dir, "unreadable.json");
    const validRaw = JSON.stringify({ schemaVersion: 1, spec: DEFAULT_TOWN_SPEC() });
    await writeFile(unreadablePath, validRaw, "utf8");
    await chmod(unreadablePath, 0o000);
    const stderrUnreadable = spyStderr();
    try {
      const unreadableResult = await createTownStore(unreadablePath).load();
      expect(unreadableResult.spec).toBeNull();
      expect(unreadableResult.source).toBe("default");
      expect(unreadableResult.error).toMatch(/Failed to read town file/i);
      expect(unreadableResult.error).not.toContain(dir);
      expect(stderrUnreadable.chunks).toHaveLength(1);
      expect(stderrUnreadable.chunks[0]).toContain(unreadablePath);
    } finally {
      await chmod(unreadablePath, 0o600);
    }
    expect(await readFile(unreadablePath, "utf8")).toBe(validRaw);
    expect(await listBackupFiles(dir, "unreadable")).toEqual([]);
  });

  it("serializes save against the stored spec without auto-growing homes and repairs a corrupt file only on valid save", async () => {
    const dir = await makeTempDir();
    const townFile = join(dir, "town.json");
    await writeFile(townFile, "{corrupt", "utf8");
    const stderr = spyStderr();

    const store = createTownStore(townFile);
    // Invalid save leaves corrupt file untouched and writes no backup.
    const invalidBase: TownSpec = { ...DEFAULT_TOWN_SPEC(), rows: 10 };
    await expect(store.save(invalidBase)).rejects.toThrow(TownSpecValidationError);
    expect(await readFile(townFile, "utf8")).toBe("{corrupt");
    expect(await listBackupFiles(dir, "town")).toEqual([]);
    expect(stderr.chunks).toHaveLength(1);

    // Valid save replaces the corrupt file and clears error state without auto-growing homes.
    const edited = placeRoom(DEFAULT_TOWN_SPEC(), "library", 1, 17);
    const expectedEdited = migrateTownSpecToFreeform(edited);
    const saved = asFreeformSpec(await store.save(edited));
    expect(saved).toEqual(expectedEdited);
    expect(saved.items.filter((item) => item.kind === "bed")).toHaveLength(1);
    expect(await store.load()).toEqual({ spec: expectedEdited, source: "saved", error: null });
    expect(await listBackupFiles(dir, "town")).toEqual([]);

    // Concurrent save calls: first expands, second attempting unexpanded save is rejected as shrink.
    const expanded = expandTown(edited, "S", 10);
    const expectedExpanded = migrateTownSpecToFreeform(expanded);
    const [firstResult, secondResult] = await Promise.allSettled([
      store.save(expanded),
      store.save(edited),
    ]);
    expect(firstResult.status).toBe("fulfilled");
    expect(secondResult.status).toBe("rejected");
    if (secondResult.status === "rejected") {
      expect(secondResult.reason).toBeInstanceOf(TownSpecValidationError);
      expect(String(secondResult.reason)).toMatch(/cannot shrink/i);
    }
    expect(await store.load()).toEqual({ spec: expectedExpanded, source: "saved", error: null });
    expect(await listBackupFiles(dir, "town")).toEqual([]);
  });

  it("resets an expanded or corrupt town to the exact 24x24 default spec and default size while keeping normal save shrink-proof", async () => {
    const dir = await makeTempDir();
    const townFile = join(dir, "town.json");
    const stderr = spyStderr();
    const store = createTownStore(townFile);

    // Seed an expanded + edited town with a second user-placed home.
    const expandedEdited = placeRoom(
      expandTown(placeRoom(DEFAULT_TOWN_SPEC(), "library", 1, 17), "S", 10),
      "home",
      1,
      25,
    );
    const expectedExpanded = migrateTownSpecToFreeform(expandedEdited);
    await store.save(expandedEdited);

    // Normal save cannot shrink back to DEFAULT_TOWN_SPEC().
    await expect(store.save(DEFAULT_TOWN_SPEC())).rejects.toThrow(TownSpecValidationError);
    expect(await store.load()).toEqual({ spec: expectedExpanded, source: "saved", error: null });

    // Explicit reset writes a timestamped backup of the pre-reset bytes, then restores default at 24x24.
    const bytesBeforeFirstReset = await readFile(townFile);
    const expectedDefault = migrateTownSpecToFreeform(DEFAULT_TOWN_SPEC());
    const resetSpec = await store.reset();
    expect(resetSpec).toEqual(expectedDefault);
    expect(resetSpec.cols).toBe(24);
    expect(resetSpec.rows).toBe(24);
    expect(resetSpec.rows).toBeLessThan(expandedEdited.rows);
    expect(await store.load()).toEqual({
      spec: expectedDefault,
      source: "saved",
      error: null,
    });
    const firstResetBackups = await listBackupFiles(dir, "town", "reset");
    expect(firstResetBackups).toHaveLength(1);
    expect(
      (await readFile(join(dir, firstResetBackups[0] ?? ""))).equals(bytesBeforeFirstReset),
    ).toBe(true);

    // Reset also backs up and replaces a corrupt file and clears error state.
    const corruptBytes = Buffer.from("{corrupt", "utf8");
    await writeFile(townFile, corruptBytes);
    const corruptLoad = await store.load();
    expect(corruptLoad.error).not.toBeNull();
    expect(await listBackupFiles(dir, "town")).toEqual(firstResetBackups);
    const repaired = await store.reset();
    expect(repaired).toEqual(expectedDefault);
    expect(await store.load()).toEqual({
      spec: expectedDefault,
      source: "saved",
      error: null,
    });
    const allResetBackups = await listBackupFiles(dir, "town", "reset");
    expect(allResetBackups).toHaveLength(2);
    const secondResetBackup = allResetBackups.find((name) => !firstResetBackups.includes(name));
    expect(secondResetBackup).toBeDefined();
    expect((await readFile(join(dir, secondResetBackup ?? ""))).equals(corruptBytes)).toBe(true);
    expect(stderr.chunks).toHaveLength(1);
  });

  it("migrates legacy v1 files once from sticky hash to schemaVersion 4 with a backup, copies home assignedBotId onto beds, and keeps reset/default unassigned", async () => {
    const dir = await makeTempDir();
    const v1File = join(dir, "v1-town.json");
    const stderr = spyStderr();

    // Seed a legacy v1 file with 2 unassigned homes (no assignedBotId fields at all).
    const twoHomeSpec = placeRoom(DEFAULT_TOWN_SPEC(), "home", 1, 16);
    const v1RawBytes = Buffer.from(
      `${JSON.stringify({ schemaVersion: 1, spec: twoHomeSpec }, null, 2)}\n`,
      "utf8",
    );
    await writeFile(v1File, v1RawBytes);

    const botIds = ["bot-synth-b", "bot-synth-a", "bot-synth-c"];
    const store = createTownStore(v1File);

    // First load with roster bot ids snapshots sticky-hash assignments onto beds, writes a backup first, and persists v4.
    const migrated = await store.load({ migrateWithBotIds: botIds });
    expect(migrated.source).toBe("saved");
    expect(migrated.error).toBeNull();
    const migratedSpec = asFreeformSpec(migrated.spec);
    const migratedBeds = migratedSpec.items.filter((item) => item.kind === "bed");
    expect(migratedBeds).toHaveLength(2);

    // Expected sticky-hash assignment: sorted bot ids ["bot-synth-a", "bot-synth-b", "bot-synth-c"].
    // First two claim the 2 homes via fnv1a32(id) % 2 linear probing; third gets no home.
    const expectedHomeIndexA = fnv1a32("bot-synth-a") % 2;
    const expectedHomeIndexB =
      fnv1a32("bot-synth-b") % 2 === expectedHomeIndexA
        ? (expectedHomeIndexA + 1) % 2
        : fnv1a32("bot-synth-b") % 2;
    expect(migratedBeds[expectedHomeIndexA]?.assignedBotId).toBe("bot-synth-a");
    expect(migratedBeds[expectedHomeIndexB]?.assignedBotId).toBe("bot-synth-b");

    // Timestamped v1 backup holds the exact pre-migration bytes next to the town file.
    const v1Backups = await listBackupFiles(dir, "v1-town", 1);
    expect(v1Backups).toHaveLength(1);
    const v1BackupBytes = await readFile(join(dir, v1Backups[0] ?? ""));
    expect(v1BackupBytes.equals(v1RawBytes)).toBe(true);

    // Disk file was upgraded to schemaVersion 4 with those exact bed assignments.
    const onDiskAfterMigration: unknown = JSON.parse(await readFile(v1File, "utf8"));
    expect(onDiskAfterMigration).toEqual({
      schemaVersion: 4,
      spec: migratedSpec,
    });

    // Subsequent loads with a different roster do NOT re-migrate, overwrite inode, or create another backup.
    const statAfterV1 = await stat(v1File);
    const secondLoad = await createTownStore(v1File).load({
      migrateWithBotIds: ["bot-other-1", "bot-other-2"],
    });
    expect(secondLoad.spec).toEqual(migratedSpec);
    expect((await stat(v1File)).ino).toBe(statAfterV1.ino);
    expect(await listBackupFiles(dir, "v1-town")).toEqual(v1Backups);

    // Explicit save with a duplicate assignedBotId across two homes is rejected.
    const duplicateSpec: TownSpec = {
      ...twoHomeSpec,
      rooms: twoHomeSpec.rooms.map((room) =>
        room.type === "home" ? { ...room, assignedBotId: "bot-synth-a" } : room,
      ),
    };
    await expect(store.save(duplicateSpec)).rejects.toThrow(/assigned to multiple homes/i);

    // Explicit save that unassigns all homes persists cleanly without adding a backup and stays unassigned on reload.
    const unassignedSaved = asFreeformSpec(await store.save(twoHomeSpec));
    for (const item of unassignedSaved.items) {
      if (item.kind === "bed") {
        expect(item.assignedBotId).toBeUndefined();
      }
    }
    expect(await listBackupFiles(dir, "v1-town")).toEqual(v1Backups);
    const reloadedUnassigned = await createTownStore(v1File).load({ migrateWithBotIds: botIds });
    expect(reloadedUnassigned.spec).toEqual(unassignedSaved);

    // Reset persists the 24x24 default with its single bed unassigned, and stays unassigned on reload.
    const expectedDefault = migrateTownSpecToFreeform(DEFAULT_TOWN_SPEC());
    const afterReset = await store.reset();
    expect(afterReset).toEqual(expectedDefault);
    const reloadedReset = await createTownStore(v1File).load({ migrateWithBotIds: botIds });
    expect(reloadedReset.spec).toEqual(expectedDefault);
    const resetBed = asFreeformSpec(reloadedReset.spec).items.find((item) => item.kind === "bed");
    expect(resetBed?.assignedBotId).toBeUndefined();

    // A v1 file that already has at least one assignedBotId preserves that explicit assignment onto its bed
    // without re-running sticky hash, writes a backup first, and migrates once to schemaVersion 4.
    const partialV1File = join(dir, "partial-v1.json");
    const partialSpec: TownSpec = {
      ...twoHomeSpec,
      rooms: twoHomeSpec.rooms.map((room) =>
        room.id === "home-1" && room.type === "home"
          ? { ...room, assignedBotId: "bot-explicit" }
          : room,
      ),
    };
    const partialRawBytes = Buffer.from(
      `${JSON.stringify({ schemaVersion: 1, spec: partialSpec }, null, 2)}\n`,
      "utf8",
    );
    await writeFile(partialV1File, partialRawBytes);
    const partialLoaded = await createTownStore(partialV1File).load({ migrateWithBotIds: botIds });
    const partialFreeform = asFreeformSpec(partialLoaded.spec);
    expect(partialFreeform).toEqual(migrateTownSpecToFreeform(partialSpec));
    expect(partialFreeform.items.find((item) => item.id === "home-1-bed")?.assignedBotId).toBe(
      "bot-explicit",
    );
    const partialOtherBed = partialFreeform.items.find(
      (item) => item.kind === "bed" && item.id !== "home-1-bed",
    );
    expect(partialOtherBed?.assignedBotId).toBeUndefined();
    const partialBackups = await listBackupFiles(dir, "partial-v1", 1);
    expect(partialBackups).toHaveLength(1);
    expect((await readFile(join(dir, partialBackups[0] ?? ""))).equals(partialRawBytes)).toBe(true);

    expect(stderr.chunks).toEqual([]);
  });

  it("migrates legacy v2 towns with an indoor clock-tower once to schemaVersion 4 with a backup, preserving origin/footprint, dropping it from indoor building groups, and logging once", async () => {
    const dir = await makeTempDir();

    // 1. Standalone v2 clock-tower: writes backup first, keeps origin (1,17), 5x5 footprint, and custom label; compiles without walls.
    const standaloneFile = join(dir, "standalone-v2.json");
    const standaloneSpec: TownSpec = {
      ...DEFAULT_TOWN_SPEC(),
      rooms: [
        ...DEFAULT_TOWN_SPEC().rooms,
        { id: "clock-old", type: "clock-tower", x: 1, y: 17, label: "Old Bell Tower" },
      ],
    };
    const standaloneRawBytes = Buffer.from(
      `${JSON.stringify({ schemaVersion: 2, spec: standaloneSpec }, null, 2)}\n`,
      "utf8",
    );
    await writeFile(standaloneFile, standaloneRawBytes);
    const stderrStandalone = spyStderr();
    const standaloneStore = createTownStore(standaloneFile);

    const expectedStandalone = migrateTownSpecToFreeform(standaloneSpec);
    const migratedStandalone = await standaloneStore.load();
    expect(migratedStandalone).toEqual({
      spec: expectedStandalone,
      source: "saved",
      error: null,
    });
    expect(stderrStandalone.chunks).toHaveLength(1);
    expect(stderrStandalone.chunks[0]).toContain("clock-tower");
    expect(stderrStandalone.chunks[0]).toContain("schemaVersion 2 -> 4");
    expect(stderrStandalone.chunks[0]?.endsWith("\n")).toBe(true);
    expect(stderrStandalone.chunks[0]?.slice(0, -1)).not.toContain("\n");

    const standaloneBackups = await listBackupFiles(dir, "standalone-v2", 2);
    expect(standaloneBackups).toHaveLength(1);
    expect((await readFile(join(dir, standaloneBackups[0] ?? ""))).equals(standaloneRawBytes)).toBe(
      true,
    );

    const onDiskStandalone: unknown = JSON.parse(await readFile(standaloneFile, "utf8"));
    expect(onDiskStandalone).toEqual({ schemaVersion: 4, spec: expectedStandalone });
    const compiledStandalone = compileFreeformTownSpec(asFreeformSpec(migratedStandalone.spec));
    const compiledClockRoom = compiledStandalone.rooms.find((r) => r.id === "clock-old");
    expect(compiledClockRoom).toEqual({
      id: "clock-old",
      type: "clock-tower",
      label: "Old Bell Tower",
      rect: { x: 1, y: 17, width: 5, height: 5 },
    });
    const clockHasWalls = (compiledStandalone.wallSegments ?? []).some(
      (segment) =>
        segment.tile.x >= 1 &&
        segment.tile.x < 6 &&
        segment.tile.y >= 17 &&
        segment.tile.y < 22,
    );
    expect(clockHasWalls).toBe(false);
    assertMigratedTownMatchesPreMigration(standaloneSpec, expectedStandalone);

    // Reloading (same store and fresh store) does not rewrite inode, add another backup, or log again.
    const statAfterStandalone = await stat(standaloneFile);
    expect(await standaloneStore.load()).toEqual(migratedStandalone);
    expect(await createTownStore(standaloneFile).load()).toEqual(migratedStandalone);
    expect((await stat(standaloneFile)).ino).toBe(statAfterStandalone.ino);
    expect(await listBackupFiles(dir, "standalone-v2")).toEqual(standaloneBackups);
    expect(stderrStandalone.chunks).toHaveLength(1);
    vi.restoreAllMocks();

    // 2. Grouped v2 clock-tower bridging indoor rooms: drops both clock-towers from buildingGroup,
    // backs up the original v2 bytes first, and persists schemaVersion 4 with outdoor clock-towers.
    const groupedFile = join(dir, "grouped-v2.json");
    const baseWide: TownSpec = { ...DEFAULT_TOWN_SPEC(), cols: 28, rows: 32 };
    const legacyGroupedRawSpec = {
      ...baseWide,
      rooms: [
        ...baseWide.rooms,
        { id: "lib-a", type: "library", x: 1, y: 17, buildingGroup: "civic-strip" },
        { id: "cafe-a", type: "cafe", x: 6, y: 17, buildingGroup: "civic-strip" },
        { id: "clock-bridge", type: "clock-tower", x: 11, y: 17, buildingGroup: "civic-strip" },
        { id: "gym-a", type: "gym", x: 16, y: 17, buildingGroup: "civic-strip" },
        { id: "post-a", type: "post-office", x: 21, y: 17, buildingGroup: "civic-strip" },
        { id: "rev-solo", type: "review-desk", x: 1, y: 24, buildingGroup: "pair-group" },
        { id: "clock-pair", type: "clock-tower", x: 6, y: 24, buildingGroup: "pair-group" },
      ],
    };
    const groupedRawBytes = Buffer.from(
      `${JSON.stringify({ schemaVersion: 2, spec: legacyGroupedRawSpec }, null, 2)}\n`,
      "utf8",
    );
    await writeFile(groupedFile, groupedRawBytes);
    const stderrGrouped = spyStderr();
    const groupedStore = createTownStore(groupedFile);

    const migratedGrouped = await groupedStore.load();
    expect(migratedGrouped.source).toBe("saved");
    expect(migratedGrouped.error).toBeNull();
    const migratedGroupedSpec = asFreeformSpec(migratedGrouped.spec);

    const groupedBackups = await listBackupFiles(dir, "grouped-v2", 2);
    expect(groupedBackups).toHaveLength(1);
    expect((await readFile(join(dir, groupedBackups[0] ?? ""))).equals(groupedRawBytes)).toBe(true);

    // Compiles cleanly with no walls on either clock-tower and intact indoor walls on the flanking wings.
    const compiledGrouped = compileFreeformTownSpec(migratedGroupedSpec);
    expect(compiledGrouped.rooms.find((r) => r.id === "clock-bridge")?.rect).toEqual({
      x: 11,
      y: 17,
      width: 5,
      height: 5,
    });
    expect(compiledGrouped.rooms.find((r) => r.id === "clock-pair")?.rect).toEqual({
      x: 6,
      y: 24,
      width: 5,
      height: 5,
    });
    expect(
      (compiledGrouped.wallSegments ?? []).some(
        (segment) =>
          (segment.tile.x >= 11 &&
            segment.tile.x < 16 &&
            segment.tile.y >= 17 &&
            segment.tile.y < 22) ||
          (segment.tile.x >= 6 &&
            segment.tile.x < 11 &&
            segment.tile.y >= 24 &&
            segment.tile.y < 29),
      ),
    ).toBe(false);
    expect(stderrGrouped.chunks).toHaveLength(1);
    expect(stderrGrouped.chunks[0]).toContain("dropped from 2 indoor building groups");
    expect(stderrGrouped.chunks[0]).toContain("schemaVersion 2 -> 4");

    const onDiskGrouped: unknown = JSON.parse(await readFile(groupedFile, "utf8"));
    expect(onDiskGrouped).toEqual({ schemaVersion: 4, spec: migratedGroupedSpec });
    expect(await createTownStore(groupedFile).load()).toEqual(migratedGrouped);
    expect(await listBackupFiles(dir, "grouped-v2")).toEqual(groupedBackups);
    expect(stderrGrouped.chunks).toHaveLength(1);
    vi.restoreAllMocks();

    // 3. v2 town without any clock-tower migrates once to schemaVersion 4 with a backup and no stderr noise.
    const v2NoClockFile = join(dir, "v2-no-clock.json");
    const v2NoClockRawBytes = Buffer.from(
      `${JSON.stringify({ schemaVersion: 2, spec: DEFAULT_TOWN_SPEC() }, null, 2)}\n`,
      "utf8",
    );
    await writeFile(v2NoClockFile, v2NoClockRawBytes);
    const stderrNoClock = spyStderr();
    const expectedDefault = migrateTownSpecToFreeform(DEFAULT_TOWN_SPEC());
    const loadedNoClock = await createTownStore(v2NoClockFile).load();
    expect(loadedNoClock).toEqual({ spec: expectedDefault, source: "saved", error: null });
    expect(JSON.parse(await readFile(v2NoClockFile, "utf8"))).toEqual({
      schemaVersion: 4,
      spec: expectedDefault,
    });
    const noClockBackups = await listBackupFiles(dir, "v2-no-clock", 2);
    expect(noClockBackups).toHaveLength(1);
    expect((await readFile(join(dir, noClockBackups[0] ?? ""))).equals(v2NoClockRawBytes)).toBe(
      true,
    );
    const statAfterNoClock = await stat(v2NoClockFile);
    expect(await createTownStore(v2NoClockFile).load()).toEqual(loadedNoClock);
    expect((await stat(v2NoClockFile)).ino).toBe(statAfterNoClock.ino);
    expect(await listBackupFiles(dir, "v2-no-clock")).toEqual(noClockBackups);
    expect(stderrNoClock.chunks).toEqual([]);
    vi.restoreAllMocks();

    // 4. v3 town with a clock-tower illegally carrying buildingGroup is rejected without touching disk or writing a backup.
    const illegalV3File = join(dir, "illegal-v3.json");
    const illegalV3Raw = `${JSON.stringify(
      {
        schemaVersion: 3,
        spec: {
          ...DEFAULT_TOWN_SPEC(),
          rooms: [
            ...DEFAULT_TOWN_SPEC().rooms,
            { id: "clock-bad", type: "clock-tower", x: 1, y: 17, buildingGroup: "illegal" },
          ],
        },
      },
      null,
      2,
    )}\n`;
    await writeFile(illegalV3File, illegalV3Raw, "utf8");
    const stderrIllegalV3 = spyStderr();
    const illegalResult = await createTownStore(illegalV3File).load();
    expect(illegalResult.spec).toBeNull();
    expect(illegalResult.source).toBe("default");
    expect(illegalResult.error).toMatch(
      /Outdoor room "clock-bad" \(clock-tower\) cannot belong to buildingGroup/i,
    );
    expect(illegalResult.error).not.toContain(dir);
    expect(stderrIllegalV3.chunks).toHaveLength(1);
    expect(await readFile(illegalV3File, "utf8")).toBe(illegalV3Raw);
    expect(await listBackupFiles(dir, "illegal-v3")).toEqual([]);
    vi.restoreAllMocks();

    // 5. v1 town with BOTH unassigned homes AND a grouped clock-tower defers persistence until bot ids arrive
    // (returning schema 4 in memory without writing a backup), then backs up original v1 bytes and persists v4.
    const v1BothFile = join(dir, "v1-both.json");
    const v1BothRawSpec = {
      ...DEFAULT_TOWN_SPEC(),
      rooms: [
        ...DEFAULT_TOWN_SPEC().rooms,
        { id: "lib-v1", type: "library", x: 1, y: 17, buildingGroup: "v1-group" },
        { id: "clock-v1", type: "clock-tower", x: 6, y: 17, buildingGroup: "v1-group" },
      ],
    };
    const v1BothBytes = Buffer.from(
      `${JSON.stringify({ schemaVersion: 1, spec: v1BothRawSpec }, null, 2)}\n`,
      "utf8",
    );
    await writeFile(v1BothFile, v1BothBytes);
    const stderrV1Both = spyStderr();
    const v1BothStore = createTownStore(v1BothFile);

    const startupLoad = await v1BothStore.load();
    expect(startupLoad.error).toBeNull();
    expect(isFreeformTownSpec(asFreeformSpec(startupLoad.spec))).toBe(true);
    expect((await readFile(v1BothFile)).equals(v1BothBytes)).toBe(true);
    expect(await listBackupFiles(dir, "v1-both")).toEqual([]);
    expect(stderrV1Both.chunks).toEqual([]);

    const pollLoad = await v1BothStore.load({ migrateWithBotIds: ["bot-synth-1"] });
    expect(pollLoad.error).toBeNull();
    const pollSpec = asFreeformSpec(pollLoad.spec);
    const migratedBed = pollSpec.items.find((item) => item.kind === "bed");
    expect(migratedBed?.assignedBotId).toBe("bot-synth-1");
    expect(pollSpec.regions?.find((r) => r.id === "clock-v1")?.rect).toEqual({
      x: 6,
      y: 17,
      width: 5,
      height: 5,
    });
    const v1BothBackups = await listBackupFiles(dir, "v1-both", 1);
    expect(v1BothBackups).toHaveLength(1);
    expect((await readFile(join(dir, v1BothBackups[0] ?? ""))).equals(v1BothBytes)).toBe(true);
    expect(JSON.parse(await readFile(v1BothFile, "utf8"))).toEqual({
      schemaVersion: 4,
      spec: pollSpec,
    });
    expect(stderrV1Both.chunks).toHaveLength(1);
    expect(stderrV1Both.chunks[0]).toContain("schemaVersion 1 -> 4");
    vi.restoreAllMocks();

    // 6. Read-only directory during migration fails on backup write BEFORE touching the original file,
    // logs one stderr warning, and still returns the in-memory migrated schema 4 spec cleanly.
    const roDir = join(dir, "readonly-migration");
    await mkdir(roDir);
    const roFile = join(roDir, "town.json");
    const roRawBytes = Buffer.from(
      `${JSON.stringify({ schemaVersion: 2, spec: standaloneSpec }, null, 2)}\n`,
      "utf8",
    );
    await writeFile(roFile, roRawBytes);
    await chmod(roDir, 0o500);
    const stderrRo = spyStderr();
    try {
      const roStore = createTownStore(roFile);
      const firstRo = await roStore.load();
      const secondRo = await roStore.load();
      expect(firstRo).toEqual({ spec: expectedStandalone, source: "saved", error: null });
      expect(secondRo).toEqual(firstRo);
      expect(stderrRo.chunks).toHaveLength(1);
      expect(stderrRo.chunks[0]).toContain("migration warning");
      expect((await readFile(roFile)).equals(roRawBytes)).toBe(true);
    } finally {
      await chmod(roDir, 0o700);
    }
    expect(await readdir(roDir)).toEqual(["town.json"]);
  });

  it("migrates schema 3 default 24x24 and checked-in 11-room no-home fixture on temp files with backups first and exact pre-migration compile fidelity", async () => {
    const dir = await makeTempDir();
    const stderr = spyStderr();

    // 1. Default 24x24 v3 town with an assigned home on a temp file.
    const defaultDir = join(dir, "default-v3");
    await mkdir(defaultDir);
    const defaultFile = join(defaultDir, "town.json");
    const defaultAssignedSpec: TownSpec = {
      ...DEFAULT_TOWN_SPEC(),
      rooms: DEFAULT_TOWN_SPEC().rooms.map((room) =>
        room.type === "home" ? { ...room, assignedBotId: "bot-synth-home-owner" } : room,
      ),
    };
    const defaultRawBytes = Buffer.from(
      `${JSON.stringify({ schemaVersion: 3, spec: defaultAssignedSpec }, null, 2)}\n`,
      "utf8",
    );
    await writeFile(defaultFile, defaultRawBytes);

    const defaultStore = createTownStore(defaultFile);
    const [concurrentA, concurrentB] = await Promise.all([defaultStore.load(), defaultStore.load()]);
    expect(concurrentA.error).toBeNull();
    expect(concurrentB).toEqual(concurrentA);
    const migratedDefault = asFreeformSpec(concurrentA.spec);

    // Backup holds exact original v3 bytes and only one backup is created even under concurrent loads.
    const defaultBackups = await listBackupFiles(defaultDir, "town", 3);
    expect(defaultBackups).toHaveLength(1);
    expect((await readFile(join(defaultDir, defaultBackups[0] ?? ""))).equals(defaultRawBytes)).toBe(
      true,
    );
    expect(JSON.parse(await readFile(defaultFile, "utf8"))).toEqual({
      schemaVersion: 4,
      spec: migratedDefault,
    });

    // Home assignedBotId copied onto that home's bed.
    expect(migratedDefault.items.find((item) => item.id === "home-1-bed")?.assignedBotId).toBe(
      "bot-synth-home-owner",
    );
    assertMigratedTownMatchesPreMigration(defaultAssignedSpec, migratedDefault);

    // Reloading is idempotent (same inode, same single backup).
    const statDefault = await stat(defaultFile);
    expect(await createTownStore(defaultFile).load()).toEqual(concurrentA);
    expect((await stat(defaultFile)).ino).toBe(statDefault.ino);
    expect(await listBackupFiles(defaultDir, "town")).toEqual(defaultBackups);

    // 2. Checked-in 11-room no-home v3 fixture copied to a temp file (fixture itself stays untouched).
    const fixtureDir = join(dir, "eleven-room-v3");
    await mkdir(fixtureDir);
    const fixtureTempFile = join(fixtureDir, "town.json");
    const fixtureRawBytes = await readFile(ELEVEN_ROOM_NO_HOME_FIXTURE);
    const parsedFixtureEnvelope: unknown = JSON.parse(fixtureRawBytes.toString("utf8"));
    expect(parsedFixtureEnvelope).toMatchObject({ schemaVersion: 3 });
    const fixtureV3Spec = validateTownSpec(
      typeof parsedFixtureEnvelope === "object" &&
        parsedFixtureEnvelope !== null &&
        "spec" in parsedFixtureEnvelope
        ? parsedFixtureEnvelope.spec
        : null,
    );
    expect(fixtureV3Spec.rooms).toHaveLength(11);
    expect(fixtureV3Spec.rooms.filter((room) => room.type === "home")).toHaveLength(0);

    await writeFile(fixtureTempFile, fixtureRawBytes);
    const fixtureStore = createTownStore(fixtureTempFile);
    const migratedFixtureResult = await fixtureStore.load();
    expect(migratedFixtureResult.source).toBe("saved");
    expect(migratedFixtureResult.error).toBeNull();
    const migratedFixture = asFreeformSpec(migratedFixtureResult.spec);

    // Backup contains exact original bytes of the 11-room fixture.
    const fixtureBackups = await listBackupFiles(fixtureDir, "town", 3);
    expect(fixtureBackups).toHaveLength(1);
    expect((await readFile(join(fixtureDir, fixtureBackups[0] ?? ""))).equals(fixtureRawBytes)).toBe(
      true,
    );
    expect(JSON.parse(await readFile(fixtureTempFile, "utf8"))).toEqual({
      schemaVersion: 4,
      spec: migratedFixture,
    });

    // Floors, blocked wall edges, and item footprints match pre-migration compile exactly.
    assertMigratedTownMatchesPreMigration(fixtureV3Spec, migratedFixture);
    expect(migratedFixture.regions).toHaveLength(11);
    expect(migratedFixture.items.filter((item) => item.kind === "bed")).toHaveLength(0);

    // Role objects exist for all stamped furniture in the 11-room fixture.
    const fixtureRoles = new Set(
      migratedFixture.items
        .map((item) => ITEM_CATALOG[item.kind].role)
        .filter((role): role is NonNullable<typeof role> => role !== null),
    );
    expect(fixtureRoles).toEqual(
      new Set(["work", "collaborate", "rest", "clock-tower", "review", "post-office", "cafe", "waiting"]),
    );

    // Reloading is idempotent (same inode, same single backup).
    const statFixture = await stat(fixtureTempFile);
    expect(await createTownStore(fixtureTempFile).load()).toEqual(migratedFixtureResult);
    expect((await stat(fixtureTempFile)).ino).toBe(statFixture.ino);
    expect(await listBackupFiles(fixtureDir, "town")).toEqual(fixtureBackups);
    expect(stderr.chunks).toEqual([]);
  });

  it("migrates a synthetic schema 3 temp town whose indoor south door lands on a promoted park bench-seat while preserving homes, bed assignments, owner-subtitle inputs, and solid door rejection", async () => {
    const dir = await makeTempDir();
    const stderr = spyStderr();
    const townFile = join(dir, "town.json");

    const syntheticV3Spec = buildOfficeDoorOnParkBenchTownSpec();
    const rawV3Bytes = Buffer.from(
      `${JSON.stringify({ schemaVersion: 3, spec: syntheticV3Spec }, null, 2)}\n`,
      "utf8",
    );
    await writeFile(townFile, rawV3Bytes);

    const loaded = await createTownStore(townFile).load();
    expect(loaded.source).toBe("saved");
    expect(loaded.error).toBeNull();
    expect(stderr.chunks).toEqual([]);

    const migrated = asFreeformSpec(loaded.spec);
    assertMigratedTownMatchesPreMigration(syntheticV3Spec, migrated);

    // Backup preserves exact original v3 bytes; schema 4 persisted to disk; reload is idempotent.
    const backups = await listBackupFiles(dir, "town", 3);
    expect(backups).toHaveLength(1);
    expect((await readFile(join(dir, backups[0] ?? ""))).equals(rawV3Bytes)).toBe(true);
    expect(JSON.parse(await readFile(townFile, "utf8"))).toEqual({
      schemaVersion: 4,
      spec: migrated,
    });
    const statAfterMigrate = await stat(townFile);
    expect(await createTownStore(townFile).load()).toEqual(loaded);
    expect((await stat(townFile)).ino).toBe(statAfterMigrate.ino);

    // Compiled town keeps the office south door open onto the walkable promoted bench-seat rest station.
    const compiled = compileFreeformTownSpec(migrated);
    expect(migrated.doors).toContainEqual({ x: 5, y: 7, edge: "south" });
    expect(compiled.walkableTileKeys.has("5,8")).toBe(true);
    expect(getWalkableNeighbors(compiled, { x: 5, y: 7 })).toContainEqual({ x: 5, y: 8 });

    const landingBench = migrated.items.find(
      (item) => item.origin.x === 5 && item.origin.y === 8,
    );
    expect(landingBench?.kind).toBe("bench-seat");
    expect(landingBench !== undefined ? ITEM_CATALOG[landingBench.kind].role : null).toBe("rest");
    expect(
      compiled.slots.find(
        (slot) =>
          slot.kind === "bench-seat" &&
          slot.tile.x === 5 &&
          slot.tile.y === 8 &&
          slot.itemId === landingBench?.id,
      ),
    ).toBeDefined();

    // Homes, bed assignedBotId, and compiled region owner-subtitle inputs survive migration.
    const homeRegions = townMapRegions(compiled).filter((region) => region.roomType === "home");
    expect(homeRegions.map((region) => ({ id: region.id, label: region.label }))).toEqual([
      { id: "home-alpha", label: "Home 1" },
      { id: "home-open", label: "Home 2" },
    ]);
    const beds = compiled.furniture.filter((item) => item.kind === "bed");
    const alphaRegion = homeRegions.find((region) => region.id === "home-alpha");
    const openRegion = homeRegions.find((region) => region.id === "home-open");
    expect(alphaRegion).toBeDefined();
    expect(openRegion).toBeDefined();
    if (alphaRegion !== undefined && openRegion !== undefined) {
      const alphaBed = beds.find((bed) => isTileInRect(bed.origin, alphaRegion.rect));
      const openBed = beds.find((bed) => isTileInRect(bed.origin, openRegion.rect));
      expect(alphaBed?.assignedBotId).toBe("bot-synth-alpha");
      expect(openBed?.assignedBotId).toBeUndefined();
      expect(
        compiled.slots.find((slot) => slot.kind === "bedside" && slot.itemId === alphaBed?.id)
          ?.assignedBotId,
      ).toBe("bot-synth-alpha");
    }

    // A solid item on the same door landing tile (5,8) is still rejected both directly and on load.
    const blockedSpec = withSolidTreeAtTile(migrated, { x: 5, y: 8 }, "solid-tree-blocking-door");
    let caughtBlocked: unknown;
    try {
      validateFreeformTownSpec(blockedSpec);
    } catch (error) {
      caughtBlocked = error;
    }
    expect(caughtBlocked).toBeInstanceOf(TownSpecValidationError);
    if (caughtBlocked instanceof TownSpecValidationError) {
      expect(caughtBlocked.detail).toEqual({ code: "disconnected-door", reason: "blocked" });
    }

    const blockedFile = join(dir, "blocked-door-v4.json");
    const blockedRaw = `${JSON.stringify({ schemaVersion: 4, spec: blockedSpec }, null, 2)}\n`;
    await writeFile(blockedFile, blockedRaw, "utf8");
    const blockedLoad = await createTownStore(blockedFile).load();
    expect(blockedLoad.spec).toBeNull();
    expect(blockedLoad.source).toBe("default");
    expect(blockedLoad.error).toMatch(/blocked by item "solid-tree-blocking-door"/i);
    expect(await readFile(blockedFile, "utf8")).toBe(blockedRaw);
    expect(stderr.chunks).toHaveLength(1);
  });

  it("persists and reloads schema 4 freeform specs atomically without a backup while rejecting invalid v4 files without touching disk", async () => {
    const dir = await makeTempDir();
    const townFile = join(dir, "freeform-town.json");
    const stderr = spyStderr();
    const store = createTownStore(townFile);

    const freeformSpec: FreeformTownSpec = {
      cols: 12,
      rows: 10,
      floors: [
        { x: 2, y: 2, kind: "house-wood" },
        { x: 3, y: 2, kind: "house-wood" },
        { x: 4, y: 2, kind: "house-wood" },
        { x: 2, y: 3, kind: "house-wood" },
        { x: 3, y: 3, kind: "house-wood" },
        { x: 4, y: 3, kind: "house-wood" },
        { x: 2, y: 4, kind: "house-wood" },
        { x: 3, y: 4, kind: "house-wood" },
        { x: 4, y: 4, kind: "house-wood" },
        { x: 3, y: 5, kind: "path" },
      ],
      wallEdges: [{ x: 3, y: 2, edge: "east", kind: "partition" }],
      doors: [{ x: 3, y: 4, edge: "south" }],
      items: [
        {
          id: "bed-main",
          kind: "bed",
          origin: { x: 4, y: 2 },
          footprint: { width: 1, height: 2 },
          facing: "south",
          assignedBotId: "bot-synth-1",
        },
        {
          id: "desk-main",
          kind: "desk",
          origin: { x: 3, y: 3 },
          footprint: { width: 1, height: 1 },
          facing: "west",
          assignedBotId: "bot-synth-1",
        },
      ],
      regions: [
        {
          id: "cottage-1",
          label: "Cottage",
          rect: { x: 2, y: 2, width: 3, height: 3 },
        },
      ],
    };

    const saved = await store.save(freeformSpec);
    expect(saved).toEqual(freeformSpec);
    expect(isFreeformTownSpec(saved)).toBe(true);
    expect(await listBackupFiles(dir, "freeform-town")).toEqual([]);

    const onDisk: unknown = JSON.parse(await readFile(townFile, "utf8"));
    expect(onDisk).toEqual({
      schemaVersion: 4,
      spec: freeformSpec,
    });

    const reloaded = await createTownStore(townFile).load({
      migrateWithBotIds: ["bot-synth-2"],
    });
    expect(reloaded).toEqual({
      spec: freeformSpec,
      source: "saved",
      error: null,
    });
    expect(await listBackupFiles(dir, "freeform-town")).toEqual([]);
    expect(stderr.chunks).toEqual([]);

    if (reloaded.spec === null || !isFreeformTownSpec(reloaded.spec)) {
      throw new Error("Expected reloaded FreeformTownSpec");
    }
    const compiled = compileFreeformTownSpec(reloaded.spec);
    expect(compiled.cols).toBe(12);
    expect(compiled.rows).toBe(10);
    expect(compiled.slots.some((slot) => slot.kind === "desk-seat")).toBe(true);
    expect(compiled.slots.some((slot) => slot.kind === "bedside")).toBe(true);
    expect(compiled.regions).toEqual(freeformSpec.regions);

    // Invalid schema 4 file (disconnected door floating on grass) fails loudly, leaves file untouched, and writes no backup.
    const invalidV4File = join(dir, "invalid-v4.json");
    const invalidV4Raw = `${JSON.stringify(
      {
        schemaVersion: 4,
        spec: {
          ...freeformSpec,
          doors: [...freeformSpec.doors, { x: 8, y: 8, edge: "north" }],
        },
      },
      null,
      2,
    )}\n`;
    await writeFile(invalidV4File, invalidV4Raw, "utf8");
    const badLoad = await createTownStore(invalidV4File).load();
    expect(badLoad.spec).toBeNull();
    expect(badLoad.source).toBe("default");
    expect(badLoad.error).toMatch(/not connected to a wall edge/i);
    expect(await readFile(invalidV4File, "utf8")).toBe(invalidV4Raw);
    expect(await listBackupFiles(dir, "invalid-v4")).toEqual([]);
    expect(stderr.chunks).toHaveLength(1);
  });

  it("never overwrites a pre-existing backup file on timestamp collision and only rewrites the town file after a unique backup succeeds", async () => {
    const dir = await makeTempDir();
    const frozenIso = "2026-11-30T13:22:00.123Z";
    const expectedStamp = "20261130T132200123Z";

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(frozenIso));

    try {
      // 1. Pre-existing files at the first two candidate paths stay untouched (same bytes & inode);
      // load() writes the next uniquely suffixed backup and then rewrites town.json to schemaVersion 4.
      const collisionDir = join(dir, "collision-retry");
      await mkdir(collisionDir);
      const townFile = join(collisionDir, "town.json");
      const originalSpec = DEFAULT_TOWN_SPEC();
      const originalBytes = Buffer.from(
        `${JSON.stringify({ schemaVersion: 3, spec: originalSpec }, null, 2)}\n`,
        "utf8",
      );
      await writeFile(townFile, originalBytes);

      const firstCandidate = join(collisionDir, `town.backup-v3-${expectedStamp}.json`);
      const secondCandidate = join(collisionDir, `town.backup-v3-${expectedStamp}-1.json`);
      const expectedNewBackup = join(collisionDir, `town.backup-v3-${expectedStamp}-2.json`);
      const sentinel0 = Buffer.from('{"preexisting":"backup-0"}\n', "utf8");
      const sentinel1 = Buffer.from('{"preexisting":"backup-1"}\n', "utf8");
      await writeFile(firstCandidate, sentinel0);
      await writeFile(secondCandidate, sentinel1);
      const ino0Before = (await stat(firstCandidate)).ino;
      const ino1Before = (await stat(secondCandidate)).ino;

      const stderr = spyStderr();
      const loaded = await createTownStore(townFile).load();
      const expectedMigrated = migrateTownSpecToFreeform(originalSpec);

      expect(loaded).toEqual({
        spec: expectedMigrated,
        source: "saved",
        error: null,
      });
      expect(stderr.chunks).toEqual([]);

      // Both pre-existing candidate backup files are completely untouched.
      expect((await readFile(firstCandidate)).equals(sentinel0)).toBe(true);
      expect((await stat(firstCandidate)).ino).toBe(ino0Before);
      expect((await readFile(secondCandidate)).equals(sentinel1)).toBe(true);
      expect((await stat(secondCandidate)).ino).toBe(ino1Before);

      // The uniquely suffixed new backup holds the exact original v3 bytes, and town.json is now v4.
      expect((await readFile(expectedNewBackup)).equals(originalBytes)).toBe(true);
      expect(await listBackupFiles(collisionDir, "town", 3)).toEqual([
        `town.backup-v3-${expectedStamp}-1.json`,
        `town.backup-v3-${expectedStamp}-2.json`,
        `town.backup-v3-${expectedStamp}.json`,
      ]);
      expect(JSON.parse(await readFile(townFile, "utf8"))).toEqual({
        schemaVersion: 4,
        spec: expectedMigrated,
      });
      vi.restoreAllMocks();

      // 2. When every candidate backup path already exists, none are overwritten and the original
      // town file stays untouched on disk because backup creation failed before the rewrite.
      const exhaustedDir = join(dir, "collision-exhausted");
      await mkdir(exhaustedDir);
      const exhaustedTownFile = join(exhaustedDir, "town.json");
      await writeFile(exhaustedTownFile, originalBytes);

      const sentinelByPath = new Map<string, Buffer>();
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const suffix = attempt === 0 ? "" : `-${attempt}`;
        const candidatePath = join(
          exhaustedDir,
          `town.backup-v3-${expectedStamp}${suffix}.json`,
        );
        const sentinel = Buffer.from(`preexisting-sentinel-${attempt}\n`, "utf8");
        await writeFile(candidatePath, sentinel);
        sentinelByPath.set(candidatePath, sentinel);
      }

      const stderrExhausted = spyStderr();
      const exhaustedLoaded = await createTownStore(exhaustedTownFile).load();
      expect(exhaustedLoaded).toEqual({
        spec: expectedMigrated,
        source: "saved",
        error: null,
      });
      expect(stderrExhausted.chunks).toHaveLength(1);
      expect(stderrExhausted.chunks[0]).toContain("migration warning");

      // Original town file was NOT rewritten because the new backup never succeeded.
      expect((await readFile(exhaustedTownFile)).equals(originalBytes)).toBe(true);
      for (const [candidatePath, expectedSentinel] of sentinelByPath) {
        expect((await readFile(candidatePath)).equals(expectedSentinel)).toBe(true);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("writes an exclusive timestamped backup before townStore.reset() overwrites an existing file, skips backup when missing, and keeps save() backup-free", async () => {
    const dir = await makeTempDir();
    const expectedDefault = migrateTownSpecToFreeform(DEFAULT_TOWN_SPEC());

    // 1. Reset when no town file exists writes the default town and writes NO backup.
    const missingDir = join(dir, "reset-missing");
    const missingTownFile = join(missingDir, "town.json");
    const missingStore = createTownStore(missingTownFile);
    expect(await missingStore.reset()).toEqual(expectedDefault);
    expect(await readdir(missingDir)).toEqual(["town.json"]);
    expect(await listBackupFiles(missingDir, "town")).toEqual([]);

    // 2. Ordinary save stays backup-free.
    const edited = placeRoom(DEFAULT_TOWN_SPEC(), "library", 1, 17);
    const saved = await missingStore.save(edited);
    expect(saved).toEqual(migrateTownSpecToFreeform(edited));
    expect(await readdir(missingDir)).toEqual(["town.json"]);
    expect(await listBackupFiles(missingDir, "town")).toEqual([]);

    // 3. Reset with an existing file writes an exclusive timestamped backup (mode 0o600) with exact pre-reset bytes,
    // retrying on collision without touching pre-existing backup files.
    const frozenIso = "2026-11-30T15:30:00.456Z";
    const expectedStamp = "20261130T153000456Z";
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(frozenIso));
    try {
      const preResetBytes = await readFile(missingTownFile);
      const preexistingCandidate = join(missingDir, `town.backup-reset-${expectedStamp}.json`);
      const sentinel = Buffer.from('{"preexisting":"reset-backup"}\n', "utf8");
      await writeFile(preexistingCandidate, sentinel);
      const sentinelIno = (await stat(preexistingCandidate)).ino;

      const resetResult = await missingStore.reset();
      expect(resetResult).toEqual(expectedDefault);
      expect(JSON.parse(await readFile(missingTownFile, "utf8"))).toEqual({
        schemaVersion: 4,
        spec: expectedDefault,
      });

      // Pre-existing candidate untouched; new suffixed backup holds exact pre-reset bytes with mode 0o600.
      expect((await readFile(preexistingCandidate)).equals(sentinel)).toBe(true);
      expect((await stat(preexistingCandidate)).ino).toBe(sentinelIno);
      const suffixedBackup = join(missingDir, `town.backup-reset-${expectedStamp}-1.json`);
      expect((await readFile(suffixedBackup)).equals(preResetBytes)).toBe(true);
      expect((await stat(suffixedBackup)).mode & 0o777).toBe(0o600);
      expect(await listBackupFiles(missingDir, "town", "reset")).toEqual([
        `town.backup-reset-${expectedStamp}-1.json`,
        `town.backup-reset-${expectedStamp}.json`,
      ]);
    } finally {
      vi.useRealTimers();
    }

    // 4. If writing the reset backup fails (read-only directory), reset() rejects and leaves the existing town untouched.
    const roDir = join(dir, "reset-readonly");
    await mkdir(roDir);
    const roTownFile = join(roDir, "town.json");
    const customBytes = Buffer.from(
      `${JSON.stringify({ schemaVersion: 4, spec: saved }, null, 2)}\n`,
      "utf8",
    );
    await writeFile(roTownFile, customBytes);
    await chmod(roDir, 0o500);
    try {
      await expect(createTownStore(roTownFile).reset()).rejects.toThrow();
      expect((await readFile(roTownFile)).equals(customBytes)).toBe(true);
    } finally {
      await chmod(roDir, 0o700);
    }
    expect(await readdir(roDir)).toEqual(["town.json"]);
  });

  it("loads a temp copy of the live Schema 4 town fixture without rewriting or creating a backup and re-serializes identically", async () => {
    const dir = await makeTempDir();
    const townFile = join(dir, "town.json");
    const fixtureBytes = await readFile(LIVE_V4_TOWN_FIXTURE);
    await writeFile(townFile, fixtureBytes);
    const beforeStat = await stat(townFile);
    const stderr = spyStderr();

    const store = createTownStore(townFile);
    const loaded = await store.load();
    expect(loaded.source).toBe("saved");
    expect(loaded.error).toBeNull();
    expect(stderr.chunks).toEqual([]);

    const spec = asFreeformSpec(loaded.spec);
    const afterStat = await stat(townFile);
    const afterBytes = await readFile(townFile);
    expect(afterStat.ino).toBe(beforeStat.ino);
    expect(afterBytes.equals(fixtureBytes)).toBe(true);
    expect(await readdir(dir)).toEqual(["town.json"]);
    expect(await listBackupFiles(dir, "town")).toEqual([]);

    const reserialized = `${JSON.stringify({ schemaVersion: 4, spec }, null, 2)}\n`;
    expect(reserialized).toBe(fixtureBytes.toString("utf8"));
  });

  it("persists floor looks, placed walls, wallLooks, and rotated items across save/load, ignores bad values on load, and clears all new fields on reset()", async () => {
    const dir = await makeTempDir();
    const townFile = join(dir, "town.json");
    const store = createTownStore(townFile);

    let custom = DEFAULT_FREEFORM_TOWN_SPEC();
    custom = setFreeformFloorLook(custom, { x: 1, y: 1 }, { material: "wood", color: "#a8825a" });
    custom = setFreeformWallEdge(
      custom,
      { x: 8, y: 19, edge: "north" },
      true,
      { style: "window", palette: "cafe" },
    );
    custom = setFreeformWallLook(
      custom,
      { x: 1, y: 1, edge: "north" },
      { style: "window", palette: "library" },
    );
    custom = rotateFreeformItem(custom, "home-1-sofa");

    const saved = await store.save(custom);
    const reloaded = await store.load();
    expect(reloaded.error).toBeNull();
    expect(reloaded.source).toBe("saved");
    expect(reloaded.spec).toEqual(saved);
    expect(reloaded.spec?.floors.find((f) => f.x === 1 && f.y === 1)).toEqual({
      x: 1,
      y: 1,
      kind: "office-carpet",
      material: "wood",
      color: "#a8825a",
    });
    expect(reloaded.spec?.wallEdges).toEqual([
      { x: 8, y: 19, edge: "north", kind: "shell", style: "window", palette: "cafe" },
    ]);
    expect(reloaded.spec?.wallLooks).toEqual([
      { x: 1, y: 1, edge: "north", style: "window", palette: "library" },
    ]);
    expect(reloaded.spec?.items.find((item) => item.id === "home-1-sofa")).toMatchObject({
      facing: "west",
      footprint: { width: 1, height: 2 },
    });

    // Inject bad optional values and an orphan wallLook directly on disk -> load succeeds and drops bad entries.
    const rawWithBad = {
      schemaVersion: 4,
      spec: {
        ...saved,
        floors: saved.floors.map((cell, index) =>
          index === 0 ? { ...cell, material: "lava", color: "bad-hex" } : cell,
        ),
        wallLooks: [
          { x: 1, y: 1, edge: "north", style: "window", palette: "library" },
          { x: 0, y: 0, edge: "north", style: "window" },
        ],
      },
    };
    await writeFile(townFile, `${JSON.stringify(rawWithBad, null, 2)}\n`, "utf8");

    const stderr = spyStderr();
    const loadedWithBad = await store.load();
    expect(loadedWithBad.error).toBeNull();
    expect(loadedWithBad.source).toBe("saved");
    expect(loadedWithBad.spec?.wallLooks).toEqual([
      { x: 1, y: 1, edge: "north", style: "window", palette: "library" },
    ]);
    expect(stderr.chunks).toHaveLength(1);

    // Reset to Default writes a backup and clears all new fields back to the clean default town.
    const resetSpec = await store.reset();
    expect(resetSpec).toEqual(DEFAULT_FREEFORM_TOWN_SPEC());
    expect(resetSpec.wallEdges).toEqual([]);
    expect("wallLooks" in resetSpec).toBe(false);
    expect(resetSpec.floors.every((f) => f.material === undefined && f.color === undefined)).toBe(
      true,
    );
    expect(await listBackupFiles(dir, "town", "reset")).toHaveLength(1);
    const afterReset = await store.load();
    expect(afterReset.spec).toEqual(DEFAULT_FREEFORM_TOWN_SPEC());
  });

  it("logs one warning with note codes and counts when schema 4 load drops invalid looks/values and never rewrites the file", async () => {
    const dir = await makeTempDir();
    const townFile = join(dir, "town.json");
    const base = DEFAULT_FREEFORM_TOWN_SPEC();
    const rawWithDropped = {
      schemaVersion: 4,
      spec: {
        ...base,
        floors: base.floors.map((cell, index) =>
          index === 0 ? { ...cell, material: "lava", color: "not-a-hex" } : cell,
        ),
        wallLooks: [
          { x: 1, y: 1, edge: "north", style: "window", palette: "library" },
          { x: 0, y: 0, edge: "north", style: "window" },
          { x: 0, y: 1, edge: "west", palette: "cafe" },
        ],
      },
    };
    const rawBytes = Buffer.from(`${JSON.stringify(rawWithDropped, null, 2)}\n`, "utf8");
    await writeFile(townFile, rawBytes);
    const beforeStat = await stat(townFile);
    const stderr = spyStderr();

    const store = createTownStore(townFile);
    const first = await store.load();
    expect(first.error).toBeNull();
    expect(first.source).toBe("saved");
    expect(first.spec?.wallLooks).toEqual([
      { x: 1, y: 1, edge: "north", style: "window", palette: "library" },
    ]);
    expect(first.spec?.floors[0]).toEqual(base.floors[0]);

    expect(stderr.chunks).toHaveLength(1);
    const warning = stderr.chunks[0] ?? "";
    expect(warning.endsWith("\n")).toBe(true);
    expect(warning.slice(0, -1)).not.toContain("\n");
    expect(warning).toContain(`Bot World town load warning (${townFile}): `);
    expect(warning).toContain("dropped-floor-material (1)");
    expect(warning).toContain("dropped-floor-color (1)");
    expect(warning).toContain("dropped-wall-look (2)");

    const afterStat = await stat(townFile);
    const afterBytes = await readFile(townFile);
    expect(afterStat.ino).toBe(beforeStat.ino);
    expect(afterBytes.equals(rawBytes)).toBe(true);
    expect(await readdir(dir)).toEqual(["town.json"]);

    // Repeated poll loads on the same unchanged file do not spam duplicate warnings or touch disk.
    const second = await store.load();
    expect(second).toEqual(first);
    expect(stderr.chunks).toHaveLength(1);
    expect((await readFile(townFile)).equals(rawBytes)).toBe(true);
  });

  it("places DEFAULT_ORGANIC_TOWN_FILE next to DEFAULT_TOWN_FILE in data/", () => {
    expect(dirname(DEFAULT_ORGANIC_TOWN_FILE)).toBe(dirname(DEFAULT_TOWN_FILE));
    expect(DEFAULT_ORGANIC_TOWN_FILE).toBe(join(dirname(DEFAULT_TOWN_FILE), "organic-town.json"));
    expect(DEFAULT_ORGANIC_TOWN_FILE).not.toBe(DEFAULT_TOWN_FILE);
  });

  it("serves blank 24x24 grass on missing/corrupt organic town, resets to blank grass, and increments revision on changes", async () => {
    const dir = await makeTempDir();
    const townFile = join(dir, "organic-town.json");
    const store = createTownStore(townFile, { defaultSpec: BLANK_ORGANIC_TOWN_SPEC });

    const blank = BLANK_ORGANIC_TOWN_SPEC();
    expect(blank).toEqual({
      cols: 24,
      rows: 24,
      floors: [],
      wallEdges: [],
      doors: [],
      items: [],
    });
    expect(compileFreeformTownSpec(validateFreeformTownSpec(blank)).walkableTileKeys.size).toBe(
      24 * 24,
    );

    // Missing file returns blank 24x24 grass quietly without creating a file on disk.
    const initial = await store.load();
    expect(initial).toEqual({ spec: blank, source: "default", error: null });
    expect(store.getRevision()).toBe(0);
    await expect(readFile(townFile, "utf8")).rejects.toThrow();

    // Repeated missing loads keep revision stable.
    expect(await store.load()).toEqual({ spec: blank, source: "default", error: null });
    expect(store.getRevision()).toBe(0);

    // Saving a freeform edit writes schema 4 and bumps revision by 1.
    const withTree: FreeformTownSpec = {
      ...blank,
      items: [
        {
          id: "tree-1",
          kind: "tree",
          origin: { x: 4, y: 5 },
          footprint: { width: 1, height: 1 },
          facing: "south",
        },
      ],
    };
    const saved = await store.save(withTree);
    expect(saved).toEqual(withTree);
    expect(store.getRevision()).toBe(1);

    // Reloading unchanged saved bytes keeps revision stable.
    expect(await store.load()).toEqual({ spec: withTree, source: "saved", error: null });
    expect(store.getRevision()).toBe(1);

    // Resetting backs up the previous organic town and resets to blank 24x24 grass.
    const resetSpec = await store.reset();
    expect(resetSpec).toEqual(blank);
    expect(store.getRevision()).toBe(2);
    expect(await listBackupFiles(dir, "organic-town", "reset")).toHaveLength(1);
    expect(await store.load()).toEqual({ spec: blank, source: "saved", error: null });
    expect(store.getRevision()).toBe(2);

    // External atomic replacement on disk is detected on load and bumps revision.
    await writeFile(
      townFile,
      `${JSON.stringify({ schemaVersion: 4, spec: withTree }, null, 2)}\n`,
      "utf8",
    );
    expect(await store.load()).toEqual({ spec: withTree, source: "saved", error: null });
    expect(store.getRevision()).toBe(3);

    // Corrupt file falls back to blank grass with error and leaves the corrupt file untouched.
    const corruptRaw = '{"schemaVersion": 99, "spec": {}}\n';
    await writeFile(townFile, corruptRaw, "utf8");
    const stderr = spyStderr();
    const corruptLoad = await store.load();
    expect(corruptLoad.spec).toEqual(blank);
    expect(corruptLoad.source).toBe("default");
    expect(corruptLoad.error).toMatch(/schemaVersion/i);
    expect(stderr.chunks).toHaveLength(1);
    expect(await readFile(townFile, "utf8")).toBe(corruptRaw);
  });
});
