import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { URL, fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTempDirTracker } from "../../test/support/feedFixtures.ts";
import { DEFAULT_AVATARS_FILE } from "./avatarStore.ts";
import {
  ConfigValidationError,
  DEFAULT_CONFIG_FILE,
  MAX_BOT_ID_LENGTH,
  loadBotWorldConfig,
  loadBotWorldLocalConfig,
  parseBotWorldConfig,
  parseReservedPortArray,
  parseReservedPortsList,
  resolveLocalConfigPath,
} from "./config.ts";

const { makeTempDir, cleanup } = createTempDirTracker("bot-world-config-");

afterEach(async () => {
  vi.unstubAllEnvs();
  await cleanup();
});

function expectEmptyDefaults(config: ReturnType<typeof parseBotWorldConfig>): void {
  expect(config.privacy.rosterOnly.size).toBe(0);
  expect(config.roles.reviewer.size).toBe(0);
  expect(config.avatars.size).toBe(0);
  expect(config.grokBotDataDir).toBeNull();
  expect(config.feedProviders).toEqual([
    { type: "grok", id: "grok", label: "Grok Bot", enabled: true },
  ]);
}

function expectValidationErrorWithoutSentinel(raw: unknown, sentinel: string): void {
  let caught: unknown;
  try {
    parseBotWorldConfig(raw);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(ConfigValidationError);
  if (caught instanceof Error) {
    expect(caught.message).not.toContain(sentinel);
  }
}

async function expectDirectoryReadError(
  load: (filePath: string) => Promise<unknown>,
  dirName: string,
): Promise<void> {
  const dir = await makeTempDir();
  const dirAsFile = join(dir, dirName);
  await mkdir(dirAsFile);

  const err = await load(dirAsFile).catch((error: unknown) => error);
  expect(err).toBeInstanceOf(Error);
  expect(err).not.toBeInstanceOf(ConfigValidationError);
  expect(err).toMatchObject({ code: "EISDIR" });
}

describe("bot-world config", () => {
  it("places DEFAULT_CONFIG_FILE next to DEFAULT_AVATARS_FILE in data/", () => {
    expect(dirname(DEFAULT_CONFIG_FILE)).toBe(dirname(DEFAULT_AVATARS_FILE));
    expect(DEFAULT_CONFIG_FILE).toBe(join(dirname(DEFAULT_AVATARS_FILE), "bot-world.config.json"));
  });

  it("returns empty defaults when the config file does not exist", async () => {
    const dir = await makeTempDir();
    const config = await loadBotWorldConfig(join(dir, "missing", "bot-world.config.json"));
    expectEmptyDefaults(config);
  });

  it("returns empty defaults for an empty object or empty subsections", () => {
    for (const raw of [
      {},
      { privacy: {} },
      { roles: {} },
      { avatars: {} },
      { grokBotDataDir: null },
    ]) {
      expectEmptyDefaults(parseBotWorldConfig(raw));
    }
  });

  it("parses valid privacy, roles, and partial/full avatar overrides including 256-char ids", async () => {
    const dir = await makeTempDir();
    const maxLenId = "b".repeat(MAX_BOT_ID_LENGTH);
    const configPath = join(dir, "bot-world.config.json");
    await writeFile(
      configPath,
      JSON.stringify({
        privacy: {
          rosterOnly: ["bot-private-1", "bot-private-1", maxLenId],
        },
        roles: {
          reviewer: ["bot-reviewer-1", "bot-reviewer-2"],
        },
        avatars: {
          "bot-styled": { race: "dark-elf", hair: "silver" },
          "bot-empty-override": {},
          [maxLenId]: {
            race: "dwarf",
            sex: "female",
            height: "short",
            build: "stocky",
            hair: "red",
            skin: "tan",
            clothing: "forest",
          },
        },
      }),
      "utf8",
    );

    const config = await loadBotWorldConfig(configPath);
    expect(Array.from(config.privacy.rosterOnly).sort()).toEqual(["bot-private-1", maxLenId].sort());
    expect(Array.from(config.roles.reviewer).sort()).toEqual(["bot-reviewer-1", "bot-reviewer-2"]);
    expect(config.avatars.get("bot-styled")).toEqual({ race: "dark-elf", hair: "silver" });
    expect(config.avatars.get("bot-empty-override")).toEqual({});
    expect(config.avatars.get(maxLenId)).toEqual({
      race: "dwarf",
      sex: "female",
      height: "short",
      build: "stocky",
      hair: "red",
      skin: "tan",
      clothing: "forest",
    });
  });

  it("loads and validates the committed bot-world.config.example.json", async () => {
    const examplePath = resolve(
      fileURLToPath(new URL("../../bot-world.config.example.json", import.meta.url)),
    );
    const config = await loadBotWorldConfig(examplePath);
    expect(config.grokBotDataDir).toBeNull();
    expect(config.privacy.rosterOnly.has("00000000-0000-0000-0000-000000000001")).toBe(true);
    expect(config.roles.reviewer.has("00000000-0000-0000-0000-000000000002")).toBe(true);
    expect(config.avatars.get("00000000-0000-0000-0000-000000000003")).toEqual({
      race: "dark-elf",
    });
  });

  it("accepts a valid absolute grokBotDataDir path and rejects invalid values without echoing them", async () => {
    const dir = await makeTempDir();
    const customDataDir = join(dir, "Custom Grok Bot");
    const parsed = parseBotWorldConfig({ grokBotDataDir: customDataDir });
    expect(parsed.grokBotDataDir).toBe(customDataDir);

    const sentinel = "x-secret-path-never-echoed";
    const overMaxPath = resolve(`/${"a".repeat(4097)}`);
    const invalidValues: readonly unknown[] = [
      undefined,
      123,
      true,
      {},
      [],
      "",
      "   ",
      `relative/${sentinel}`,
      `~/${sentinel}`,
      `${join(dir, sentinel)}\0bad`,
      overMaxPath,
    ];
    for (const badValue of invalidValues) {
      expectValidationErrorWithoutSentinel({ grokBotDataDir: badValue }, sentinel);
    }
  });

  it("rejects malformed JSON without echoing raw file contents", async () => {
    const dir = await makeTempDir();
    const badPath = join(dir, "bad.json");
    const sentinel = "x-config-secret-not-echoed";
    await writeFile(badPath, `{not-json ${sentinel}`, "utf8");

    const err = await loadBotWorldConfig(badPath).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigValidationError);
    if (err instanceof Error) {
      expect(err.message).toMatch(/bot-world config JSON/i);
      expect(err.message).not.toContain(sentinel);
    }

    const arrayPath = join(dir, "array.json");
    await writeFile(arrayPath, "[]", "utf8");
    await expect(loadBotWorldConfig(arrayPath)).rejects.toThrow(ConfigValidationError);
  });

  it("rejects non-object roots and non-object sections", () => {
    for (const badRoot of [null, undefined, "str", 42, true, []]) {
      expect(() => parseBotWorldConfig(badRoot)).toThrow(ConfigValidationError);
    }
    for (const badSection of [null, undefined, "str", 42, true, []]) {
      expect(() => parseBotWorldConfig({ privacy: badSection })).toThrow(ConfigValidationError);
      expect(() => parseBotWorldConfig({ roles: badSection })).toThrow(ConfigValidationError);
      expect(() => parseBotWorldConfig({ avatars: badSection })).toThrow(ConfigValidationError);
    }
    for (const badList of [null, undefined, "bot-a", 42, true, {}]) {
      expect(() => parseBotWorldConfig({ privacy: { rosterOnly: badList } })).toThrow(
        ConfigValidationError,
      );
      expect(() => parseBotWorldConfig({ roles: { reviewer: badList } })).toThrow(
        ConfigValidationError,
      );
    }
  });

  it("rejects the removed roles.qa key with a clear migration error and rejects unknown keys at every level", () => {
    expect(() => parseBotWorldConfig({ roles: { qa: ["bot-1"] } })).toThrow(ConfigValidationError);
    expect(() => parseBotWorldConfig({ roles: { qa: ["bot-1"] } })).toThrow(
      /roles\.qa.*roles\.reviewer|replaced by "reviewer"/i,
    );
    expect(() => parseBotWorldConfig({ unknownTop: true })).toThrow(/unknown key/i);
    expect(() => parseBotWorldConfig({ privacy: { extra: [] } })).toThrow(/unknown key/i);
    expect(() => parseBotWorldConfig({ roles: { admin: ["bot-1"] } })).toThrow(/unknown key/i);
    expect(() =>
      parseBotWorldConfig({ avatars: { "bot-1": { race: "human", hat: "wizard" } } }),
    ).toThrow(ConfigValidationError);
  });

  it("rejects non-string, empty, whitespace-only, and over-256-char bot ids across all sections", () => {
    const overMaxId = "a".repeat(MAX_BOT_ID_LENGTH + 1);
    const badArrayValues: readonly unknown[] = [123, null, true, {}, [], "", "   ", overMaxId];

    for (const badId of badArrayValues) {
      expect(() => parseBotWorldConfig({ privacy: { rosterOnly: [badId] } })).toThrow(
        ConfigValidationError,
      );
      expect(() => parseBotWorldConfig({ roles: { reviewer: [badId] } })).toThrow(
        ConfigValidationError,
      );
    }

    for (const badKey of ["", "   ", overMaxId]) {
      expect(() =>
        parseBotWorldConfig({ avatars: { [badKey]: { race: "human" } } }),
      ).toThrow(ConfigValidationError);
    }
  });

  it("rejects invalid avatar appearance values without echoing untrusted values", () => {
    const sentinel = "x-invalid-avatar-enum";
    for (const badValue of [null, [], "dark-elf", 7, { race: sentinel }, { hair: null }]) {
      expectValidationErrorWithoutSentinel({ avatars: { "bot-a": badValue } }, sentinel);
    }
  });

  it("propagates non-ENOENT filesystem errors when loading", async () => {
    await expectDirectoryReadError(loadBotWorldConfig, "config-dir");
  });

  it("parses valid feedProviders configs with defaults, custom ids/labels, dataDir, and http-push fields", async () => {
    const dir = await makeTempDir();
    const orcaDir = join(dir, "orca-data");
    const parsed = parseBotWorldConfig({
      feedProviders: [
        { type: "grok" },
        {
          type: "orca",
          id: "orca-main",
          label: "  Orca Local  ",
          enabled: true,
          dataDir: orcaDir,
        },
        {
          type: "openbot",
          enabled: false,
        },
        {
          type: "hermes",
        },
        {
          type: "http-push",
          id: "team-push",
          label: "Team Push",
          tokenEnv: "BOT_WORLD_PUSH_TOKEN",
          ttlMs: 30_000,
        },
      ],
    });

    expect(parsed.feedProviders).toEqual([
      { type: "grok", id: "grok", label: "Grok Bot", enabled: true },
      {
        type: "orca",
        id: "orca-main",
        label: "Orca Local",
        enabled: true,
        dataDir: orcaDir,
      },
      { type: "openbot", id: "openbot", label: "OpenBot", enabled: false },
      { type: "hermes", id: "hermes", label: "Hermes", enabled: true },
      {
        type: "http-push",
        id: "team-push",
        label: "Team Push",
        enabled: true,
        tokenEnv: "BOT_WORLD_PUSH_TOKEN",
        ttlMs: 30_000,
      },
    ]);

    // Explicitly empty feedProviders array is accepted (zero providers enabled)
    expect(parseBotWorldConfig({ feedProviders: [] }).feedProviders).toEqual([]);
  });

  it("rejects invalid feedProviders entries, duplicate ids, unknown keys, and mismatched provider fields", () => {
    const sentinel = "x-secret-provider-value";

    for (const badSection of [null, "grok", 123, true, {}]) {
      expect(() => parseBotWorldConfig({ feedProviders: badSection })).toThrow(
        ConfigValidationError,
      );
    }

    const badEntries: readonly unknown[] = [
      null,
      "grok",
      [],
      {},
      { type: sentinel },
      { type: "grok", unknownKey: true },
      { type: "grok", id: "InvalidUpper" },
      { type: "grok", id: "-bad-leading" },
      { type: "grok", id: "bad-trailing-" },
      { type: "grok", id: "bad:colon" },
      { type: "grok", id: "" },
      { type: "grok", id: 123 },
      { type: "grok", id: "a".repeat(65) },
      { type: "grok", label: "" },
      { type: "grok", label: "   " },
      { type: "grok", label: 42 },
      { type: "grok", label: "l".repeat(81) },
      { type: "grok", enabled: "yes" },
      { type: "grok", enabled: null },
      { type: "grok", dataDir: `relative/${sentinel}` },
      { type: "grok", dataDir: "" },
      { type: "grok", dataDir: null },
      { type: "grok", tokenEnv: "VALID_TOKEN" },
      { type: "orca", ttlMs: 5000 },
      { type: "http-push", tokenEnv: "123_INVALID" },
      { type: "http-push", tokenEnv: `BAD-${sentinel}` },
      { type: "http-push", tokenEnv: "" },
      { type: "http-push", ttlMs: 0 },
      { type: "http-push", ttlMs: -100 },
      { type: "http-push", ttlMs: 12.5 },
      { type: "http-push", ttlMs: "5000" },
    ];
    for (const entry of badEntries) {
      expectValidationErrorWithoutSentinel({ feedProviders: [entry] }, sentinel);
    }

    // Duplicate ids (explicit or defaulted) must be rejected
    expect(() =>
      parseBotWorldConfig({
        feedProviders: [{ type: "grok" }, { type: "grok" }],
      }),
    ).toThrow(/duplicate provider id/i);
    expect(() =>
      parseBotWorldConfig({
        feedProviders: [
          { type: "orca", id: "shared-id" },
          { type: "hermes", id: "shared-id", enabled: false },
        ],
      }),
    ).toThrow(/duplicate provider id/i);
  });

  it('reserves provider id "grok" exclusively for type "grok"', () => {
    for (const nonGrokType of ["orca", "openbot", "hermes", "http-push"] as const) {
      expect(() =>
        parseBotWorldConfig({
          feedProviders: [{ type: nonGrokType, id: "grok" }],
        }),
      ).toThrow(ConfigValidationError);
      expect(() =>
        parseBotWorldConfig({
          feedProviders: [{ type: nonGrokType, id: "grok" }],
        }),
      ).toThrow(/provider id "grok" is reserved for type "grok"/i);
    }

    expect(
      parseBotWorldConfig({
        feedProviders: [{ type: "grok", id: "grok" }],
      }).feedProviders,
    ).toEqual([{ type: "grok", id: "grok", label: "Grok Bot", enabled: true }]);

    expect(
      parseBotWorldConfig({
        feedProviders: [{ type: "grok" }],
      }).feedProviders,
    ).toEqual([{ type: "grok", id: "grok", label: "Grok Bot", enabled: true }]);
  });
});

