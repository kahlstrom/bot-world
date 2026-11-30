import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, posix, win32 } from "node:path";
import { TextDecoder } from "node:util";
import { BASE32_ALPHABET } from "./base32.ts";
import { parseJsonObject } from "./parse.ts";
import type { FeedSliceCache, SliceFile } from "./types.ts";

const BLOB_SUFFIX = ".blob";
const GROK_BOT_APP_NAME = "Grok Bot";
const PERSISTENCE_SUBDIR = "sand-client-persistence";

/** Creates an empty per-server slice metadata cache. */
export function createFeedSliceCache(): FeedSliceCache {
  return {
    roster: new Map(),
    activity: new Map(),
    usage: new Map(),
  };
}
const BASE32_VALUES: ReadonlyMap<string, number> = new Map(
  Array.from(BASE32_ALPHABET, (char, index) => [char, index]),
);
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

/**
 * Computes the default Grok Bot desktop data directory for the given platform,
 * environment variables, and home directory.
 *
 * - macOS (`darwin`): `<homedir>/Library/Application Support/Grok Bot`
 * - Windows (`win32`): `<APPDATA>\Grok Bot` (fallback: `<homedir>\AppData\Roaming\Grok Bot`)
 * - Linux / other POSIX: `<XDG_CONFIG_HOME>/Grok Bot` or `<homedir>/.config/Grok Bot`
 */
export function defaultGrokBotDataDir(
  platform: NodeJS.Platform = process.platform,
  env: Readonly<Record<string, string | undefined>> = process.env,
  homeDir: string = homedir(),
): string {
  if (platform === "darwin") {
    return posix.join(homeDir, "Library", "Application Support", GROK_BOT_APP_NAME);
  }
  if (platform === "win32") {
    const appData = env.APPDATA?.trim();
    if (appData !== undefined && appData.length > 0) {
      return win32.join(appData, GROK_BOT_APP_NAME);
    }
    return win32.join(homeDir, "AppData", "Roaming", GROK_BOT_APP_NAME);
  }
  const xdgConfigHome = env.XDG_CONFIG_HOME?.trim();
  if (xdgConfigHome !== undefined && xdgConfigHome.length > 0) {
    return posix.join(xdgConfigHome, GROK_BOT_APP_NAME);
  }
  return posix.join(homeDir, ".config", GROK_BOT_APP_NAME);
}

/** Derives the `sand-client-persistence` directory from a Grok Bot data directory. */
export function persistenceDirForDataDir(dataDir: string): string {
  return join(dataDir, PERSISTENCE_SUBDIR);
}

/** Default Grok Bot desktop persistence cache directory for the current OS. */
export const DEFAULT_PERSISTENCE_DIR = persistenceDirForDataDir(defaultGrokBotDataDir());

/**
 * Decodes a `sand-client-persistence/*.blob` filename (lowercase RFC 4648
 * base32, unpadded, `.blob` suffix) to its UTF-8 slice key.
 * Returns `null` for any invalid name.
 */
export function decodeSliceName(fileName: string): string | null {
  if (!fileName.endsWith(BLOB_SUFFIX)) {
    return null;
  }
  const encoded = fileName.slice(0, -BLOB_SUFFIX.length);
  if (encoded.length === 0) {
    return null;
  }

  let bitBuffer = 0;
  let bitCount = 0;
  const bytes: number[] = [];

  for (const char of encoded) {
    const value = BASE32_VALUES.get(char);
    if (value === undefined) {
      return null;
    }
    bitBuffer = (bitBuffer << 5) | value;
    bitCount += 5;
    if (bitCount >= 8) {
      bitCount -= 8;
      bytes.push((bitBuffer >> bitCount) & 0xff);
      bitBuffer &= (1 << bitCount) - 1;
    }
  }

  // RFC 4648 unpadded base32 leaves 0..4 trailing zero bits; 5..7 means invalid length.
  if (bitCount >= 5 || bitBuffer !== 0) {
    return null;
  }

  try {
    return UTF8_DECODER.decode(Uint8Array.from(bytes));
  } catch {
    return null;
  }
}

export function isErrnoWithCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === code
  );
}

/** Picks the slice with the newest mtime, breaking ties deterministically by fileName. */
export function pickNewestSlice(slices: readonly [SliceFile, ...SliceFile[]]): SliceFile {
  let newest = slices[0];
  for (let i = 1; i < slices.length; i += 1) {
    const candidate = slices[i];
    if (candidate === undefined) continue;
    if (
      candidate.mtimeNs > newest.mtimeNs ||
      (candidate.mtimeNs === newest.mtimeNs && candidate.fileName > newest.fileName)
    ) {
      newest = candidate;
    }
  }
  return newest;
}

/**
 * Finds `.blob` files in `dir` whose decoded slice key satisfies `match`.
 * Only matching files are `stat`ed, so unrelated slices are never touched.
 */
export async function findSlices(
  dir: string,
  match: (key: string) => boolean,
): Promise<SliceFile[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const slices: SliceFile[] = [];

  for (const entry of entries) {
    if (!entry.isFile() && !entry.isSymbolicLink()) {
      continue;
    }
    const key = decodeSliceName(entry.name);
    if (key === null || !match(key)) {
      continue;
    }

    const filePath = join(dir, entry.name);
    try {
      const info = await stat(filePath, { bigint: true });
      if (!info.isFile()) {
        continue;
      }
      slices.push({
        fileName: entry.name,
        filePath,
        key,
        mtimeNs: info.mtimeNs,
      });
    } catch (error) {
      if (isErrnoWithCode(error, "ENOENT")) {
        continue;
      }
      throw error;
    }
  }

  return slices;
}

/**
 * Lists regular files / symlinks in `dir` whose names end with `suffix` (with
 * a non-empty stem), sorted lexicographically. Returns `null` if `dir` does
 * not exist (`ENOENT`).
 */
export async function listSuffixedFiles(
  dir: string,
  suffix: string,
): Promise<string[] | null> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (isErrnoWithCode(error, "ENOENT")) {
      return null;
    }
    throw error;
  }

  return entries
    .filter(
      (entry) =>
        (entry.isFile() || entry.isSymbolicLink()) &&
        entry.name.endsWith(suffix) &&
        entry.name.length > suffix.length,
    )
    .map((entry) => entry.name)
    .sort();
}

/**
 * Reads a UTF-8 JSON object file, returning `null` if the file vanished
 * (`ENOENT`) between directory listing and read.
 */
export async function readJsonObjectIfPresent(
  filePath: string,
  label: string,
): Promise<Record<string, unknown> | null> {
  let rawText: string;
  try {
    rawText = await readFile(filePath, "utf8");
  } catch (error) {
    if (isErrnoWithCode(error, "ENOENT")) {
      return null;
    }
    throw error;
  }
  return parseJsonObject(rawText, label);
}
