import { Buffer } from "node:buffer";
import { chmod, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTempDirTracker } from "../../test/support/feedFixtures.ts";
import { fnv1a32 } from "../shared/hash.ts";
import { expandTown, placeRoom, setPathTile } from "../world/townEdits.ts";
import {
  DEFAULT_TOWN_SPEC,
  TownSpecValidationError,
  compileTownSpec,
  type PlacedHomeRoom,
  type TownSpec,
} from "../world/townSpec.ts";
import { createTownStore } from "./townStore.ts";

const { makeTempDir, cleanup } = createTempDirTracker("bot-world-town-");

afterEach(async () => {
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

  it("writes { schemaVersion: 3, spec } atomically, replaces inode on save, leaves no temp files, and reloads cleanly", async () => {
    const dir = await makeTempDir();
    const dataDir = join(dir, "data");
    const townFile = join(dataDir, "town.json");
    const stderr = spyStderr();
    const store = createTownStore(townFile);

    const firstSpec = placeRoom(DEFAULT_TOWN_SPEC(), "library", 1, 17);
    const savedFirst = await store.save(firstSpec);
    expect(savedFirst).toEqual(firstSpec);

    const firstStat = await stat(townFile);
    const secondSpec = setPathTile(firstSpec, { x: 2, y: 23 }, true);
    const savedSecond = await store.save(secondSpec);
    expect(savedSecond).toEqual(secondSpec);

    const secondStat = await stat(townFile);
    expect(secondStat.ino).not.toBe(firstStat.ino);
    expect(await readdir(dataDir)).toEqual(["town.json"]);

    const rawOnDisk: unknown = JSON.parse(await readFile(townFile, "utf8"));
    expect(rawOnDisk).toEqual({
      schemaVersion: 3,
      spec: secondSpec,
    });

    const reloaded = createTownStore(townFile);
    expect(await reloaded.load()).toEqual({
      spec: secondSpec,
      source: "saved",
      error: null,
    });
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
      const filePath = join(dir, testCase.name);
      await writeFile(filePath, testCase.raw, "utf8");
      const before = await readFile(filePath);
      const stderr = spyStderr();

      const store = createTownStore(filePath);
      const first = await store.load();
      const second = await store.load();

      expect(first.spec).toBeNull();
      expect(first.source).toBe("default");
      expect(first.error).toMatch(testCase.pattern);
      expect(second).toEqual(first);

      expect(stderr.chunks).toHaveLength(1);
      expect(stderr.chunks[0]).toContain(filePath);
      expect(stderr.chunks[0]?.endsWith("\n")).toBe(true);
      expect(stderr.chunks[0]?.slice(0, -1)).not.toContain("\n");

      const after = await readFile(filePath);
      expect(after.equals(before)).toBe(true);
      vi.restoreAllMocks();
    }
  });

  it("falls back safely with one loud stderr line and leaves the file untouched on bad schema", async () => {
    const dir = await makeTempDir();
    const baseSpec = DEFAULT_TOWN_SPEC();
    const cases: readonly { readonly name: string; readonly payload: unknown; readonly pattern: RegExp }[] = [
      { name: "missing-version.json", payload: { spec: baseSpec }, pattern: /missing schemaVersion/i },
      {
        name: "wrong-version.json",
        payload: { schemaVersion: 4, spec: baseSpec },
        pattern: /schemaVersion.*expected 1, 2, or 3/i,
      },
      {
        name: "string-version.json",
        payload: { schemaVersion: "1", spec: baseSpec },
        pattern: /schemaVersion.*expected 1, 2, or 3/i,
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
      const filePath = join(dir, testCase.name);
      const raw = `${JSON.stringify(testCase.payload, null, 2)}\n`;
      await writeFile(filePath, raw, "utf8");
      const before = await readFile(filePath);
      const stderr = spyStderr();

      const store = createTownStore(filePath);
      const result = await store.load();

      expect(result.spec).toBeNull();
      expect(result.source).toBe("default");
      expect(result.error).toMatch(testCase.pattern);
      expect(stderr.chunks).toHaveLength(1);
      expect(stderr.chunks[0]).toContain(filePath);

      const after = await readFile(filePath);
      expect(after.equals(before)).toBe(true);
      vi.restoreAllMocks();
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
  });

  it("serializes save against the stored spec without auto-growing homes and repairs a corrupt file only on valid save", async () => {
    const dir = await makeTempDir();
    const townFile = join(dir, "town.json");
    await writeFile(townFile, "{corrupt", "utf8");
    const stderr = spyStderr();

    const store = createTownStore(townFile);
    // Invalid save leaves corrupt file untouched.
    const invalidBase: TownSpec = { ...DEFAULT_TOWN_SPEC(), rows: 10 };
    await expect(store.save(invalidBase)).rejects.toThrow(TownSpecValidationError);
    expect(await readFile(townFile, "utf8")).toBe("{corrupt");
    expect(stderr.chunks).toHaveLength(1);

    // Valid save replaces the corrupt file and clears error state without auto-growing homes.
    const edited = placeRoom(DEFAULT_TOWN_SPEC(), "library", 1, 17);
    const saved = await store.save(edited);
    expect(saved).toEqual(edited);
    expect(saved.rooms.filter((room) => room.type === "home")).toHaveLength(1);
    expect(await store.load()).toEqual({ spec: edited, source: "saved", error: null });

    // Concurrent save calls: first expands, second attempting unexpanded save is rejected as shrink.
    const expanded = expandTown(edited, "S", 10);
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
    expect(await store.load()).toEqual({ spec: expanded, source: "saved", error: null });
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
    await store.save(expandedEdited);

    // Normal save cannot shrink back to DEFAULT_TOWN_SPEC().
    await expect(store.save(DEFAULT_TOWN_SPEC())).rejects.toThrow(TownSpecValidationError);
    expect(await store.load()).toEqual({ spec: expandedEdited, source: "saved", error: null });

    // Explicit reset restores DEFAULT_TOWN_SPEC() at its exact 24x24 size (dropping expanded rows and extra rooms).
    const resetSpec = await store.reset();
    expect(resetSpec).toEqual(DEFAULT_TOWN_SPEC());
    expect(resetSpec.cols).toBe(24);
    expect(resetSpec.rows).toBe(24);
    expect(resetSpec.rows).toBeLessThan(expandedEdited.rows);
    expect(await store.load()).toEqual({
      spec: DEFAULT_TOWN_SPEC(),
      source: "saved",
      error: null,
    });

    // Reset also replaces a corrupt file and clears error state.
    await writeFile(townFile, "{corrupt", "utf8");
    const corruptLoad = await store.load();
    expect(corruptLoad.error).not.toBeNull();
    const repaired = await store.reset();
    expect(repaired).toEqual(DEFAULT_TOWN_SPEC());
    expect(await store.load()).toEqual({
      spec: DEFAULT_TOWN_SPEC(),
      source: "saved",
      error: null,
    });
    expect(stderr.chunks).toHaveLength(1);
  });

  it("persists home assignedBotId, rejects duplicate bot assignments, migrates v1 files once from sticky hash, and keeps reset/default unassigned", async () => {
    const dir = await makeTempDir();
    const v1File = join(dir, "v1-town.json");
    const stderr = spyStderr();

    // Seed a legacy v1 file with 2 unassigned homes (no assignedBotId fields at all).
    const twoHomeSpec = placeRoom(DEFAULT_TOWN_SPEC(), "home", 1, 16);
    await writeFile(
      v1File,
      `${JSON.stringify({ schemaVersion: 1, spec: twoHomeSpec }, null, 2)}\n`,
      "utf8",
    );

    const botIds = ["bot-synth-b", "bot-synth-a", "bot-synth-c"];
    const store = createTownStore(v1File);

    // First load with roster bot ids snapshots sticky-hash assignments once and persists v2.
    const migrated = await store.load({ migrateWithBotIds: botIds });
    expect(migrated.source).toBe("saved");
    expect(migrated.error).toBeNull();
    expect(migrated.spec).not.toBeNull();
    const migratedHomes =
      migrated.spec?.rooms.filter((room): room is PlacedHomeRoom => room.type === "home") ?? [];
    expect(migratedHomes).toHaveLength(2);

    // Expected sticky-hash assignment: sorted bot ids ["bot-synth-a", "bot-synth-b", "bot-synth-c"].
    // First two claim the 2 homes via fnv1a32(id) % 2 linear probing; third gets no home.
    const expectedHomeIndexA = fnv1a32("bot-synth-a") % 2;
    const expectedHomeIndexB = (fnv1a32("bot-synth-b") % 2 === expectedHomeIndexA
      ? (expectedHomeIndexA + 1) % 2
      : fnv1a32("bot-synth-b") % 2);
    expect(migratedHomes[expectedHomeIndexA]?.assignedBotId).toBe("bot-synth-a");
    expect(migratedHomes[expectedHomeIndexB]?.assignedBotId).toBe("bot-synth-b");

    // Disk file was upgraded to schemaVersion 3 with those exact assignments.
    const onDiskAfterMigration: unknown = JSON.parse(await readFile(v1File, "utf8"));
    expect(onDiskAfterMigration).toEqual({
      schemaVersion: 3,
      spec: migrated.spec,
    });

    // Subsequent loads with a different roster do NOT re-migrate or overwrite assignments.
    const secondLoad = await createTownStore(v1File).load({
      migrateWithBotIds: ["bot-other-1", "bot-other-2"],
    });
    expect(secondLoad.spec).toEqual(migrated.spec);

    // Explicit save with a duplicate assignedBotId across two homes is rejected.
    const duplicateSpec: TownSpec = {
      ...twoHomeSpec,
      rooms: twoHomeSpec.rooms.map((room) =>
        room.type === "home" ? { ...room, assignedBotId: "bot-synth-a" } : room,
      ),
    };
    await expect(store.save(duplicateSpec)).rejects.toThrow(/assigned to multiple homes/i);

    // Explicit save that unassigns all homes persists cleanly and stays unassigned on reload.
    const unassignedSaved = await store.save(twoHomeSpec);
    for (const room of unassignedSaved.rooms) {
      if (room.type === "home") {
        expect(room.assignedBotId).toBeUndefined();
      }
    }
    const reloadedUnassigned = await createTownStore(v1File).load({ migrateWithBotIds: botIds });
    expect(reloadedUnassigned.spec).toEqual(twoHomeSpec);

    // Reset persists the 24x24 default with its single home unassigned, and stays unassigned on reload.
    const afterReset = await store.reset();
    expect(afterReset).toEqual(DEFAULT_TOWN_SPEC());
    const reloadedReset = await createTownStore(v1File).load({ migrateWithBotIds: botIds });
    expect(reloadedReset.spec).toEqual(DEFAULT_TOWN_SPEC());
    const resetHome = reloadedReset.spec?.rooms.find((room) => room.type === "home");
    expect(resetHome?.assignedBotId).toBeUndefined();

    // A v1 file that already has at least one assignedBotId is NOT overwritten on load.
    const partialV1File = join(dir, "partial-v1.json");
    const partialSpec: TownSpec = {
      ...twoHomeSpec,
      rooms: twoHomeSpec.rooms.map((room) =>
        room.id === "home-1" && room.type === "home"
          ? { ...room, assignedBotId: "bot-explicit" }
          : room,
      ),
    };
    await writeFile(
      partialV1File,
      `${JSON.stringify({ schemaVersion: 1, spec: partialSpec }, null, 2)}\n`,
      "utf8",
    );
    const partialLoaded = await createTownStore(partialV1File).load({ migrateWithBotIds: botIds });
    expect(partialLoaded.spec).toEqual(partialSpec);

    expect(stderr.chunks).toEqual([]);
  });

  it("migrates legacy v2 towns with an indoor clock-tower once to schemaVersion 3, preserving origin/footprint, dropping it from indoor building groups, and logging once", async () => {
    const dir = await makeTempDir();

    // 1. Standalone v2 clock-tower: keeps origin (1,17), 5x5 footprint, and custom label; compiles without walls.
    const standaloneFile = join(dir, "standalone-v2.json");
    const standaloneSpec: TownSpec = {
      ...DEFAULT_TOWN_SPEC(),
      rooms: [
        ...DEFAULT_TOWN_SPEC().rooms,
        { id: "clock-old", type: "clock-tower", x: 1, y: 17, label: "Old Bell Tower" },
      ],
    };
    await writeFile(
      standaloneFile,
      `${JSON.stringify({ schemaVersion: 2, spec: standaloneSpec }, null, 2)}\n`,
      "utf8",
    );
    const stderrStandalone = spyStderr();
    const standaloneStore = createTownStore(standaloneFile);

    const migratedStandalone = await standaloneStore.load();
    expect(migratedStandalone).toEqual({
      spec: standaloneSpec,
      source: "saved",
      error: null,
    });
    expect(stderrStandalone.chunks).toHaveLength(1);
    expect(stderrStandalone.chunks[0]).toContain("clock-tower");
    expect(stderrStandalone.chunks[0]).toContain("schemaVersion 2 -> 3");
    expect(stderrStandalone.chunks[0]?.endsWith("\n")).toBe(true);
    expect(stderrStandalone.chunks[0]?.slice(0, -1)).not.toContain("\n");

    const onDiskStandalone: unknown = JSON.parse(await readFile(standaloneFile, "utf8"));
    expect(onDiskStandalone).toEqual({ schemaVersion: 3, spec: standaloneSpec });
    const compiledStandalone = compileTownSpec(migratedStandalone.spec ?? DEFAULT_TOWN_SPEC());
    const compiledClockRoom = compiledStandalone.rooms.find((r) => r.id === "clock-old");
    expect(compiledClockRoom).toEqual({
      id: "clock-old",
      type: "clock-tower",
      label: "Old Bell Tower",
      rect: { x: 1, y: 17, width: 5, height: 5 },
    });
    expect(compiledStandalone.buildings.some((b) => b.id === "clock-old")).toBe(false);

    // Reloading (same store and fresh store) does not rewrite inode or log again.
    const statAfterStandalone = await stat(standaloneFile);
    expect(await standaloneStore.load()).toEqual(migratedStandalone);
    expect(await createTownStore(standaloneFile).load()).toEqual(migratedStandalone);
    expect((await stat(standaloneFile)).ino).toBe(statAfterStandalone.ino);
    expect(stderrStandalone.chunks).toHaveLength(1);
    vi.restoreAllMocks();

    // 2. Grouped v2 clock-tower bridging indoor rooms (library 1,17 + cafe 6,17 + clock-tower 11,17 + gym 16,17 + post-office 21,17)
    // plus a 2-room group (review-desk 1,24 + clock-tower-b 6,24): drops both clock-towers from buildingGroup,
    // keeps [library, cafe] in original group, re-groups [gym, post-office] into a fresh connected group,
    // and dissolves singleton review-desk.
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
    await writeFile(
      groupedFile,
      `${JSON.stringify({ schemaVersion: 2, spec: legacyGroupedRawSpec }, null, 2)}\n`,
      "utf8",
    );
    const stderrGrouped = spyStderr();
    const groupedStore = createTownStore(groupedFile);

    const migratedGrouped = await groupedStore.load();
    expect(migratedGrouped.source).toBe("saved");
    expect(migratedGrouped.error).toBeNull();
    expect(migratedGrouped.spec).not.toBeNull();
    const rooms = migratedGrouped.spec?.rooms ?? [];
    const byId = new Map(rooms.map((room) => [room.id, room]));

    expect(byId.get("clock-bridge")).toEqual({ id: "clock-bridge", type: "clock-tower", x: 11, y: 17 });
    expect(byId.get("clock-pair")).toEqual({ id: "clock-pair", type: "clock-tower", x: 6, y: 24 });
    expect(byId.get("lib-a")?.buildingGroup).toBe("civic-strip");
    expect(byId.get("cafe-a")?.buildingGroup).toBe("civic-strip");
    const splitEastGroup = byId.get("gym-a")?.buildingGroup;
    expect(splitEastGroup).toBeDefined();
    expect(splitEastGroup).not.toBe("civic-strip");
    expect(byId.get("post-a")?.buildingGroup).toBe(splitEastGroup);
    expect(byId.get("rev-solo")?.buildingGroup).toBeUndefined();

    // Compiles cleanly with no clock-tower buildings and valid connected indoor buildings.
    const compiledGrouped = compileTownSpec(migratedGrouped.spec ?? baseWide);
    expect(compiledGrouped.buildings.some((b) => b.id === "clock-bridge" || b.id === "clock-pair")).toBe(
      false,
    );
    expect(stderrGrouped.chunks).toHaveLength(1);
    expect(stderrGrouped.chunks[0]).toContain("dropped from 2 indoor building groups");

    const onDiskGrouped: unknown = JSON.parse(await readFile(groupedFile, "utf8"));
    expect(onDiskGrouped).toEqual({ schemaVersion: 3, spec: migratedGrouped.spec });
    expect(await createTownStore(groupedFile).load()).toEqual(migratedGrouped);
    expect(stderrGrouped.chunks).toHaveLength(1);
    vi.restoreAllMocks();

    // 3. v2 town without any clock-tower still loads cleanly without rewriting or logging.
    const v2NoClockFile = join(dir, "v2-no-clock.json");
    const v2NoClockRaw = `${JSON.stringify({ schemaVersion: 2, spec: DEFAULT_TOWN_SPEC() }, null, 2)}\n`;
    await writeFile(v2NoClockFile, v2NoClockRaw, "utf8");
    const stderrNoClock = spyStderr();
    const loadedNoClock = await createTownStore(v2NoClockFile).load();
    expect(loadedNoClock).toEqual({ spec: DEFAULT_TOWN_SPEC(), source: "saved", error: null });
    expect(await readFile(v2NoClockFile, "utf8")).toBe(v2NoClockRaw);
    expect(stderrNoClock.chunks).toEqual([]);
    vi.restoreAllMocks();

    // 4. v3 town with a clock-tower illegally carrying buildingGroup is rejected without leaking path in API error.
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
    expect(illegalResult.error).toMatch(/Outdoor room "clock-bad" \(clock-tower\) cannot belong to buildingGroup/i);
    expect(illegalResult.error).not.toContain(dir);
    expect(stderrIllegalV3.chunks).toHaveLength(1);
    expect(await readFile(illegalV3File, "utf8")).toBe(illegalV3Raw);
    vi.restoreAllMocks();

    // 5. v1 town with BOTH unassigned homes AND a grouped clock-tower defers persistence until bot ids arrive,
    // then atomically persists both migrations together at schemaVersion 3.
    const v1BothFile = join(dir, "v1-both.json");
    const v1BothRawSpec = {
      ...DEFAULT_TOWN_SPEC(),
      rooms: [
        ...DEFAULT_TOWN_SPEC().rooms,
        { id: "lib-v1", type: "library", x: 1, y: 17, buildingGroup: "v1-group" },
        { id: "clock-v1", type: "clock-tower", x: 6, y: 17, buildingGroup: "v1-group" },
      ],
    };
    const v1BothText = `${JSON.stringify({ schemaVersion: 1, spec: v1BothRawSpec }, null, 2)}\n`;
    await writeFile(v1BothFile, v1BothText, "utf8");
    const stderrV1Both = spyStderr();
    const v1BothStore = createTownStore(v1BothFile);

    const startupLoad = await v1BothStore.load();
    expect(startupLoad.error).toBeNull();
    expect(startupLoad.spec?.rooms.find((r) => r.id === "clock-v1")?.buildingGroup).toBeUndefined();
    expect(await readFile(v1BothFile, "utf8")).toBe(v1BothText);
    expect(stderrV1Both.chunks).toEqual([]);

    const pollLoad = await v1BothStore.load({ migrateWithBotIds: ["bot-synth-1"] });
    expect(pollLoad.error).toBeNull();
    const migratedHome = pollLoad.spec?.rooms.find(
      (r): r is PlacedHomeRoom => r.type === "home",
    );
    expect(migratedHome?.assignedBotId).toBe("bot-synth-1");
    expect(pollLoad.spec?.rooms.find((r) => r.id === "clock-v1")).toEqual({
      id: "clock-v1",
      type: "clock-tower",
      x: 6,
      y: 17,
    });
    expect(pollLoad.spec?.rooms.find((r) => r.id === "lib-v1")?.buildingGroup).toBeUndefined();
    expect(JSON.parse(await readFile(v1BothFile, "utf8"))).toEqual({
      schemaVersion: 3,
      spec: pollLoad.spec,
    });
    expect(stderrV1Both.chunks).toHaveLength(1);
    expect(stderrV1Both.chunks[0]).toContain("schemaVersion 1 -> 3");
    vi.restoreAllMocks();

    // 6. Read-only directory during clock-tower migration logs one stderr warning and returns the migrated spec cleanly.
    const roDir = join(dir, "readonly-migration");
    await mkdir(roDir);
    const roFile = join(roDir, "town.json");
    await writeFile(
      roFile,
      `${JSON.stringify({ schemaVersion: 2, spec: standaloneSpec }, null, 2)}\n`,
      "utf8",
    );
    await chmod(roDir, 0o500);
    const stderrRo = spyStderr();
    try {
      const roStore = createTownStore(roFile);
      const firstRo = await roStore.load();
      const secondRo = await roStore.load();
      expect(firstRo).toEqual({ spec: standaloneSpec, source: "saved", error: null });
      expect(secondRo).toEqual(firstRo);
      expect(stderrRo.chunks).toHaveLength(1);
      expect(stderrRo.chunks[0]).toContain("migration warning");
    } finally {
      await chmod(roDir, 0o700);
    }
  });
});
