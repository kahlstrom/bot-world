import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTempDirTracker, writeSlice } from "../../test/support/feedFixtures.ts";
import {
  DEFAULT_FALLBACK_PREFERRED_PORT,
  startServer,
  type RunningServer,
} from "../server/server.ts";
import { isRecord } from "../shared/isRecord.ts";
import {
  buildDesktopServerOptions,
  chooseDataPaths,
  isAllowedNavigationUrl,
  parsePackConfig,
  resolveStaticDir,
} from "./desktopConfig.ts";

const { makeTempDir, cleanup } = createTempDirTracker("bot-world-desktop-config-");
const activeServers: RunningServer[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  while (activeServers.length > 0) {
    const server = activeServers.pop();
    if (server !== undefined) {
      await server.stop();
    }
  }
  await cleanup();
});

describe("parsePackConfig", () => {
  it("parses valid absolute repoDataDir", () => {
    const raw = JSON.stringify({ repoDataDir: "/Users/example/Dev/bot-world/data" });
    expect(parsePackConfig(raw)).toEqual({
      repoDataDir: "/Users/example/Dev/bot-world/data",
    });
  });

  it("returns null for malformed JSON, missing field, or relative path", () => {
    expect(parsePackConfig("{bad")).toBeNull();
    expect(parsePackConfig("null")).toBeNull();
    expect(parsePackConfig(JSON.stringify({}))).toBeNull();
    expect(parsePackConfig(JSON.stringify({ repoDataDir: "" }))).toBeNull();
    expect(parsePackConfig(JSON.stringify({ repoDataDir: "data" }))).toBeNull();
    expect(parsePackConfig(JSON.stringify({ repoDataDir: 42 }))).toBeNull();
  });
});

describe("chooseDataPaths", () => {
  const repoDataDir = "/Users/example/Dev/bot-world/data";
  const userDataDir = "/Users/example/Library/Application Support/Bot World";

  const expectFolderChoice = (
    choice: ReturnType<typeof chooseDataPaths>,
    expectedDir: string,
    expectedLocalConfigFile: string,
    usedFallback: boolean,
  ): void => {
    expect(choice.dataDir).toBe(expectedDir);
    expect(choice.avatarsFile).toBe(`${expectedDir}/organic-avatars.json`);
    expect(choice.avatarsFile).not.toBe(`${expectedDir}/avatars.json`);
    expect(choice.configFile).toBe(`${expectedDir}/bot-world.config.json`);
    expect(choice.settingsFile).toBe(`${expectedDir}/bot-world.settings.json`);
    expect(choice.townFile).toBe(`${expectedDir}/organic-town.json`);
    expect(choice.townFile).not.toBe(`${expectedDir}/town.json`);
    expect(choice.personasFile).toBe(`${expectedDir}/organic-personas.json`);
    expect(choice.buildLogFile).toBe(`${expectedDir}/organic-build-log.json`);
    expect(choice.ownershipFile).toBe(`${expectedDir}/organic-ownership.json`);
    expect(choice.socialFile).toBe(`${expectedDir}/organic-social.json`);
    expect(choice.socialFile).not.toBe(`${expectedDir}/social.json`);
    expect(choice.localConfigFile).toBe(expectedLocalConfigFile);
    expect(dirname(choice.configFile)).toBe(dirname(choice.avatarsFile));
    expect(dirname(choice.settingsFile)).toBe(dirname(choice.avatarsFile));
    expect(dirname(choice.townFile)).toBe(dirname(choice.avatarsFile));
    expect(dirname(choice.personasFile)).toBe(dirname(choice.avatarsFile));
    expect(dirname(choice.buildLogFile)).toBe(dirname(choice.avatarsFile));
    expect(dirname(choice.ownershipFile)).toBe(dirname(choice.avatarsFile));
    expect(dirname(choice.socialFile)).toBe(dirname(choice.avatarsFile));
    expect(choice.usedFallback).toBe(usedFallback);
  };

  it("uses the repo data folder for organic files and bot-world.config.json in development", () => {
    const choice = chooseDataPaths({
      isPackaged: false,
      appPath: "/Users/example/Dev/bot-world",
      packedRepoDataDir: null,
      userDataDir,
      isExistingDirectory: () => false,
    });

    expectFolderChoice(
      choice,
      repoDataDir,
      "/Users/example/Dev/bot-world/bot-world.local.json",
      false,
    );
    expect(choice.reason).toBeNull();
  });

  it("uses the pack-time repo data directory in packaged builds when the folder exists", () => {
    const choice = chooseDataPaths({
      isPackaged: true,
      appPath: "/Applications/Bot World.app/Contents/Resources/app.asar",
      packedRepoDataDir: repoDataDir,
      userDataDir,
      isExistingDirectory: (dirPath) => dirPath === repoDataDir,
    });

    expectFolderChoice(
      choice,
      repoDataDir,
      "/Users/example/Dev/bot-world/bot-world.local.json",
      false,
    );
    expect(choice.reason).toBeNull();
  });

  it("falls back to userData for both files when the packed repo data folder is missing", () => {
    const choice = chooseDataPaths({
      isPackaged: true,
      appPath: "/tmp/Bot World.app/Contents/Resources/app.asar",
      packedRepoDataDir: repoDataDir,
      userDataDir,
      isExistingDirectory: () => false,
    });

    expectFolderChoice(choice, userDataDir, `${userDataDir}/bot-world.local.json`, true);
    expect(choice.reason).toContain(repoDataDir);
  });

  it("falls back to userData for both files when pack config has no valid absolute path", () => {
    const choice = chooseDataPaths({
      isPackaged: true,
      appPath: "/tmp/Bot World.app/Contents/Resources/app.asar",
      packedRepoDataDir: null,
      userDataDir,
      isExistingDirectory: () => true,
    });

    expectFolderChoice(choice, userDataDir, `${userDataDir}/bot-world.local.json`, true);
    expect(choice.reason).not.toBeNull();
  });
});

