import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTempDirTracker } from "../../test/support/feedFixtures.ts";
import {
  AvatarValidationError,
  defaultAppearanceForBotId,
  type AvatarAppearance,
  type PartialAvatarAppearance,
} from "../shared/avatar.ts";
import { createAvatarStore } from "./avatarStore.ts";

const { makeTempDir, cleanup } = createTempDirTracker("bot-world-avatars-");

afterEach(async () => {
  await cleanup();
});

const SAMPLE_APPEARANCE: AvatarAppearance = {
  race: "dwarf",
  sex: "male",
  height: "short",
  build: "stocky",
  hair: "red",
  skin: "fair",
  clothing: "crimson",
};

const ALT_APPEARANCE: AvatarAppearance = {
  race: "human",
  sex: "female",
  height: "tall",
  build: "slim",
  hair: "silver",
  skin: "olive",
  clothing: "forest",
};

describe("createAvatarStore", () => {
  it("returns deterministic defaults with configured overrides when the store file does not exist, and lets saved avatars win", async () => {
    const dir = await makeTempDir();
    const overrides = new Map<string, PartialAvatarAppearance>([
      ["bot-styled", { race: "dark-elf", hair: "silver" }],
    ]);
    const store = createAvatarStore(join(dir, "nested", "avatars.json"), overrides);

    expect((await store.readAll()).size).toBe(0);
    expect(await store.get("bot-alpha")).toEqual(defaultAppearanceForBotId("bot-alpha"));
    expect(await store.get("bot-styled")).toEqual(
      defaultAppearanceForBotId("bot-styled", { race: "dark-elf", hair: "silver" }),
    );
    expect((await store.get("bot-styled")).race).toBe("dark-elf");
    expect((await store.get("bot-styled")).hair).toBe("silver");

    await store.set("bot-styled", SAMPLE_APPEARANCE);
    expect(await store.get("bot-styled")).toEqual(SAMPLE_APPEARANCE);
  });

  it("writes atomically via temp file + rename in the same directory, persists across reloads, and leaves no temp files", async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, "data", "avatars.json");
    const store = createAvatarStore(filePath);

    const saved = await store.set("bot-alpha", SAMPLE_APPEARANCE);
    expect(saved).toEqual(SAMPLE_APPEARANCE);

    const firstStat = await stat(filePath);
    const savedSecond = await store.set("bot-alpha", ALT_APPEARANCE);
    expect(savedSecond).toEqual(ALT_APPEARANCE);
    const secondStat = await stat(filePath);

    // Replacing via temp file + rename allocates a fresh inode instead of truncating in place.
    expect(secondStat.ino).not.toBe(firstStat.ino);

    const entries = await readdir(join(dir, "data"));
    expect(entries).toEqual(["avatars.json"]);

    const rawOnDisk: unknown = JSON.parse(await readFile(filePath, "utf8"));
    expect(rawOnDisk).toEqual({ "bot-alpha": ALT_APPEARANCE });

    // A fresh store instance reading the same file sees the persisted value and falls back for others.
    const reloaded = createAvatarStore(filePath);
    expect(await reloaded.get("bot-alpha")).toEqual(ALT_APPEARANCE);
    expect(await reloaded.get("bot-other")).toEqual(defaultAppearanceForBotId("bot-other"));
  });

  it("serializes concurrent writes without losing updates", async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, "avatars.json");
    const store = createAvatarStore(filePath);

    await Promise.all([
      store.set("bot-a", SAMPLE_APPEARANCE),
      store.set("bot-b", ALT_APPEARANCE),
    ]);

    const all = await store.readAll();
    expect(all.get("bot-a")).toEqual(SAMPLE_APPEARANCE);
    expect(all.get("bot-b")).toEqual(ALT_APPEARANCE);
    expect(await readdir(dir)).toEqual(["avatars.json"]);
  });

  it("cleans up its temp file if atomic rename fails", async () => {
    const dir = await makeTempDir();
    const targetAsDir = join(dir, "avatars.json");
    await mkdir(targetAsDir);
    const store = createAvatarStore(targetAsDir);

    await expect(store.set("bot-a", SAMPLE_APPEARANCE)).rejects.toThrow();
    expect(await readdir(dir)).toEqual(["avatars.json"]);
  });

  it("fails loudly on malformed JSON, non-object root, or invalid appearance entries", async () => {
    const dir = await makeTempDir();

    const badJsonPath = join(dir, "bad-json.json");
    await writeFile(badJsonPath, "{not-valid-json", "utf8");
    await expect(createAvatarStore(badJsonPath).readAll()).rejects.toThrow(/avatars store/i);

    const arrayRootPath = join(dir, "array-root.json");
    await writeFile(arrayRootPath, "[]", "utf8");
    await expect(createAvatarStore(arrayRootPath).readAll()).rejects.toThrow(/JSON object/i);

    const badEnumPath = join(dir, "bad-enum.json");
    await writeFile(
      badEnumPath,
      JSON.stringify({ "bot-a": { ...SAMPLE_APPEARANCE, race: "orc" } }),
      "utf8",
    );
    await expect(createAvatarStore(badEnumPath).readAll()).rejects.toThrow(AvatarValidationError);

    const extraFieldPath = join(dir, "extra-field.json");
    await writeFile(
      extraFieldPath,
      JSON.stringify({ "bot-a": { ...SAMPLE_APPEARANCE, text: "forbidden" } }),
      "utf8",
    );
    await expect(createAvatarStore(extraFieldPath).readAll()).rejects.toThrow(
      AvatarValidationError,
    );
  });
});
