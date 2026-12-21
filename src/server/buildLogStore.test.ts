import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTempDirTracker } from "../../test/support/feedFixtures.ts";
import { DEFAULT_AVATARS_FILE } from "./avatarStore.ts";
import {
  DEFAULT_ORGANIC_BUILD_LOG_FILE,
  MAX_BUILD_LOG_ENTRIES,
  createBuildLogStore,
} from "./buildLogStore.ts";

const { makeTempDir, cleanup } = createTempDirTracker("bot-world-build-log-");

afterEach(async () => {
  await cleanup();
});

const ENTRY_ONE = {
  id: "entry-1",
  timestamp: 1_700_000_001_000,
  botId: "bot-alpha",
  action: "place-item",
  summary: "Placed an oak tree at (4, 5)",
};

const ENTRY_TWO = {
  id: "entry-2",
  timestamp: 1_700_000_002_000,
  botId: "bot-beta",
  action: "paint-floor",
  summary: "Laid a stone plaza at (10, 10)",
  reason: "Wanted a central meeting spot",
  revision: 2,
};

describe("createBuildLogStore", () => {
  it("places DEFAULT_ORGANIC_BUILD_LOG_FILE in data/ next to DEFAULT_AVATARS_FILE", () => {
    expect(dirname(DEFAULT_ORGANIC_BUILD_LOG_FILE)).toBe(dirname(DEFAULT_AVATARS_FILE));
    expect(DEFAULT_ORGANIC_BUILD_LOG_FILE).toBe(
      join(dirname(DEFAULT_AVATARS_FILE), "organic-build-log.json"),
    );
  });

  it("returns [] when the build-log file is missing without creating it", async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, "nested", "organic-build-log.json");
    const store = createBuildLogStore(filePath);

    expect(await store.readAll()).toEqual([]);
    await expect(readFile(filePath, "utf8")).rejects.toThrow();
  });

  it("appends atomically via temp file + rename, preserves optional fields, and persists across reloads", async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, "data", "organic-build-log.json");
    const store = createBuildLogStore(filePath);

    const first = await store.append(ENTRY_ONE);
    expect(first).toEqual(ENTRY_ONE);
    const firstStat = await stat(filePath);

    const second = await store.append(ENTRY_TWO);
    expect(second).toEqual(ENTRY_TWO);
    const secondStat = await stat(filePath);
    expect(secondStat.ino).not.toBe(firstStat.ino);

    expect(await readdir(join(dir, "data"))).toEqual(["organic-build-log.json"]);
    const reloaded = createBuildLogStore(filePath);
    expect(await reloaded.readAll()).toEqual([ENTRY_ONE, ENTRY_TWO]);
  });

  it("serializes concurrent appends without losing entries", async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, "organic-build-log.json");
    const store = createBuildLogStore(filePath);

    await Promise.all([store.append(ENTRY_ONE), store.append(ENTRY_TWO)]);

    const all = await store.readAll();
    expect(all).toHaveLength(2);
    expect(all.map((entry) => entry.id).sort()).toEqual(["entry-1", "entry-2"]);
    expect(await readdir(dir)).toEqual(["organic-build-log.json"]);
  });

  it("bounds stored build-log entries to MAX_BUILD_LOG_ENTRIES by keeping the newest entries", async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, "organic-build-log.json");
    const seeded: {
      id: string;
      timestamp: number;
      botId: string;
      action: string;
      summary: string;
    }[] = [];
    for (let index = 0; index < MAX_BUILD_LOG_ENTRIES; index += 1) {
      seeded.push({
        id: `seed-${index}`,
        timestamp: 1_700_000_000_000 + index,
        botId: "bot-alpha",
        action: "paint-floor",
        summary: `Step ${index}`,
      });
    }
    await writeFile(filePath, `${JSON.stringify(seeded)}\n`, "utf8");

    const store = createBuildLogStore(filePath);
    await store.append({
      id: "seed-newest",
      timestamp: 1_700_000_999_999,
      botId: "bot-alpha",
      action: "place-item",
      summary: "Latest step",
    });

    const all = await store.readAll();
    expect(all).toHaveLength(MAX_BUILD_LOG_ENTRIES);
    expect(all[0]?.id).toBe("seed-1");
    expect(all[all.length - 1]?.id).toBe("seed-newest");
  });

  it("cleans up its temp file if atomic rename fails", async () => {
    const dir = await makeTempDir();
    const targetAsDir = join(dir, "organic-build-log.json");
    await mkdir(targetAsDir);
    const store = createBuildLogStore(targetAsDir);

    await expect(store.append(ENTRY_ONE)).rejects.toThrow();
    expect(await readdir(dir)).toEqual(["organic-build-log.json"]);
  });

  it("fails loudly on malformed JSON, non-array root, or invalid entries", async () => {
    const dir = await makeTempDir();

    const badJsonPath = join(dir, "bad-json.json");
    await writeFile(badJsonPath, "{broken", "utf8");
    await expect(createBuildLogStore(badJsonPath).readAll()).rejects.toThrow(/malformed JSON/i);

    const objectRootPath = join(dir, "object-root.json");
    await writeFile(objectRootPath, "{}", "utf8");
    await expect(createBuildLogStore(objectRootPath).readAll()).rejects.toThrow(/JSON array/i);

    const badEntryPath = join(dir, "bad-entry.json");
    await writeFile(
      badEntryPath,
      JSON.stringify([{ ...ENTRY_ONE, unexpected: true }]),
      "utf8",
    );
    await expect(createBuildLogStore(badEntryPath).readAll()).rejects.toThrow(/unknown key/i);

    const store = createBuildLogStore(join(dir, "valid.json"));
    await expect(
      store.append({ ...ENTRY_ONE, id: "" }),
    ).rejects.toThrow(/id/i);
    await expect(
      store.append({ ...ENTRY_ONE, timestamp: -1 }),
    ).rejects.toThrow(/timestamp/i);
    await expect(
      store.append({ ...ENTRY_ONE, action: "bad\naction" }),
    ).rejects.toThrow(/single line/i);
    await expect(
      store.append({ ...ENTRY_ONE, summary: "   " }),
    ).rejects.toThrow(/summary/i);
    await expect(
      store.append({ ...ENTRY_ONE, revision: -2 }),
    ).rejects.toThrow(/revision/i);
  });
});
