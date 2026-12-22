import { dirname, isAbsolute, join, resolve } from "node:path";
import { URL } from "node:url";
import { resolveLocalConfigPath } from "../server/config.ts";
import {
  DEFAULT_FALLBACK_PREFERRED_PORT,
  type StartServerOptions,
} from "../server/server.ts";
import { isRecord } from "../shared/isRecord.ts";

const ORGANIC_AVATARS_FILENAME = "organic-avatars.json";
const ORGANIC_TOWN_FILENAME = "organic-town.json";
const ORGANIC_PERSONAS_FILENAME = "organic-personas.json";
const ORGANIC_BUILD_LOG_FILENAME = "organic-build-log.json";
const ORGANIC_OWNERSHIP_FILENAME = "organic-ownership.json";
const ORGANIC_SOCIAL_FILENAME = "organic-social.json";
const CONFIG_FILENAME = "bot-world.config.json";
const BOT_WORLD_SETTINGS_FILENAME = "bot-world.settings.json";
const LOCAL_CONFIG_FILENAME = "bot-world.local.json";

interface PackConfig {
  readonly repoDataDir: string;
}

interface ChooseDataPathsOptions {
  readonly isPackaged: boolean;
  readonly appPath: string;
  readonly packedRepoDataDir: string | null;
  readonly userDataDir: string;
  readonly isExistingDirectory: (dirPath: string) => boolean;
}

interface DataPathsChoice {
  readonly dataDir: string;
  readonly avatarsFile: string;
  readonly configFile: string;
  readonly settingsFile: string;
  readonly townFile: string;
  readonly personasFile: string;
  readonly buildLogFile: string;
  readonly ownershipFile: string;
  readonly socialFile: string;
  readonly localConfigFile: string;
  readonly usedFallback: boolean;
  readonly reason: string | null;
}

/**
 * Parses the pack-time metadata JSON containing the repository's absolute
 * `data/` directory path. Returns `null` if invalid or non-absolute.
 */
export function parsePackConfig(rawText: string): PackConfig | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) {
    return null;
  }

  const repoDataDir = parsed.repoDataDir;
  if (typeof repoDataDir !== "string" || repoDataDir.trim().length === 0) {
    return null;
  }
  if (!isAbsolute(repoDataDir)) {
    return null;
  }
  return { repoDataDir };
}

function chooseDataDir(options: ChooseDataPathsOptions): {
  readonly dataDir: string;
  readonly usedFallback: boolean;
  readonly reason: string | null;
} {
  if (!options.isPackaged) {
    return {
      dataDir: join(resolve(options.appPath), "data"),
      usedFallback: false,
      reason: null,
    };
  }

  const packedDir = options.packedRepoDataDir;
  if (packedDir === null || packedDir.trim().length === 0 || !isAbsolute(packedDir)) {
    return {
      dataDir: resolve(options.userDataDir),
      usedFallback: true,
      reason: "pack config missing valid repo data directory",
    };
  }

  if (!options.isExistingDirectory(packedDir)) {
    return {
      dataDir: resolve(options.userDataDir),
      usedFallback: true,
      reason: `repo data directory not found (${packedDir})`,
    };
  }

  return {
    dataDir: packedDir,
    usedFallback: false,
    reason: null,
  };
}

/**
 * Chooses the organic world data paths (`organic-avatars.json`, `organic-town.json`,
 * `organic-personas.json`, `organic-build-log.json`, `organic-ownership.json`,
 * `organic-social.json`), `bot-world.config.json`, and `bot-world.settings.json` in
 * the same data folder. In development it always uses `<repo>/data/`. In packaged
 * builds it uses `<packedRepoDataDir>/` when that folder exists, falling back to
 * `<userDataDir>/` when missing.
 */
export function chooseDataPaths(options: ChooseDataPathsOptions): DataPathsChoice {
  const dirChoice = chooseDataDir(options);
  const localConfigDir = !options.isPackaged
    ? resolve(options.appPath)
    : dirChoice.usedFallback
      ? dirChoice.dataDir
      : dirname(dirChoice.dataDir);
  return {
    dataDir: dirChoice.dataDir,
    avatarsFile: join(dirChoice.dataDir, ORGANIC_AVATARS_FILENAME),
    configFile: join(dirChoice.dataDir, CONFIG_FILENAME),
    settingsFile: join(dirChoice.dataDir, BOT_WORLD_SETTINGS_FILENAME),
    townFile: join(dirChoice.dataDir, ORGANIC_TOWN_FILENAME),
    personasFile: join(dirChoice.dataDir, ORGANIC_PERSONAS_FILENAME),
    buildLogFile: join(dirChoice.dataDir, ORGANIC_BUILD_LOG_FILENAME),
    ownershipFile: join(dirChoice.dataDir, ORGANIC_OWNERSHIP_FILENAME),
    socialFile: join(dirChoice.dataDir, ORGANIC_SOCIAL_FILENAME),
    localConfigFile: join(localConfigDir, LOCAL_CONFIG_FILENAME),
    usedFallback: dirChoice.usedFallback,
    reason: dirChoice.reason,
  };
}

/**
 * Builds embedded server startup options for the desktop app.
 * Always configures organic mode with explicit organic data paths inside
 * `dataPaths.dataDir`, never falling back to classic `town.json` or `avatars.json`.
 */
export function buildDesktopServerOptions(options: {
  readonly staticDir: string;
  readonly dataPaths: DataPathsChoice;
}): StartServerOptions {
  return {
    mode: "organic",
    port: DEFAULT_FALLBACK_PREFERRED_PORT,
    fallbackToFreePort: true,
    staticDir: options.staticDir,
    avatarsFile: options.dataPaths.avatarsFile,
    configFile: options.dataPaths.configFile,
    settingsFile: options.dataPaths.settingsFile,
    townFile: options.dataPaths.townFile,
    personasFile: options.dataPaths.personasFile,
    buildLogFile: options.dataPaths.buildLogFile,
    ownershipFile: options.dataPaths.ownershipFile,
    socialFile: options.dataPaths.socialFile,
    localConfigFile: resolveLocalConfigPath(null, options.dataPaths.localConfigFile),
  };
}

/** Resolves the built static UI directory inside the Electron app path (`dist/`). */
export function resolveStaticDir(appPath: string): string {
  return join(resolve(appPath), "dist");
}

/** Allows navigation only within the bound local HTTP server origin. */
export function isAllowedNavigationUrl(targetUrl: string, serverUrl: string): boolean {
  let target: URL;
  let allowed: URL;
  try {
    target = new URL(targetUrl);
    allowed = new URL(serverUrl);
  } catch {
    return false;
  }
  return target.protocol === "http:" && target.origin === allowed.origin;
}
