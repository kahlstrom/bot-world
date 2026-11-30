import { dirname, isAbsolute, join, resolve } from "node:path";
import { URL } from "node:url";
import { isRecord } from "../shared/isRecord.ts";

const AVATARS_FILENAME = "avatars.json";
const CONFIG_FILENAME = "bot-world.config.json";
const TOWN_FILENAME = "town.json";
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
  readonly townFile: string;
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
 * Chooses the `avatars.json`, `bot-world.config.json`, and `town.json` paths in
 * the same data folder. In development it always uses `<repo>/data/`.
 * In packaged builds it uses `<packedRepoDataDir>/` when that folder exists,
 * falling back to `<userDataDir>/` when missing.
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
    avatarsFile: join(dirChoice.dataDir, AVATARS_FILENAME),
    configFile: join(dirChoice.dataDir, CONFIG_FILENAME),
    townFile: join(dirChoice.dataDir, TOWN_FILENAME),
    localConfigFile: join(localConfigDir, LOCAL_CONFIG_FILENAME),
    usedFallback: dirChoice.usedFallback,
    reason: dirChoice.reason,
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