describe("buildDesktopServerOptions", () => {
  it("always configures organic mode with explicit organic paths inside dataDir", () => {
    vi.stubEnv("BOT_WORLD_MODE", "classic");
    vi.stubEnv("BOT_WORLD_LOCAL_CONFIG", "");

    const dataPaths = chooseDataPaths({
      isPackaged: true,
      appPath: "/Applications/Bot World.app/Contents/Resources/app.asar",
      packedRepoDataDir: "/Users/example/Dev/bot-world/data",
      userDataDir: "/Users/example/Library/Application Support/Bot World",
      isExistingDirectory: (dirPath) => dirPath === "/Users/example/Dev/bot-world/data",
    });

    const serverOptions = buildDesktopServerOptions({
      staticDir: "/Applications/Bot World.app/Contents/Resources/app.asar/dist",
      dataPaths,
    });

    expect(serverOptions).toEqual({
      mode: "organic",
      port: DEFAULT_FALLBACK_PREFERRED_PORT,
      fallbackToFreePort: true,
      staticDir: "/Applications/Bot World.app/Contents/Resources/app.asar/dist",
      avatarsFile: "/Users/example/Dev/bot-world/data/organic-avatars.json",
      configFile: "/Users/example/Dev/bot-world/data/bot-world.config.json",
      settingsFile: "/Users/example/Dev/bot-world/data/bot-world.settings.json",
      townFile: "/Users/example/Dev/bot-world/data/organic-town.json",
      personasFile: "/Users/example/Dev/bot-world/data/organic-personas.json",
      buildLogFile: "/Users/example/Dev/bot-world/data/organic-build-log.json",
      ownershipFile: "/Users/example/Dev/bot-world/data/organic-ownership.json",
      socialFile: "/Users/example/Dev/bot-world/data/organic-social.json",
      localConfigFile: "/Users/example/Dev/bot-world/bot-world.local.json",
    });
  });

  it("boots the embedded server in organic mode and writes only organic files inside dataDir", async () => {
    vi.stubEnv("BOT_WORLD_MODE", "classic");
    vi.stubEnv("BOT_WORLD_LOCAL_CONFIG", "");

    const rootDir = await makeTempDir();
    const appDir = join(rootDir, "app");
    const dataDir = join(appDir, "data");
    const staticDir = join(appDir, "dist");
    const cacheDir = join(rootDir, "cache");
    const sessionsDir = join(rootDir, "sessions");
    const jobsDir = join(rootDir, "jobs");
    const now = Date.now();

    await Promise.all([
      mkdir(dataDir, { recursive: true }),
      mkdir(staticDir, { recursive: true }),
      mkdir(cacheDir, { recursive: true }),
      mkdir(sessionsDir, { recursive: true }),
    ]);
    await writeFile(join(staticDir, "index.html"), "<!doctype html><html><body>ok</body></html>");
    await writeSlice(cacheDir, "sand.client.slice.account.acct-desktop.roster.last-roster", {
      schemaVersion: 4,
      value: {
        rows: [{ id: "bot-desktop", name: "DesktopBot", lastActivityAt: now - 1_000 }],
      },
    });
    await writeFile(
      join(sessionsDir, "desktop.running.json"),
      JSON.stringify({ heartbeatAtMs: now }),
      "utf8",
    );

    const dataPaths = chooseDataPaths({
      isPackaged: false,
      appPath: appDir,
      packedRepoDataDir: null,
      userDataDir: join(rootDir, "userData"),
      isExistingDirectory: () => false,
    });
    const desktopOptions = buildDesktopServerOptions({
      staticDir: resolveStaticDir(appDir),
      dataPaths,
    });

    const server = await startServer({
      ...desktopOptions,
      port: 0,
      cacheDir,
      sessionsDir,
      jobsDir,
      pollMs: 5000,
    });
    activeServers.push(server);

    const indexRes = await fetch(`${server.url}/`);
    expect(indexRes.status).toBe(200);
    expect(await indexRes.text()).toContain("<body>ok</body>");

    const worldBody: unknown = await (await fetch(`${server.url}/api/world`)).json();
    expect(worldBody).toMatchObject({ mode: "organic", townRevision: 0 });

    const organicPaths = [
      "/api/personas",
      "/api/build-log",
      "/api/organic/catalog",
      "/api/organic/summary",
    ];
    for (const path of organicPaths) {
      const response = await fetch(`${server.url}${path}`);
      expect(response.status).toBe(200);
    }

    const saveAvatarRes = await fetch(`${server.url}/api/avatars/bot-desktop`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        race: "human",
        sex: "female",
        height: "medium",
        build: "medium",
        hair: "black",
        skin: "fair",
        clothing: "teal",
      }),
    });
    expect(saveAvatarRes.status).toBe(200);

    const savePersonaRes = await fetch(`${server.url}/api/personas/bot-desktop`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "Town Builder",
        bio: "Builds organic rooms",
        criteria: "Keep paths connected",
      }),
    });
    expect(savePersonaRes.status).toBe(200);

    const actionRes = await fetch(`${server.url}/api/organic/actions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        botId: "bot-desktop",
        reason: "Add starter path",
        actions: [{ type: "path", x: 1, y: 1, on: true }],
      }),
    });
    expect(actionRes.status).toBe(200);

    const files = (await readdir(dataDir)).sort();
    expect(files).toEqual([
      "organic-avatars.json",
      "organic-build-log.json",
      "organic-ownership.json",
      "organic-personas.json",
      "organic-town.json",
    ]);
    expect(files).not.toContain("town.json");
    expect(files).not.toContain("avatars.json");

    const patchSettingsRes = await fetch(`${server.url}/api/settings`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ social: { dailyCap: 12 } }),
    });
    expect(patchSettingsRes.status).toBe(200);

    const savedSettingsRaw = await readFile(join(dataDir, "bot-world.settings.json"), "utf8");
    const savedSettings: unknown = JSON.parse(savedSettingsRaw);
    expect(savedSettings).toMatchObject({ social: { dailyCap: 12 } });
  });
});

describe("resolveStaticDir", () => {
  it("resolves dist inside appPath for both dev and packaged app.asar paths", () => {
    expect(resolveStaticDir("/Users/example/Dev/bot-world")).toBe(
      "/Users/example/Dev/bot-world/dist",
    );
    expect(resolveStaticDir("/tmp/Bot World.app/Contents/Resources/app.asar")).toBe(
      "/tmp/Bot World.app/Contents/Resources/app.asar/dist",
    );
  });

  it("keeps the desktop main entry outside the served static root", async () => {
    const repoRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
    const pkgText = await readFile(resolve(repoRoot, "package.json"), "utf8");
    const pkg: unknown = JSON.parse(pkgText);
    const mainEntry = isRecord(pkg) && typeof pkg.main === "string" ? pkg.main : "";
    const staticRoot = resolveStaticDir(repoRoot);
    const resolvedMain = resolve(repoRoot, mainEntry);

    expect(mainEntry).toBe("dist-desktop/main.mjs");
    expect(relative(staticRoot, resolvedMain).startsWith("..")).toBe(true);
  });
});

describe("isAllowedNavigationUrl", () => {
  it("allows only http URLs on the exact bound server origin", () => {
    const serverUrl = "http://127.0.0.1:4320";
    expect(isAllowedNavigationUrl("http://127.0.0.1:4320/", serverUrl)).toBe(true);
    expect(isAllowedNavigationUrl("http://127.0.0.1:4320/town?view=1", serverUrl)).toBe(true);

    expect(isAllowedNavigationUrl("http://127.0.0.1:4310/", serverUrl)).toBe(false);
    expect(isAllowedNavigationUrl("http://localhost:4320/", serverUrl)).toBe(false);
    expect(isAllowedNavigationUrl("https://example.com/", serverUrl)).toBe(false);
    expect(isAllowedNavigationUrl("file:///etc/passwd", serverUrl)).toBe(false);
    expect(isAllowedNavigationUrl("javascript:alert(1)", serverUrl)).toBe(false);
    expect(isAllowedNavigationUrl("not a url", serverUrl)).toBe(false);
  });
});