describe("bot-world local config", () => {
  it("resolves default local config at the repo root with env and explicit overrides", () => {
    const repoRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
    vi.stubEnv("BOT_WORLD_LOCAL_CONFIG", "");
    expect(resolveLocalConfigPath(null)).toBe(join(repoRoot, "bot-world.local.json"));
    expect(resolveLocalConfigPath(null, "/tmp/fallback.local.json")).toBe(
      resolve("/tmp/fallback.local.json"),
    );

    vi.stubEnv("BOT_WORLD_LOCAL_CONFIG", "/tmp/env.local.json");
    expect(resolveLocalConfigPath(null, "/tmp/fallback.local.json")).toBe(
      resolve("/tmp/env.local.json"),
    );
    expect(resolveLocalConfigPath("/tmp/explicit.local.json", "/tmp/fallback.local.json")).toBe(
      resolve("/tmp/explicit.local.json"),
    );
  });

  it("returns an empty avoid list when bot-world.local.json does not exist", async () => {
    const dir = await makeTempDir();
    const localConfig = await loadBotWorldLocalConfig(join(dir, "missing", "bot-world.local.json"));
    expect(localConfig.reservedFallbackPorts.size).toBe(0);
  });

  it("loads valid reservedFallbackPorts and allows an empty object", async () => {
    const dir = await makeTempDir();
    const emptyPath = join(dir, "empty.local.json");
    await writeFile(emptyPath, "{}", "utf8");
    expect((await loadBotWorldLocalConfig(emptyPath)).reservedFallbackPorts.size).toBe(0);

    const portsPath = join(dir, "ports.local.json");
    await writeFile(
      portsPath,
      JSON.stringify({ reservedFallbackPorts: [45101, 45102, 45101, 65535, 1] }),
      "utf8",
    );
    const loaded = await loadBotWorldLocalConfig(portsPath);
    expect(Array.from(loaded.reservedFallbackPorts).sort((a, b) => a - b)).toEqual([
      1, 45101, 45102, 65535,
    ]);
  });

  it("rejects malformed JSON, unknown keys, and invalid ports without echoing raw values", async () => {
    const dir = await makeTempDir();
    const sentinel = "x-local-config-secret";

    const badJsonPath = join(dir, "bad.local.json");
    await writeFile(badJsonPath, `{not-json ${sentinel}`, "utf8");
    const jsonErr = await loadBotWorldLocalConfig(badJsonPath).catch((error: unknown) => error);
    expect(jsonErr).toBeInstanceOf(ConfigValidationError);
    if (jsonErr instanceof Error) {
      expect(jsonErr.message).not.toContain(sentinel);
    }

    const cases: readonly unknown[] = [
      [],
      { unknownKey: [45101] },
      { reservedFallbackPorts: "45101" },
      { reservedFallbackPorts: null },
      { reservedFallbackPorts: [0] },
      { reservedFallbackPorts: [-1] },
      { reservedFallbackPorts: [65536] },
      { reservedFallbackPorts: [45101.5] },
      { reservedFallbackPorts: [sentinel] },
    ];
    for (let i = 0; i < cases.length; i += 1) {
      const filePath = join(dir, `invalid-${i}.local.json`);
      await writeFile(filePath, JSON.stringify(cases[i]), "utf8");
      const err = await loadBotWorldLocalConfig(filePath).catch((error: unknown) => error);
      expect(err).toBeInstanceOf(ConfigValidationError);
      if (err instanceof Error) {
        expect(err.message).not.toContain(sentinel);
      }
    }
  });

  it("propagates non-ENOENT filesystem errors when loading local config", async () => {
    await expectDirectoryReadError(loadBotWorldLocalConfig, "local-config-dir");
  });

  it("parses comma-separated reserved port lists and rejects invalid tokens", () => {
    expect(parseReservedPortsList("", "test").size).toBe(0);
    expect(parseReservedPortsList("   ", "test").size).toBe(0);
    expect(
      Array.from(parseReservedPortsList(" 45101 , 45102,45101 ", "test")).sort((a, b) => a - b),
    ).toEqual([45101, 45102]);

    expect(Array.from(parseReservedPortArray([45103, 45104], "test"))).toEqual([45103, 45104]);

    const sentinel = "x-bad-port-token";
    for (const badList of [sentinel, "45101,,45102", "0", "65536", "-5", "45101.5", "45101,"]) {
      let caught: unknown;
      try {
        parseReservedPortsList(badList, "test");
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ConfigValidationError);
      if (caught instanceof Error) {
        expect(caught.message).not.toContain(sentinel);
      }
    }
  });
});
