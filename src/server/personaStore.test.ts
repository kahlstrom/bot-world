import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTempDirTracker } from "../../test/support/feedFixtures.ts";
import { isRecord } from "../shared/isRecord.ts";
import { DEFAULT_AVATARS_FILE } from "./avatarStore.ts";
import {
  DEFAULT_ORGANIC_PERSONAS_FILE,
  PersonaValidationError,
  createPersonaStore,
  parsePersonaInput,
} from "./personaStore.ts";

const { makeTempDir, cleanup } = createTempDirTracker("bot-world-personas-");

afterEach(async () => {
  await cleanup();
});

const SAMPLE_PERSONA = {
  title: "Plaza Architect",
  bio: "Designs sunlit gathering spots and quiet pathways.",
  criteria: "Prefer open stone plazas near water and shade trees.",
};

const ALT_PERSONA = {
  title: "Night Librarian",
  bio: "Collects quiet reading nooks.\nAlways leaves room for a second chair.",
  criteria: "Bookish wooden rooms with warm lighting.",
};

describe("createPersonaStore", () => {
  it("places DEFAULT_ORGANIC_PERSONAS_FILE in data/ next to DEFAULT_AVATARS_FILE", () => {
    expect(dirname(DEFAULT_ORGANIC_PERSONAS_FILE)).toBe(dirname(DEFAULT_AVATARS_FILE));
    expect(DEFAULT_ORGANIC_PERSONAS_FILE).toBe(
      join(dirname(DEFAULT_AVATARS_FILE), "organic-personas.json"),
    );
  });

  it("returns an empty map when the store file does not exist without creating it", async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, "nested", "organic-personas.json");
    const store = createPersonaStore(filePath);

    expect((await store.readAll()).size).toBe(0);
    await expect(readFile(filePath, "utf8")).rejects.toThrow();
  });

  it("writes atomically via temp file + rename, persists across reloads, and trims fields", async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, "data", "organic-personas.json");
    const store = createPersonaStore(filePath);

    const saved = await store.set(
      "bot-alpha",
      {
        title: "  Plaza Architect  ",
        bio: "  Designs sunlit gathering spots and quiet pathways.  ",
        criteria: "  Prefer open stone plazas near water and shade trees.  ",
      },
      1_700_000_001_000,
    );
    expect(saved).toEqual({
      ...SAMPLE_PERSONA,
      updatedAt: 1_700_000_001_000,
    });

    const firstStat = await stat(filePath);
    const savedSecond = await store.set("bot-alpha", ALT_PERSONA, 1_700_000_002_000);
    expect(savedSecond).toEqual({
      ...ALT_PERSONA,
      updatedAt: 1_700_000_002_000,
    });
    const secondStat = await stat(filePath);
    expect(secondStat.ino).not.toBe(firstStat.ino);

    expect(await readdir(join(dir, "data"))).toEqual(["organic-personas.json"]);
    const rawOnDisk: unknown = JSON.parse(await readFile(filePath, "utf8"));
    expect(rawOnDisk).toEqual({
      "bot-alpha": { ...ALT_PERSONA, updatedAt: 1_700_000_002_000 },
    });

    const reloaded = createPersonaStore(filePath);
    const all = await reloaded.readAll();
    expect(all.get("bot-alpha")).toEqual({ ...ALT_PERSONA, updatedAt: 1_700_000_002_000 });
  });

  it("serializes concurrent writes and persists keys in sorted order", async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, "organic-personas.json");
    const store = createPersonaStore(filePath);

    await Promise.all([
      store.set("bot-z", SAMPLE_PERSONA, 100),
      store.set("bot-a", ALT_PERSONA, 200),
    ]);

    const all = await store.readAll();
    expect(all.get("bot-a")).toEqual({ ...ALT_PERSONA, updatedAt: 200 });
    expect(all.get("bot-z")).toEqual({ ...SAMPLE_PERSONA, updatedAt: 100 });
    const parsed: unknown = JSON.parse(await readFile(filePath, "utf8"));
    expect(isRecord(parsed)).toBe(true);
    expect(isRecord(parsed) ? Object.keys(parsed) : []).toEqual(["bot-a", "bot-z"]);
    expect(await readdir(dir)).toEqual(["organic-personas.json"]);
  });

  it("cleans up its temp file if atomic rename fails", async () => {
    const dir = await makeTempDir();
    const targetAsDir = join(dir, "organic-personas.json");
    await mkdir(targetAsDir);
    const store = createPersonaStore(targetAsDir);

    await expect(store.set("bot-a", SAMPLE_PERSONA, 100)).rejects.toThrow();
    expect(await readdir(dir)).toEqual(["organic-personas.json"]);
  });

  it("validates persona inputs and fails loudly on invalid fields or corrupt store files", async () => {
    expect(parsePersonaInput(SAMPLE_PERSONA)).toEqual(SAMPLE_PERSONA);
    expect(parsePersonaInput({ ...SAMPLE_PERSONA, updatedAt: 123 })).toEqual({
      ...SAMPLE_PERSONA,
      updatedAt: 123,
    });

    const badInputs: unknown[] = [
      null,
      [],
      "text",
      { ...SAMPLE_PERSONA, extra: "nope" },
      { ...SAMPLE_PERSONA, title: "" },
      { ...SAMPLE_PERSONA, title: "   " },
      { ...SAMPLE_PERSONA, title: "Line 1\nLine 2" },
      { ...SAMPLE_PERSONA, title: "x".repeat(121) },
      { ...SAMPLE_PERSONA, title: "bad\0title" },
      { ...SAMPLE_PERSONA, bio: "" },
      { ...SAMPLE_PERSONA, bio: 42 },
      { ...SAMPLE_PERSONA, bio: "b".repeat(1001) },
      { ...SAMPLE_PERSONA, criteria: "" },
      { ...SAMPLE_PERSONA, criteria: "c".repeat(1001) },
      { ...SAMPLE_PERSONA, updatedAt: -1 },
      { ...SAMPLE_PERSONA, updatedAt: 1.5 },
      { ...SAMPLE_PERSONA, updatedAt: "now" },
    ];
    for (const bad of badInputs) {
      expect(() => parsePersonaInput(bad)).toThrow(PersonaValidationError);
    }

    const dir = await makeTempDir();
    const store = createPersonaStore(join(dir, "organic-personas.json"));
    await expect(store.set("   ", SAMPLE_PERSONA)).rejects.toThrow(PersonaValidationError);
    await expect(store.set("x".repeat(257), SAMPLE_PERSONA)).rejects.toThrow(
      PersonaValidationError,
    );
    await expect(store.set("bot-a", SAMPLE_PERSONA, -5)).rejects.toThrow(PersonaValidationError);

    const badJsonPath = join(dir, "bad-json.json");
    await writeFile(badJsonPath, "{not-json", "utf8");
    await expect(createPersonaStore(badJsonPath).readAll()).rejects.toThrow(PersonaValidationError);

    const arrayRootPath = join(dir, "array-root.json");
    await writeFile(arrayRootPath, "[]", "utf8");
    await expect(createPersonaStore(arrayRootPath).readAll()).rejects.toThrow(
      PersonaValidationError,
    );

    const missingUpdatedAtPath = join(dir, "missing-updated-at.json");
    await writeFile(missingUpdatedAtPath, JSON.stringify({ "bot-a": SAMPLE_PERSONA }), "utf8");
    await expect(createPersonaStore(missingUpdatedAtPath).readAll()).rejects.toThrow(
      PersonaValidationError,
    );

    const extraKeyOnDiskPath = join(dir, "extra-key.json");
    await writeFile(
      extraKeyOnDiskPath,
      JSON.stringify({ "bot-a": { ...SAMPLE_PERSONA, updatedAt: 10, secret: "nope" } }),
      "utf8",
    );
    await expect(createPersonaStore(extraKeyOnDiskPath).readAll()).rejects.toThrow(
      PersonaValidationError,
    );
  });
});
