import { readFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { isRecord } from "../shared/isRecord.ts";
import {
  chooseDataPaths,
  isAllowedNavigationUrl,
  parsePackConfig,
  resolveStaticDir,
} from "./desktopConfig.ts";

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
    expect(choice.avatarsFile).toBe(`${expectedDir}/avatars.json`);
    expect(choice.configFile).toBe(`${expectedDir}/bot-world.config.json`);
    expect(choice.townFile).toBe(`${expectedDir}/town.json`);
    expect(choice.localConfigFile).toBe(expectedLocalConfigFile);
    expect(dirname(choice.configFile)).toBe(dirname(choice.avatarsFile));
    expect(dirname(choice.townFile)).toBe(dirname(choice.avatarsFile));
    expect(choice.usedFallback).toBe(usedFallback);
  };

  it("uses the repo data folder for avatars.json, bot-world.config.json, and town.json in development", () => {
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
