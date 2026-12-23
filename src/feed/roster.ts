import { isRecord } from "../shared/isRecord.ts";
import {
  describeNonSensitiveValue,
  parseJsonObject,
  parseNullableString,
  parseNullableTimestampMs,
  parseRequiredString,
} from "./parse.ts";
import {
  accountSliceKey,
  DEFAULT_PERSISTENCE_DIR,
  findActiveAccountSlices,
  pickNewestSlice,
  readSlicePayload,
} from "./persistence.ts";
import type { FeedSliceCache, PrivacyPolicy, RosterBot } from "./types.ts";

const ROSTER_SLICE_SUBKEY = "roster.last-roster";
const EXPECTED_SCHEMA_VERSION = 4;

function parseAvatarVersion(
  value: unknown,
  sliceKey: string,
  rowIndex: number,
): number | string | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string") {
    return value;
  }
  throw new Error(
    `Invalid roster row[${rowIndex}].avatarVersion in ${sliceKey}: expected number, string, or null`,
  );
}

function parseAvatarPhotoKey(
  value: unknown,
  sliceKey: string,
  rowIndex: number,
): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (!isRecord(value)) {
    throw new Error(
      `Invalid roster row[${rowIndex}].avatarPhoto in ${sliceKey}: expected object or null`,
    );
  }
  return parseNullableString(
    value.key,
    `roster row[${rowIndex}].avatarPhoto.key in ${sliceKey}`,
  );
}

function parseRosterRow(
  rawRow: unknown,
  sliceKey: string,
  rowIndex: number,
): RosterBot | null {
  if (!isRecord(rawRow)) {
    throw new Error(`Invalid roster row[${rowIndex}] in ${sliceKey}: expected object`);
  }

  if (rawRow.isRemovedFromSidebar === true || rawRow.isGroup === true) {
    return null;
  }

  const fieldCtx = (field: string): string => `roster row[${rowIndex}].${field} in ${sliceKey}`;

  return {
    id: parseRequiredString(rawRow.id, fieldCtx("id"), false),
    name: parseRequiredString(rawRow.name, fieldCtx("name"), true),
    avatarColor: parseNullableString(rawRow.avatarColor, fieldCtx("avatarColor")),
    avatarShape: parseNullableString(rawRow.avatarShape, fieldCtx("avatarShape")),
    avatarVersion: parseAvatarVersion(rawRow.avatarVersion, sliceKey, rowIndex),
    avatarPhotoKey: parseAvatarPhotoKey(rawRow.avatarPhoto, sliceKey, rowIndex),
    createdAt: parseNullableTimestampMs(rawRow.createdAt, fieldCtx("createdAt")),
    lastActivityAt: parseNullableTimestampMs(
      rawRow.lastActivityAt,
      fieldCtx("lastActivityAt"),
    ),
    awaitingUserResponse: Boolean(rawRow.awaitingUserResponse),
  };
}

/**
 * Reads the active account's `roster.last-roster` slice (`.blob` or `.kblob`)
 * from the Grok Bot persistence directory and returns only safe metadata for
 * live non-group bots. Never falls back to another account's roster.
 */
export async function readRoster(
  dir: string = DEFAULT_PERSISTENCE_DIR,
  cache?: FeedSliceCache,
  privacy?: PrivacyPolicy,
): Promise<RosterBot[]> {
  const { activeAccount, slices } = await findActiveAccountSlices(
    dir,
    (key, active) => active !== null && key === accountSliceKey(active, ROSTER_SLICE_SUBKEY),
    { cache, privacy },
  );
  const [firstSlice, ...restSlices] = slices;
  if (firstSlice === undefined) {
    cache?.roster.clear();
    if (activeAccount === null) {
      throw new Error(`No roster slice (*.${ROSTER_SLICE_SUBKEY}) found in ${dir}`);
    }
    throw new Error(
      `No roster slice (${accountSliceKey(activeAccount, ROSTER_SLICE_SUBKEY)}) found for active account ${activeAccount} in ${dir}`,
    );
  }

  const newest = pickNewestSlice([firstSlice, ...restSlices]);
  const cached = cache?.roster.get(newest.filePath);
  if (cached !== undefined && cached.mtimeNs === newest.mtimeNs) {
    return [...cached.value];
  }

  const rawText = await readSlicePayload(newest);
  const parsed = parseJsonObject(rawText, `roster slice (${newest.key})`);

  if (parsed.schemaVersion !== EXPECTED_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported roster schemaVersion: expected ${EXPECTED_SCHEMA_VERSION}, got ${describeNonSensitiveValue(parsed.schemaVersion)} (${newest.key})`,
    );
  }

  if (!isRecord(parsed.value) || !Array.isArray(parsed.value.rows)) {
    throw new Error(
      `Invalid roster slice payload (${newest.key}): expected value.rows array`,
    );
  }

  const bots: RosterBot[] = [];
  for (let i = 0; i < parsed.value.rows.length; i += 1) {
    const bot = parseRosterRow(parsed.value.rows[i], newest.key, i);
    if (bot !== null) {
      bots.push(bot);
    }
  }

  if (cache !== undefined) {
    cache.roster.clear();
    cache.roster.set(newest.filePath, { mtimeNs: newest.mtimeNs, value: bots });
  }

  return [...bots];
}
