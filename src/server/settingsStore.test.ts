import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTempDirTracker } from "../../test/support/feedFixtures.ts";
import { DEFAULT_PROVIDER_LABELS, type FeedProviderConfig } from "../feed/provider.ts";
import { DEFAULT_CONFIG_FILE } from "./config.ts";
import {
  DEFAULT_SETTINGS_FILE,
  MAX_SOCIAL_DAILY_CAP,
  MIN_SOCIAL_DAILY_CAP,
  MIN_SOCIAL_INTERVAL_MS,
  SettingsValidationError,
  buildEffectiveFeedProviders,
  createSettingsStore,
  parseBotWorldSettingsPatch,
} from "./settingsStore.ts";
import { DEFAULT_DAILY_ENCOUNTER_CAP } from "./socialStore.ts";

const { makeTempDir, cleanup } = createTempDirTracker("bot-world-settings-store-");

afterEach(async () => {
  await cleanup();
});

describe("settingsStore", () => {
  it("exports expected defaults, constants, and data/ path next to DEFAULT_CONFIG_FILE", async () => {
    expect(MIN_SOCIAL_DAILY_CAP).toBe(0);
    expect(MAX_SOCIAL_DAILY_CAP).toBe(288);
    expect(MIN_SOCIAL_INTERVAL_MS).toBe(5 * 60 * 1000);
    expect(DEFAULT_DAILY_ENCOUNTER_CAP).toBe(3);

    expect(dirname(DEFAULT_SETTINGS_FILE)).toBe(dirname(DEFAULT_CONFIG_FILE));
    expect(DEFAULT_SETTINGS_FILE).toBe(join(dirname(DEFAULT_CONFIG_FILE), "bot-world.settings.json"));

    const dir = await makeTempDir();
    const missingPath = join(dir, "bot-world.settings.json");
    expect(await createSettingsStore(missingPath).read()).toEqual({
      providers: {
        grok: true,
        orca: false,
        openbot: false,
        hermes: false,
      },
      social: {
        dailyCap: 3,
      },
      hud: {
        showWorldLog: false,
        showTownSocial: true,
      },
    });
  });

  it("derives initial default providers from bot-world.config.json feedProviders without creating the file", async () => {
    const dir = await makeTempDir();
    const settingsPath = join(dir, "bot-world.settings.json");

    const baseFeedProviders: readonly FeedProviderConfig[] = [
      { type: "grok", id: "grok", label: "Grok Bot", enabled: true },
      { type: "orca", id: "orca-local", label: "Local Orca", enabled: true, dataDir: "/tmp/orca" },
      { type: "openbot", id: "openbot", label: "OpenBot", enabled: false },
      { type: "http-push", id: "push-1", label: "Webhook", enabled: true, tokenEnv: "PUSH_TOK" },
    ];

    const store = createSettingsStore(settingsPath, { defaultFeedProviders: baseFeedProviders });
    const loaded = await store.readWithSource();
    expect(loaded).toEqual({
      fromFile: false,
      settings: {
        providers: {
          grok: true,
          orca: true,
          openbot: false,
          hermes: false,
        },
        social: {
          dailyCap: 3,
        },
        hud: {
          showWorldLog: false,
          showTownSocial: true,
        },
      },
    });

    // Reading defaults must not write the file to disk.
    await expect(readFile(settingsPath, "utf8")).rejects.toThrow();

    // Explicitly empty feedProviders starts with all four toggleable providers disabled.
    const emptyProvidersStore = createSettingsStore(settingsPath, { defaultFeedProviders: [] });
    expect((await emptyProvidersStore.read()).providers).toEqual({
      grok: false,
      orca: false,
      openbot: false,
      hermes: false,
    });
  });

  it("overlays provider toggles onto base feedProviders while preserving custom fields and non-toggleable providers", () => {
    const baseFeedProviders: readonly FeedProviderConfig[] = [
      { type: "grok", id: "grok", label: "My Grok", enabled: true, dataDir: "/custom/grok" },
      {
        type: "orca",
        id: "orca-work",
        label: "Work Orca",
        enabled: false,
        dataDir: "/custom/orca",
      },
      {
        type: "http-push",
        id: "push-ci",
        label: "CI Push",
        enabled: true,
        tokenEnv: "CI_PUSH_TOKEN",
        ttlMs: 120_000,
      },
    ];

    // Toggle grok off, orca on (reuses configured custom entry), hermes on (synthesizes default).
    const overlaid = buildEffectiveFeedProviders(baseFeedProviders, {
      grok: false,
      orca: true,
      openbot: false,
      hermes: true,
    });
    expect(overlaid).toEqual([
      {
        type: "orca",
        id: "orca-work",
        label: "Work Orca",
        enabled: true,
        dataDir: "/custom/orca",
      },
      {
        type: "http-push",
        id: "push-ci",
        label: "CI Push",
        enabled: true,
        tokenEnv: "CI_PUSH_TOKEN",
        ttlMs: 120_000,
      },
      {
        type: "hermes",
        id: "hermes",
        label: DEFAULT_PROVIDER_LABELS.hermes,
        enabled: true,
      },
    ]);

    // Toggle all 4 off: only non-toggleable http-push remains.
    const onlyPush = buildEffectiveFeedProviders(baseFeedProviders, {
      grok: false,
      orca: false,
      openbot: false,
      hermes: false,
    });
    expect(onlyPush).toEqual([
      {
        type: "http-push",
        id: "push-ci",
        label: "CI Push",
        enabled: true,
        tokenEnv: "CI_PUSH_TOKEN",
        ttlMs: 120_000,
      },
    ]);

    // Base config without http-push + all 4 toggled off -> empty array.
    const allOff = buildEffectiveFeedProviders(
      [{ type: "grok", id: "grok", label: "Grok Bot", enabled: true }],
      { grok: false, orca: false, openbot: false, hermes: false },
    );
    expect(allOff).toEqual([]);
  });

  it("persists partial patches atomically, serializes concurrent patches, and cleans up temp files on rename error", async () => {
    const dir = await makeTempDir();
    const dataDir = join(dir, "data");
    const filePath = join(dataDir, "bot-world.settings.json");
    const store = createSettingsStore(filePath);

    const afterFirst = await store.patch({
      providers: { orca: true },
      hud: { showWorldLog: true },
    });
    expect(afterFirst).toEqual({
      providers: { grok: true, orca: true, openbot: false, hermes: false },
      social: { dailyCap: 3 },
      hud: { showWorldLog: true, showTownSocial: true },
    });
    const firstStat = await stat(filePath);

    const afterSecond = await store.patch({
      social: { dailyCap: 288 },
      hud: { showTownSocial: false },
    });
    expect(afterSecond).toEqual({
      providers: { grok: true, orca: true, openbot: false, hermes: false },
      social: { dailyCap: 288 },
      hud: { showWorldLog: true, showTownSocial: false },
    });
    const secondStat = await stat(filePath);
    expect(secondStat.ino).not.toBe(firstStat.ino);
    expect(await readdir(dataDir)).toEqual(["bot-world.settings.json"]);

    // Concurrent patches apply in order without losing either field.
    await Promise.all([
      store.patch({ providers: { hermes: true } }),
      store.patch({ social: { dailyCap: 0 } }),
      store.patch({ providers: { grok: false } }),
    ]);

    const reloaded = await createSettingsStore(filePath).readWithSource();
    expect(reloaded).toEqual({
      fromFile: true,
      settings: {
        providers: { grok: false, orca: true, openbot: false, hermes: true },
        social: { dailyCap: 0 },
        hud: { showWorldLog: true, showTownSocial: false },
      },
    });

    // Rename failure leaves no stray temp files.
    const blockedDir = await makeTempDir();
    const targetAsDir = join(blockedDir, "bot-world.settings.json");
    await mkdir(targetAsDir);
    const failingStore = createSettingsStore(targetAsDir);
    await expect(failingStore.patch({ hud: { showWorldLog: true } })).rejects.toThrow();
    expect(await readdir(blockedDir)).toEqual(["bot-world.settings.json"]);
  });

  it("rejects unknown keys, non-booleans, and invalid or out-of-range dailyCap with SettingsValidationError", async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, "bot-world.settings.json");
    const store = createSettingsStore(filePath);

    const invalidPatches: readonly unknown[] = [
      null,
      "string",
      [],
      42,
      { unknownSection: {} },
      { providers: null },
      { providers: [] },
      { providers: { "http-push": true } },
      { providers: { grok: "yes" } },
      { providers: { orca: 1 } },
      { providers: { openbot: undefined } },
      { social: null },
      { social: { extra: 1 } },
      { social: { dailyCap: -1 } },
      { social: { dailyCap: 289 } },
      { social: { dailyCap: 3.5 } },
      { social: { dailyCap: Number.NaN } },
      { social: { dailyCap: Number.POSITIVE_INFINITY } },
      { social: { dailyCap: "3" } },
      { hud: "invalid" },
      { hud: { unknownToggle: true } },
      { hud: { showWorldLog: 0 } },
      { hud: { showTownSocial: null } },
    ];

    for (const invalid of invalidPatches) {
      expect(() => parseBotWorldSettingsPatch(invalid)).toThrow(SettingsValidationError);
      await expect(store.patch(invalid)).rejects.toThrow(SettingsValidationError);
    }

    // Invalid patches must not create the file.
    await expect(readFile(filePath, "utf8")).rejects.toThrow();

    // Malformed or schema-invalid persisted files fail loudly on read.
    const badJsonPath = join(dir, "bad-json.json");
    await writeFile(badJsonPath, "{broken", "utf8");
    await expect(createSettingsStore(badJsonPath).read()).rejects.toThrow(SettingsValidationError);

    const badSchemaPath = join(dir, "bad-schema.json");
    await writeFile(
      badSchemaPath,
      JSON.stringify({
        providers: { grok: true, orca: false, openbot: false, hermes: false },
        social: { dailyCap: 300 },
        hud: { showWorldLog: false, showTownSocial: true },
      }),
      "utf8",
    );
    await expect(createSettingsStore(badSchemaPath).read()).rejects.toThrow(
      SettingsValidationError,
    );

    const incompleteSchemaPath = join(dir, "incomplete-schema.json");
    await writeFile(
      incompleteSchemaPath,
      JSON.stringify({
        providers: { grok: true, orca: false, openbot: false },
        social: { dailyCap: 3 },
        hud: { showWorldLog: false, showTownSocial: true },
      }),
      "utf8",
    );
    await expect(createSettingsStore(incompleteSchemaPath).read()).rejects.toThrow(
      SettingsValidationError,
    );
  });
});
