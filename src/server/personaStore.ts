import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { URL, fileURLToPath } from "node:url";
import { parseJsonObject } from "../feed/parse.ts";
import { isErrnoWithCode } from "../feed/persistence.ts";
import { isRecord } from "../shared/isRecord.ts";
import { writeFileAtomic } from "./atomicWrite.ts";
import { MAX_BOT_ID_LENGTH } from "./config.ts";
import { parseNonNegativeIntField, parseRequiredTextField } from "./storeValidation.ts";

/** Default organic-mode persistence path (`data/organic-personas.json` in the project root, gitignored). */
export const DEFAULT_ORGANIC_PERSONAS_FILE = resolve(
  fileURLToPath(new URL("../../data/organic-personas.json", import.meta.url)),
);

const MAX_PERSONA_TITLE_LENGTH = 120;
const MAX_PERSONA_BIO_LENGTH = 1000;
const MAX_PERSONA_CRITERIA_LENGTH = 1000;

const ALLOWED_PERSONA_KEYS: ReadonlySet<string> = new Set([
  "title",
  "bio",
  "criteria",
  "updatedAt",
]);

export interface BotPersona {
  readonly title: string;
  readonly bio: string;
  readonly criteria: string;
  readonly updatedAt: number;
}

interface BotPersonaInput {
  readonly title: string;
  readonly bio: string;
  readonly criteria: string;
  readonly updatedAt?: number;
}

interface PersonaStore {
  readonly filePath: string;
  readonly readAll: () => Promise<ReadonlyMap<string, BotPersona>>;
  readonly set: (
    botId: string,
    input: BotPersonaInput,
    nowMs?: number,
  ) => Promise<BotPersona>;
}

/** Error thrown when a bot persona payload or store file fails validation. */
export class PersonaValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PersonaValidationError";
  }
}

const createPersonaError = (message: string): Error => new PersonaValidationError(message);

function parseTimestamp(raw: unknown, fieldName: string, context: string): number {
  return parseNonNegativeIntField(
    raw,
    fieldName,
    context,
    createPersonaError,
    "non-negative integer timestamp",
  );
}

function parseBotId(botId: string, context: string): string {
  if (botId.includes("\0") || botId.trim().length === 0 || botId.length > MAX_BOT_ID_LENGTH) {
    throw new PersonaValidationError(
      `Invalid ${context}: bot id must be a non-empty string up to ${MAX_BOT_ID_LENGTH} characters`,
    );
  }
  return botId;
}

function validatePersonaObject(
  raw: unknown,
  context: string,
  requireUpdatedAt: boolean,
): BotPersonaInput {
  if (!isRecord(raw)) {
    throw new PersonaValidationError(`Invalid ${context}: expected JSON object`);
  }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_PERSONA_KEYS.has(key)) {
      throw new PersonaValidationError(`Invalid ${context}: unknown key "${key}"`);
    }
  }
  const title = parseRequiredTextField(raw.title, {
    fieldName: "title",
    maxLength: MAX_PERSONA_TITLE_LENGTH,
    allowNewlines: false,
    context,
    createError: createPersonaError,
  });
  const bio = parseRequiredTextField(raw.bio, {
    fieldName: "bio",
    maxLength: MAX_PERSONA_BIO_LENGTH,
    allowNewlines: true,
    context,
    createError: createPersonaError,
  });
  const criteria = parseRequiredTextField(raw.criteria, {
    fieldName: "criteria",
    maxLength: MAX_PERSONA_CRITERIA_LENGTH,
    allowNewlines: true,
    context,
    createError: createPersonaError,
  });
  if (Object.hasOwn(raw, "updatedAt") && raw.updatedAt !== undefined) {
    const updatedAt = parseTimestamp(raw.updatedAt, "updatedAt", context);
    return { title, bio, criteria, updatedAt };
  }
  if (requireUpdatedAt) {
    throw new PersonaValidationError(
      `Invalid ${context}.updatedAt: expected non-negative integer timestamp`,
    );
  }
  return { title, bio, criteria };
}

/** Validates an untrusted `PUT /api/personas/:botId` payload. */
export function parsePersonaInput(raw: unknown, context: string = "persona"): BotPersonaInput {
  return validatePersonaObject(raw, context, false);
}

function parseStoredPersona(raw: unknown, context: string): BotPersona {
  const parsed = validatePersonaObject(raw, context, true);
  if (parsed.updatedAt === undefined) {
    throw new PersonaValidationError(
      `Invalid ${context}.updatedAt: expected non-negative integer timestamp`,
    );
  }
  return {
    title: parsed.title,
    bio: parsed.bio,
    criteria: parsed.criteria,
    updatedAt: parsed.updatedAt,
  };
}

async function readPersonasFile(filePath: string): Promise<Map<string, BotPersona>> {
  let rawText: string;
  try {
    rawText = await readFile(filePath, "utf8");
  } catch (error) {
    if (isErrnoWithCode(error, "ENOENT")) {
      return new Map();
    }
    throw error;
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = parseJsonObject(rawText, "personas store");
  } catch (error) {
    throw new PersonaValidationError(
      error instanceof Error ? error.message : "Invalid personas store JSON",
    );
  }

  const personas = new Map<string, BotPersona>();
  for (const [botId, rawPersona] of Object.entries(parsed)) {
    const validId = parseBotId(botId, "personas store key");
    personas.set(validId, parseStoredPersona(rawPersona, `personas store[${validId}]`));
  }
  return personas;
}

async function writePersonasFileAtomic(
  filePath: string,
  personas: ReadonlyMap<string, BotPersona>,
): Promise<void> {
  const sortedEntries = Array.from(personas.entries()).sort(([a], [b]) => a.localeCompare(b));
  const payload = `${JSON.stringify(Object.fromEntries(sortedEntries), null, 2)}\n`;
  await writeFileAtomic(filePath, payload);
}

/**
 * Creates a file-backed persona store persisted as a JSON object mapping
 * `botId -> { title, bio, criteria, updatedAt }`, written atomically via
 * temp file + rename in the same directory.
 */
export function createPersonaStore(
  filePath: string = DEFAULT_ORGANIC_PERSONAS_FILE,
): PersonaStore {
  const resolvedPath = resolve(filePath);
  let writeQueue: Promise<void> = Promise.resolve();

  const readAll = async (): Promise<ReadonlyMap<string, BotPersona>> =>
    await readPersonasFile(resolvedPath);

  const set = (
    botId: string,
    input: BotPersonaInput,
    nowMs: number = Date.now(),
  ): Promise<BotPersona> => {
    let validId: string;
    let validatedInput: BotPersonaInput;
    let validNow: number;
    try {
      validId = parseBotId(botId, "botId");
      validatedInput = parsePersonaInput(input, "persona");
      validNow = parseTimestamp(nowMs, "updatedAt", "persona");
    } catch (error) {
      return Promise.reject(error);
    }

    const savedPersona: BotPersona = {
      title: validatedInput.title,
      bio: validatedInput.bio,
      criteria: validatedInput.criteria,
      updatedAt: validNow,
    };

    const run = writeQueue.then(async () => {
      const current = await readPersonasFile(resolvedPath);
      current.set(validId, savedPersona);
      await writePersonasFileAtomic(resolvedPath, current);
      return savedPersona;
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
    set,
  };
}
