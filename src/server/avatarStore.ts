import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { URL, fileURLToPath } from "node:url";
import { parseJsonObject } from "../feed/parse.ts";
import { isErrnoWithCode } from "../feed/persistence.ts";
import {
  AvatarValidationError,
  defaultAppearanceForBotId,
  parseAvatarAppearance,
  type AvatarAppearance,
  type PartialAvatarAppearance,
} from "../shared/avatar.ts";
import { writeFileAtomic } from "./atomicWrite.ts";

/** Default persistence path (`data/avatars.json` in the project root, gitignored). */
export const DEFAULT_AVATARS_FILE = resolve(
  fileURLToPath(new URL("../../data/avatars.json", import.meta.url)),
);

/** Default organic-mode persistence path (`data/organic-avatars.json` in the project root, gitignored). */
export const DEFAULT_ORGANIC_AVATARS_FILE = resolve(
  fileURLToPath(new URL("../../data/organic-avatars.json", import.meta.url)),
);

interface AvatarStore {
  readonly filePath: string;
  readonly readAll: () => Promise<ReadonlyMap<string, AvatarAppearance>>;
  readonly get: (botId: string) => Promise<AvatarAppearance>;
  readonly set: (botId: string, appearance: AvatarAppearance) => Promise<AvatarAppearance>;
}

async function readStoreFile(filePath: string): Promise<Map<string, AvatarAppearance>> {
  let rawText: string;
  try {
    rawText = await readFile(filePath, "utf8");
  } catch (error) {
    if (isErrnoWithCode(error, "ENOENT")) {
      return new Map();
    }
    throw error;
  }

  const parsed = parseJsonObject(rawText, "avatars store");
  const appearances = new Map<string, AvatarAppearance>();

  for (const [botId, rawAppearance] of Object.entries(parsed)) {
    if (botId.trim().length === 0) {
      throw new Error("Invalid avatars store: bot id must be a non-empty string");
    }
    appearances.set(botId, parseAvatarAppearance(rawAppearance, "avatars store entry"));
  }

  return appearances;
}

async function writeStoreFileAtomic(
  filePath: string,
  appearances: ReadonlyMap<string, AvatarAppearance>,
): Promise<void> {
  const sortedEntries = Array.from(appearances.entries()).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  const payload = `${JSON.stringify(Object.fromEntries(sortedEntries), null, 2)}\n`;
  await writeFileAtomic(filePath, payload);
}

/**
 * Creates a file-backed avatar appearance store backed by a JSON map of
 * `botId -> AvatarAppearance`, written atomically via temp file + rename in
 * the same directory.
 */
export function createAvatarStore(
  filePath: string = DEFAULT_AVATARS_FILE,
  defaultOverrides?: ReadonlyMap<string, PartialAvatarAppearance>,
): AvatarStore {
  const resolvedPath = resolve(filePath);
  let writeQueue: Promise<void> = Promise.resolve();

  const readAll = async (): Promise<ReadonlyMap<string, AvatarAppearance>> =>
    await readStoreFile(resolvedPath);

  const get = async (botId: string): Promise<AvatarAppearance> => {
    const appearances = await readStoreFile(resolvedPath);
    return (
      appearances.get(botId) ??
      defaultAppearanceForBotId(botId, defaultOverrides?.get(botId))
    );
  };

  const set = (botId: string, appearance: AvatarAppearance): Promise<AvatarAppearance> => {
    if (botId.trim().length === 0) {
      return Promise.reject(new AvatarValidationError("Invalid bot id: must be non-empty"));
    }
    const validated = parseAvatarAppearance(appearance, "appearance");

    const run = writeQueue.then(async () => {
      const current = await readStoreFile(resolvedPath);
      current.set(botId, validated);
      await writeStoreFileAtomic(resolvedPath, current);
      return validated;
    });

    writeQueue = run.then(
      () => undefined,
      () => undefined,
    );

    return run;
  };

  return {
    filePath: resolvedPath,
    readAll,
    get,
    set,
  };
}
