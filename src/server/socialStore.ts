import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { URL, fileURLToPath } from "node:url";
import { parseJsonObject } from "../feed/parse.ts";
import { isErrnoWithCode } from "../feed/persistence.ts";
import { isRecord } from "../shared/isRecord.ts";
import { writeFileAtomic } from "./atomicWrite.ts";
import { MAX_BOT_ID_LENGTH } from "./config.ts";
import { parseNonNegativeIntField, parseRequiredTextField } from "./storeValidation.ts";

/** Default organic-mode persistence path (`data/organic-social.json` in the project root, gitignored). */
export const DEFAULT_ORGANIC_SOCIAL_FILE = resolve(
  fileURLToPath(new URL("../../data/organic-social.json", import.meta.url)),
);

/** Persisted schema version for `data/organic-social.json`. */
export const SOCIAL_STORE_SCHEMA_VERSION = 1;

/** Default maximum number of real-bot social encounters allowed per local calendar day. */
export const DEFAULT_DAILY_ENCOUNTER_CAP = 3;

/** Minimum allowed daily social encounter cap (`0` disables social encounters). */
export const MIN_SOCIAL_DAILY_CAP = 0;

/** Maximum allowed daily social encounter cap (1 every 5 minutes across 24 hours). */
export const MAX_SOCIAL_DAILY_CAP = 288;

/** Minimum spacing enforced between consecutive social encounters (5 minutes). */
export const MIN_SOCIAL_INTERVAL_MS = 5 * 60 * 1000;

/** Maximum number of recorded encounters retained in `data/organic-social.json`. */
export const MAX_SOCIAL_ENCOUNTERS = 200;

/** Maximum number of dialogue lines allowed in a single social encounter. */
export const MAX_ENCOUNTER_LINES = 3;

/** Maximum character length of a single encounter dialogue line. */
export const MAX_ENCOUNTER_LINE_LENGTH = 280;

/** Maximum number of active bulletin pins retained on disk. */
export const MAX_BULLETIN_PINS = 30;

/** Maximum character length of a bulletin pin message. */
export const MAX_BULLETIN_PIN_LENGTH = 200;

/** Maximum number of relationship tags retained per canonical sorted bot pair. */
export const MAX_RELATIONSHIP_TAGS_PER_PAIR = 5;

/** Maximum character length of a relationship tag. */
export const MAX_RELATIONSHIP_TAG_LENGTH = 160;

/** Maximum number of tracked town artifacts retained on disk. */
export const MAX_ARTIFACTS = 5;

/** Maximum number of history entries retained per artifact. */
export const MAX_ARTIFACT_HISTORY = 20;

/** Maximum number of active gatherings retained on disk. */
export const MAX_GATHERINGS = 10;

const MAX_DAILY_COUNT_DAYS = 90;
export const MAX_SOCIAL_ID_LENGTH = 128;
export const MAX_SOCIAL_REGION_LABEL_LENGTH = 80;
const MAX_ENCOUNTER_PARTICIPANTS = 16;
const MAX_TRACE_TEXT_LENGTH = 500;
const MAX_TRACE_KEYS = 16;
const MAX_TRACE_KEY_LENGTH = 64;
const MAX_TRACE_VALUE_LENGTH = 280;
export const MAX_ARTIFACT_NAME_LENGTH = 120;
export const MAX_ARTIFACT_NOTE_LENGTH = 200;
export const MAX_GATHERING_TITLE_LENGTH = 120;
export const MAX_GATHERING_INVITEES = 32;

const LOCAL_DATE_KEY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const PAIR_KEY_SEPARATOR = "::";

const ALLOWED_ROOT_KEYS: ReadonlySet<string> = new Set([
  "schemaVersion",
  "dailyCap",
  "dailyCounts",
  "encounters",
  "bulletinPins",
  "relationshipTags",
  "artifacts",
  "gatherings",
]);

const ALLOWED_DAILY_COUNT_KEYS: ReadonlySet<string> = new Set(["count", "lastEncounterAt"]);
const ALLOWED_ENCOUNTER_KEYS: ReadonlySet<string> = new Set([
  "id",
  "timestamp",
  "regionLabel",
  "participantIds",
  "lines",
  "trace",
]);
const ALLOWED_ENCOUNTER_LINE_KEYS: ReadonlySet<string> = new Set(["botId", "text"]);
const ALLOWED_BULLETIN_PIN_KEYS: ReadonlySet<string> = new Set([
  "id",
  "createdAt",
  "authorBotId",
  "regionLabel",
  "text",
]);
const ALLOWED_RELATIONSHIP_TAG_KEYS: ReadonlySet<string> = new Set([
  "id",
  "pairKey",
  "botIds",
  "tag",
  "updatedAt",
]);
const ALLOWED_ARTIFACT_KEYS: ReadonlySet<string> = new Set([
  "id",
  "name",
  "holderBotId",
  "history",
]);
const ALLOWED_ARTIFACT_HISTORY_KEYS: ReadonlySet<string> = new Set([
  "timestamp",
  "botId",
  "note",
]);
const ALLOWED_GATHERING_KEYS: ReadonlySet<string> = new Set([
  "id",
  "createdAt",
  "expiresAt",
  "hostBotId",
  "regionLabel",
  "title",
  "invitedBotIds",
]);

interface SocialDailyCount {
  readonly count: number;
  readonly lastEncounterAt: number;
}

interface SocialEncounterLine {
  readonly botId: string;
  readonly text: string;
}

type SocialEncounterTraceValue = string | number | boolean;

type SocialEncounterTrace = string | Readonly<Record<string, SocialEncounterTraceValue>>;

export interface SocialEncounter {
  readonly id: string;
  readonly timestamp: number;
  readonly regionLabel?: string;
  readonly participantIds: readonly string[];
  readonly lines: readonly SocialEncounterLine[];
  readonly trace?: SocialEncounterTrace;
}

export interface SocialBulletinPin {
  readonly id: string;
  readonly createdAt: number;
  readonly authorBotId: string;
  readonly regionLabel?: string;
  readonly text: string;
}

interface SocialRelationshipTag {
  readonly id: string;
  readonly pairKey: string;
  readonly botIds: readonly [string, string];
  readonly tag: string;
  readonly updatedAt: number;
}

interface SocialRelationshipTagInput {
  readonly id: string;
  readonly botIds: readonly [string, string];
  readonly pairKey?: string;
  readonly tag: string;
  readonly updatedAt: number;
}

interface SocialArtifactHistoryEntry {
  readonly timestamp: number;
  readonly botId: string;
  readonly note: string;
}

export interface SocialArtifact {
  readonly id: string;
  readonly name: string;
  readonly holderBotId: string;
  readonly history: readonly SocialArtifactHistoryEntry[];
}

export interface SocialGathering {
  readonly id: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly hostBotId: string;
  readonly regionLabel: string;
  readonly title: string;
  readonly invitedBotIds: readonly string[];
}

export interface OrganicSocialState {
  readonly schemaVersion: typeof SOCIAL_STORE_SCHEMA_VERSION;
  readonly dailyCap: number;
  readonly dailyCounts: Readonly<Record<string, SocialDailyCount>>;
  readonly encounters: readonly SocialEncounter[];
  readonly bulletinPins: readonly SocialBulletinPin[];
  readonly relationshipTags: readonly SocialRelationshipTag[];
  readonly artifacts: readonly SocialArtifact[];
  readonly gatherings: readonly SocialGathering[];
}

interface DailyEncounterStatus {
  readonly dateKey: string;
  readonly count: number;
  readonly dailyCap: number;
  readonly remaining: number;
  readonly lastEncounterAt: number | null;
  readonly capReached: boolean;
}

interface SocialStoreOptions {
  readonly defaultDailyCap?: number;
  readonly minIntervalMs?: number;
  readonly rosterOnlyIds?: ReadonlySet<string>;
}

interface SocialWriteOptions {
  readonly nowMs?: number;
  readonly rosterOnlyIds?: ReadonlySet<string>;
}

interface TransferArtifactInput {
  readonly id: string;
  readonly toBotId: string;
  readonly timestamp: number;
  readonly note: string;
}

export type SocialEncounterTraceMutation =
  | {
      readonly kind: "pin";
      readonly pin: SocialBulletinPin;
    }
  | {
      readonly kind: "relationshipTag";
      readonly tag: SocialRelationshipTagInput;
    }
  | {
      readonly kind: "passArtifact";
      readonly id?: string;
      readonly name?: string;
      readonly toBotId: string;
      readonly timestamp: number;
      readonly note: string;
    }
  | {
      readonly kind: "gathering";
      readonly gathering: SocialGathering;
    };

interface RecordEncounterWithTraceInput {
  readonly encounter: SocialEncounter;
  readonly trace?: SocialEncounterTraceMutation;
}

interface RecordEncounterWithTraceResult {
  readonly encounter: SocialEncounter;
  readonly pin?: SocialBulletinPin;
  readonly relationshipTag?: SocialRelationshipTag;
  readonly artifact?: SocialArtifact;
  readonly gathering?: SocialGathering;
  readonly dailyStatus: DailyEncounterStatus;
}

interface SocialStore {
  readonly filePath: string;
  readonly readAll: (extraRosterOnlyIds?: ReadonlySet<string>) => Promise<OrganicSocialState>;
  readonly getDailyStatus: (nowMs?: number) => Promise<DailyEncounterStatus>;
  readonly setDailyCap: (dailyCap: number) => Promise<number>;
  readonly recordEncounter: (
    encounter: SocialEncounter,
    writeOptions?: SocialWriteOptions,
  ) => Promise<SocialEncounter>;
  readonly recordEncounterWithTrace: (
    input: RecordEncounterWithTraceInput,
    writeOptions?: SocialWriteOptions,
  ) => Promise<RecordEncounterWithTraceResult>;
  readonly addBulletinPin: (
    pin: SocialBulletinPin,
    writeOptions?: Pick<SocialWriteOptions, "rosterOnlyIds">,
  ) => Promise<SocialBulletinPin>;
  readonly removeBulletinPin: (pinId: string) => Promise<boolean>;
  readonly upsertRelationshipTag: (
    input: SocialRelationshipTagInput,
    writeOptions?: Pick<SocialWriteOptions, "rosterOnlyIds">,
  ) => Promise<SocialRelationshipTag>;
  readonly upsertArtifact: (
    artifact: SocialArtifact,
    writeOptions?: Pick<SocialWriteOptions, "rosterOnlyIds">,
  ) => Promise<SocialArtifact>;
  readonly transferArtifact: (
    input: TransferArtifactInput,
    writeOptions?: Pick<SocialWriteOptions, "rosterOnlyIds">,
  ) => Promise<SocialArtifact>;
  readonly upsertGathering: (
    gathering: SocialGathering,
    writeOptions?: SocialWriteOptions,
  ) => Promise<SocialGathering>;
  readonly removeGathering: (gatheringId: string) => Promise<boolean>;
}

/** Error thrown when `data/organic-social.json` or a social entity fails validation. */
export class SocialValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SocialValidationError";
  }
}

/** Error thrown when recording an encounter would exceed the daily encounter cap. */
export class SocialDailyCapError extends Error {
  readonly dateKey: string;
  readonly count: number;
  readonly dailyCap: number;

  constructor(dateKey: string, count: number, dailyCap: number) {
    super(`Daily social encounter cap reached for ${dateKey} (${count}/${dailyCap})`);
    this.name = "SocialDailyCapError";
    this.dateKey = dateKey;
    this.count = count;
    this.dailyCap = dailyCap;
  }
}

/** Error thrown when recording an encounter violates the minimum spacing between encounters. */
export class SocialMinIntervalError extends Error {
  readonly lastEncounterAt: number;
  readonly minIntervalMs: number;
  readonly retryAfterMs: number;

  constructor(lastEncounterAt: number, minIntervalMs: number, retryAfterMs: number) {
    super(
      `Social encounter minimum interval not elapsed (wait ${Math.ceil(retryAfterMs / 1000)}s; minimum spacing is ${Math.round(minIntervalMs / 1000)}s)`,
    );
    this.name = "SocialMinIntervalError";
    this.lastEncounterAt = lastEncounterAt;
    this.minIntervalMs = minIntervalMs;
    this.retryAfterMs = retryAfterMs;
  }
}

/** Error thrown when a write attempts to include a roster-only bot (such as Notebook). */
export class SocialRosterOnlyError extends Error {
  readonly botId: string;

  constructor(botId: string, context: string = "social record") {
    super(`Roster-only bot "${botId}" is not permitted in ${context}`);
    this.name = "SocialRosterOnlyError";
    this.botId = botId;
  }
}

const createSocialError = (message: string): Error => new SocialValidationError(message);

function parseDailyCapField(raw: unknown, fieldName: string, context: string): number {
  const value = parseNonNegativeIntField(raw, fieldName, context, createSocialError);
  if (value < MIN_SOCIAL_DAILY_CAP || value > MAX_SOCIAL_DAILY_CAP) {
    throw new SocialValidationError(
      `Invalid ${context}.${fieldName}: expected integer between ${MIN_SOCIAL_DAILY_CAP} and ${MAX_SOCIAL_DAILY_CAP}`,
    );
  }
  return value;
}

function keepNewest<T>(items: readonly T[], maxLength: number): T[] {
  return items.length > maxLength ? items.slice(items.length - maxLength) : [...items];
}

function parseBoundedArray<T>(
  raw: unknown,
  fieldName: string,
  maxLength: number | null,
  context: string,
  parseItem: (item: unknown, itemContext: string) => T,
): T[] {
  if (!Array.isArray(raw)) {
    throw new SocialValidationError(`Invalid ${context}.${fieldName}: expected array`);
  }
  if (maxLength !== null && raw.length > maxLength) {
    throw new SocialValidationError(
      `Invalid ${context}.${fieldName}: exceeds ${maxLength} entries`,
    );
  }
  return raw.map((item, i) => parseItem(item, `${context}.${fieldName}[${i}]`));
}

function assertAllowedKeys(
  raw: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>,
  context: string,
): void {
  for (const key of Object.keys(raw)) {
    if (!allowedKeys.has(key)) {
      throw new SocialValidationError(`Invalid ${context}: unknown key "${key}"`);
    }
  }
}

function parseSingleLineField(
  raw: unknown,
  fieldName: string,
  maxLength: number,
  context: string,
): string {
  return parseRequiredTextField(raw, {
    fieldName,
    maxLength,
    allowNewlines: false,
    context,
    createError: createSocialError,
  });
}

function parseOptionalRegionLabel(raw: Record<string, unknown>, context: string): string | undefined {
  if (!Object.hasOwn(raw, "regionLabel") || raw.regionLabel === undefined) {
    return undefined;
  }
  return parseSingleLineField(raw.regionLabel, "regionLabel", MAX_SOCIAL_REGION_LABEL_LENGTH, context);
}

function parseBotId(raw: unknown, fieldName: string, context: string): string {
  return parseSingleLineField(raw, fieldName, MAX_BOT_ID_LENGTH, context);
}

function parseTimestamp(raw: unknown, fieldName: string, context: string): number {
  return parseNonNegativeIntField(
    raw,
    fieldName,
    context,
    createSocialError,
    "non-negative integer timestamp",
  );
}

function parseUniqueBotIdArray(
  raw: unknown,
  fieldName: string,
  minLength: number,
  maxLength: number,
  context: string,
): string[] {
  if (!Array.isArray(raw)) {
    throw new SocialValidationError(`Invalid ${context}.${fieldName}: expected array`);
  }
  if (raw.length < minLength || raw.length > maxLength) {
    throw new SocialValidationError(
      `Invalid ${context}.${fieldName}: expected between ${minLength} and ${maxLength} bot ids`,
    );
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const botId = parseBotId(raw[i], `${fieldName}[${i}]`, context);
    if (seen.has(botId)) {
      throw new SocialValidationError(
        `Invalid ${context}.${fieldName}: duplicate bot id "${botId}"`,
      );
    }
    seen.add(botId);
    result.push(botId);
  }
  return result;
}

/** Formats a Unix millisecond timestamp as a local `YYYY-MM-DD` calendar date key. */
export function formatLocalDateKey(timestampMs: number): string {
  const validTimestamp = parseTimestamp(timestampMs, "timestamp", "local date key");
  const date = new Date(validTimestamp);
  const year = String(date.getFullYear()).padStart(4, "0");
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function parseLocalDateKey(rawKey: string, context: string): string {
  const match = LOCAL_DATE_KEY_PATTERN.exec(rawKey);
  if (match === null) {
    throw new SocialValidationError(
      `Invalid ${context} key "${rawKey}": expected local YYYY-MM-DD date`,
    );
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const check = new Date(year, month - 1, day);
  if (
    check.getFullYear() !== year ||
    check.getMonth() !== month - 1 ||
    check.getDate() !== day
  ) {
    throw new SocialValidationError(
      `Invalid ${context} key "${rawKey}": not a valid calendar date`,
    );
  }
  return rawKey;
}

/** Normalizes two distinct bot ids into a canonical sorted tuple and `pairKey`. */
export function formatRelationshipPairKey(
  botIdA: string,
  botIdB: string,
): { readonly pairKey: string; readonly botIds: readonly [string, string] } {
  const first = parseBotId(botIdA, "botIds[0]", "relationship pair");
  const second = parseBotId(botIdB, "botIds[1]", "relationship pair");
  if (first === second) {
    throw new SocialValidationError(
      `Invalid relationship pair: botIds must contain two distinct bot ids`,
    );
  }
  const botIds: readonly [string, string] = first < second ? [first, second] : [second, first];
  return {
    pairKey: `${botIds[0]}${PAIR_KEY_SEPARATOR}${botIds[1]}`,
    botIds,
  };
}

function parseDailyCountEntry(raw: unknown, context: string): SocialDailyCount {
  if (!isRecord(raw)) {
    throw new SocialValidationError(`Invalid ${context}: expected JSON object`);
  }
  assertAllowedKeys(raw, ALLOWED_DAILY_COUNT_KEYS, context);
  const count = parseNonNegativeIntField(raw.count, "count", context, createSocialError);
  if (count < 1) {
    throw new SocialValidationError(`Invalid ${context}.count: expected positive integer`);
  }
  const lastEncounterAt = parseTimestamp(raw.lastEncounterAt, "lastEncounterAt", context);
  return { count, lastEncounterAt };
}

function parseDailyCounts(raw: unknown, context: string): Record<string, SocialDailyCount> {
  if (!isRecord(raw)) {
    throw new SocialValidationError(`Invalid ${context}.dailyCounts: expected JSON object`);
  }
  const entries = Object.entries(raw).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const result: Record<string, SocialDailyCount> = {};
  for (const [dateKey, rawEntry] of entries) {
    const validKey = parseLocalDateKey(dateKey, `${context}.dailyCounts`);
    result[validKey] = parseDailyCountEntry(rawEntry, `${context}.dailyCounts[${validKey}]`);
  }
  return result;
}

function parseEncounterTrace(raw: unknown, context: string): SocialEncounterTrace {
  if (typeof raw === "string") {
    return parseRequiredTextField(raw, {
      fieldName: "trace",
      maxLength: MAX_TRACE_TEXT_LENGTH,
      allowNewlines: true,
      context,
      createError: createSocialError,
    });
  }
  if (!isRecord(raw)) {
    throw new SocialValidationError(
      `Invalid ${context}.trace: expected non-empty string or flat JSON object`,
    );
  }
  const keys = Object.keys(raw).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (keys.length === 0 || keys.length > MAX_TRACE_KEYS) {
    throw new SocialValidationError(
      `Invalid ${context}.trace: expected between 1 and ${MAX_TRACE_KEYS} trace entries`,
    );
  }
  const normalized: Record<string, SocialEncounterTraceValue> = {};
  for (const key of keys) {
    const validKey = parseSingleLineField(key, `trace key`, MAX_TRACE_KEY_LENGTH, context);
    const value = raw[key];
    if (typeof value === "string") {
      normalized[validKey] = parseRequiredTextField(value, {
        fieldName: `trace.${validKey}`,
        maxLength: MAX_TRACE_VALUE_LENGTH,
        allowNewlines: true,
        context,
        createError: createSocialError,
      });
    } else if (typeof value === "number") {
      if (!Number.isFinite(value)) {
        throw new SocialValidationError(
          `Invalid ${context}.trace.${validKey}: expected finite number`,
        );
      }
      normalized[validKey] = value;
    } else if (typeof value === "boolean") {
      normalized[validKey] = value;
    } else {
      throw new SocialValidationError(
        `Invalid ${context}.trace.${validKey}: expected string, finite number, or boolean`,
      );
    }
  }
  return normalized;
}

function parseEncounter(raw: unknown, context: string): SocialEncounter {
  if (!isRecord(raw)) {
    throw new SocialValidationError(`Invalid ${context}: expected JSON object`);
  }
  assertAllowedKeys(raw, ALLOWED_ENCOUNTER_KEYS, context);
  const id = parseSingleLineField(raw.id, "id", MAX_SOCIAL_ID_LENGTH, context);
  const timestamp = parseTimestamp(raw.timestamp, "timestamp", context);
  const regionLabel = parseOptionalRegionLabel(raw, context);
  const participantIds = parseUniqueBotIdArray(
    raw.participantIds,
    "participantIds",
    2,
    MAX_ENCOUNTER_PARTICIPANTS,
    context,
  );
  const participantSet = new Set(participantIds);

  if (!Array.isArray(raw.lines)) {
    throw new SocialValidationError(`Invalid ${context}.lines: expected array`);
  }
  if (raw.lines.length < 1 || raw.lines.length > MAX_ENCOUNTER_LINES) {
    throw new SocialValidationError(
      `Invalid ${context}.lines: expected between 1 and ${MAX_ENCOUNTER_LINES} lines`,
    );
  }
  const lines: SocialEncounterLine[] = [];
  for (let i = 0; i < raw.lines.length; i += 1) {
    const rawLine = raw.lines[i];
    const lineContext = `${context}.lines[${i}]`;
    if (!isRecord(rawLine)) {
      throw new SocialValidationError(`Invalid ${lineContext}: expected JSON object`);
    }
    assertAllowedKeys(rawLine, ALLOWED_ENCOUNTER_LINE_KEYS, lineContext);
    const botId = parseBotId(rawLine.botId, "botId", lineContext);
    if (!participantSet.has(botId)) {
      throw new SocialValidationError(
        `Invalid ${lineContext}.botId: speaker "${botId}" must be in participantIds`,
      );
    }
    const text = parseRequiredTextField(rawLine.text, {
      fieldName: "text",
      maxLength: MAX_ENCOUNTER_LINE_LENGTH,
      allowNewlines: true,
      context: lineContext,
      createError: createSocialError,
    });
    lines.push({ botId, text });
  }

  const trace =
    Object.hasOwn(raw, "trace") && raw.trace !== undefined
      ? parseEncounterTrace(raw.trace, context)
      : undefined;

  return {
    id,
    timestamp,
    ...(regionLabel !== undefined ? { regionLabel } : {}),
    participantIds,
    lines,
    ...(trace !== undefined ? { trace } : {}),
  };
}

function parseBulletinPin(raw: unknown, context: string): SocialBulletinPin {
  if (!isRecord(raw)) {
    throw new SocialValidationError(`Invalid ${context}: expected JSON object`);
  }
  assertAllowedKeys(raw, ALLOWED_BULLETIN_PIN_KEYS, context);
  const id = parseSingleLineField(raw.id, "id", MAX_SOCIAL_ID_LENGTH, context);
  const createdAt = parseTimestamp(raw.createdAt, "createdAt", context);
  const authorBotId = parseBotId(raw.authorBotId, "authorBotId", context);
  const regionLabel = parseOptionalRegionLabel(raw, context);
  const text = parseRequiredTextField(raw.text, {
    fieldName: "text",
    maxLength: MAX_BULLETIN_PIN_LENGTH,
    allowNewlines: true,
    context,
    createError: createSocialError,
  });

  return {
    id,
    createdAt,
    authorBotId,
    ...(regionLabel !== undefined ? { regionLabel } : {}),
    text,
  };
}

function parseRelationshipTag(
  raw: unknown,
  context: string,
  requireCanonicalOnInput: boolean,
): SocialRelationshipTag {
  if (!isRecord(raw)) {
    throw new SocialValidationError(`Invalid ${context}: expected JSON object`);
  }
  assertAllowedKeys(raw, ALLOWED_RELATIONSHIP_TAG_KEYS, context);
  const id = parseSingleLineField(raw.id, "id", MAX_SOCIAL_ID_LENGTH, context);
  if (!Array.isArray(raw.botIds) || raw.botIds.length !== 2) {
    throw new SocialValidationError(`Invalid ${context}.botIds: expected [string, string] tuple`);
  }
  const rawFirst = parseBotId(raw.botIds[0], "botIds[0]", context);
  const rawSecond = parseBotId(raw.botIds[1], "botIds[1]", context);
  const canonical = formatRelationshipPairKey(rawFirst, rawSecond);

  if (
    requireCanonicalOnInput &&
    (rawFirst !== canonical.botIds[0] || rawSecond !== canonical.botIds[1])
  ) {
    throw new SocialValidationError(
      `Invalid ${context}.botIds: expected sorted canonical bot pair`,
    );
  }
  const hasPairKey = Object.hasOwn(raw, "pairKey") && raw.pairKey !== undefined;
  if (requireCanonicalOnInput || hasPairKey) {
    const rawPairKey = parseSingleLineField(
      raw.pairKey,
      "pairKey",
      MAX_BOT_ID_LENGTH * 2 + PAIR_KEY_SEPARATOR.length,
      context,
    );
    if (rawPairKey !== canonical.pairKey) {
      throw new SocialValidationError(
        `Invalid ${context}.pairKey: expected "${canonical.pairKey}"`,
      );
    }
  }

  const tag = parseSingleLineField(raw.tag, "tag", MAX_RELATIONSHIP_TAG_LENGTH, context);
  const updatedAt = parseTimestamp(raw.updatedAt, "updatedAt", context);

  return {
    id,
    pairKey: canonical.pairKey,
    botIds: canonical.botIds,
    tag,
    updatedAt,
  };
}

function parseArtifactHistoryEntry(raw: unknown, context: string): SocialArtifactHistoryEntry {
  if (!isRecord(raw)) {
    throw new SocialValidationError(`Invalid ${context}: expected JSON object`);
  }
  assertAllowedKeys(raw, ALLOWED_ARTIFACT_HISTORY_KEYS, context);
  const timestamp = parseTimestamp(raw.timestamp, "timestamp", context);
  const botId = parseBotId(raw.botId, "botId", context);
  const note = parseRequiredTextField(raw.note, {
    fieldName: "note",
    maxLength: MAX_ARTIFACT_NOTE_LENGTH,
    allowNewlines: true,
    context,
    createError: createSocialError,
  });
  return { timestamp, botId, note };
}

function parseArtifact(
  raw: unknown,
  context: string,
  enforceMaxHistory: boolean,
): SocialArtifact {
  if (!isRecord(raw)) {
    throw new SocialValidationError(`Invalid ${context}: expected JSON object`);
  }
  assertAllowedKeys(raw, ALLOWED_ARTIFACT_KEYS, context);
  const id = parseSingleLineField(raw.id, "id", MAX_SOCIAL_ID_LENGTH, context);
  const name = parseSingleLineField(raw.name, "name", MAX_ARTIFACT_NAME_LENGTH, context);
  const holderBotId = parseBotId(raw.holderBotId, "holderBotId", context);
  const history = parseBoundedArray(
    raw.history,
    "history",
    enforceMaxHistory ? MAX_ARTIFACT_HISTORY : null,
    context,
    parseArtifactHistoryEntry,
  );
  return {
    id,
    name,
    holderBotId,
    history: keepNewest(history, MAX_ARTIFACT_HISTORY),
  };
}

function parseGathering(raw: unknown, context: string): SocialGathering {
  if (!isRecord(raw)) {
    throw new SocialValidationError(`Invalid ${context}: expected JSON object`);
  }
  assertAllowedKeys(raw, ALLOWED_GATHERING_KEYS, context);
  const id = parseSingleLineField(raw.id, "id", MAX_SOCIAL_ID_LENGTH, context);
  const createdAt = parseTimestamp(raw.createdAt, "createdAt", context);
  const expiresAt = parseTimestamp(raw.expiresAt, "expiresAt", context);
  if (expiresAt <= createdAt) {
    throw new SocialValidationError(
      `Invalid ${context}.expiresAt: must be strictly after createdAt`,
    );
  }
  const hostBotId = parseBotId(raw.hostBotId, "hostBotId", context);
  const regionLabel = parseSingleLineField(
    raw.regionLabel,
    "regionLabel",
    MAX_SOCIAL_REGION_LABEL_LENGTH,
    context,
  );
  const title = parseSingleLineField(raw.title, "title", MAX_GATHERING_TITLE_LENGTH, context);
  const invitedBotIds = parseUniqueBotIdArray(
    raw.invitedBotIds,
    "invitedBotIds",
    0,
    MAX_GATHERING_INVITEES,
    context,
  );
  return {
    id,
    createdAt,
    expiresAt,
    hostBotId,
    regionLabel,
    title,
    invitedBotIds,
  };
}

function parseSocialState(raw: unknown, context: string): OrganicSocialState {
  if (!isRecord(raw)) {
    throw new SocialValidationError(`Invalid ${context}: expected JSON object`);
  }
  assertAllowedKeys(raw, ALLOWED_ROOT_KEYS, context);
  if (raw.schemaVersion !== SOCIAL_STORE_SCHEMA_VERSION) {
    throw new SocialValidationError(
      `Invalid ${context}.schemaVersion: expected ${SOCIAL_STORE_SCHEMA_VERSION}`,
    );
  }
  const dailyCap = parseDailyCapField(raw.dailyCap, "dailyCap", context);
  const dailyCounts = parseDailyCounts(raw.dailyCounts, context);

  const encounters = parseBoundedArray(
    raw.encounters,
    "encounters",
    MAX_SOCIAL_ENCOUNTERS,
    context,
    parseEncounter,
  );
  const bulletinPins = parseBoundedArray(
    raw.bulletinPins,
    "bulletinPins",
    MAX_BULLETIN_PINS,
    context,
    parseBulletinPin,
  );

  const pairTagCounts = new Map<string, number>();
  const relationshipTags = parseBoundedArray(
    raw.relationshipTags,
    "relationshipTags",
    null,
    context,
    (item, itemContext) => {
      const parsed = parseRelationshipTag(item, itemContext, true);
      const nextCount = (pairTagCounts.get(parsed.pairKey) ?? 0) + 1;
      if (nextCount > MAX_RELATIONSHIP_TAGS_PER_PAIR) {
        throw new SocialValidationError(
          `Invalid ${context}.relationshipTags: pair "${parsed.pairKey}" exceeds ${MAX_RELATIONSHIP_TAGS_PER_PAIR} tags`,
        );
      }
      pairTagCounts.set(parsed.pairKey, nextCount);
      return parsed;
    },
  );

  const artifacts = parseBoundedArray(
    raw.artifacts,
    "artifacts",
    MAX_ARTIFACTS,
    context,
    (item, itemContext) => parseArtifact(item, itemContext, true),
  );
  const gatherings = parseBoundedArray(
    raw.gatherings,
    "gatherings",
    MAX_GATHERINGS,
    context,
    parseGathering,
  );

  return {
    schemaVersion: SOCIAL_STORE_SCHEMA_VERSION,
    dailyCap,
    dailyCounts,
    encounters,
    bulletinPins,
    relationshipTags,
    artifacts,
    gatherings,
  };
}

function createDefaultSocialState(defaultDailyCap: number): OrganicSocialState {
  return {
    schemaVersion: SOCIAL_STORE_SCHEMA_VERSION,
    dailyCap: defaultDailyCap,
    dailyCounts: {},
    encounters: [],
    bulletinPins: [],
    relationshipTags: [],
    artifacts: [],
    gatherings: [],
  };
}

function mergeRosterOnlyIds(
  baseIds: ReadonlySet<string>,
  extraIds: ReadonlySet<string> | undefined,
): ReadonlySet<string> {
  if (extraIds === undefined || extraIds.size === 0) {
    return baseIds;
  }
  if (baseIds.size === 0) {
    return extraIds;
  }
  const merged = new Set<string>(baseIds);
  for (const id of extraIds) {
    merged.add(id);
  }
  return merged;
}

function assertNotRosterOnly(
  botIds: Iterable<string>,
  rosterOnlyIds: ReadonlySet<string>,
  context: string,
): void {
  if (rosterOnlyIds.size === 0) {
    return;
  }
  for (const botId of botIds) {
    if (rosterOnlyIds.has(botId)) {
      throw new SocialRosterOnlyError(botId, context);
    }
  }
}

/**
 * Computes daily encounter quota status for the local calendar day of `nowMs`.
 * Rolls over automatically when the local `YYYY-MM-DD` date advances.
 */
export function getDailyEncounterStatus(
  state: OrganicSocialState,
  nowMs: number = Date.now(),
): DailyEncounterStatus {
  const dateKey = formatLocalDateKey(nowMs);
  const entry = state.dailyCounts[dateKey];
  const count = entry?.count ?? 0;
  const remaining = Math.max(0, state.dailyCap - count);
  return {
    dateKey,
    count,
    dailyCap: state.dailyCap,
    remaining,
    lastEncounterAt: entry?.lastEncounterAt ?? null,
    capReached: count >= state.dailyCap,
  };
}

/** Returns only gatherings that have not expired at `nowMs`. */
export function filterActiveGatherings(
  gatherings: readonly SocialGathering[],
  nowMs: number = Date.now(),
): readonly SocialGathering[] {
  const validNow = parseTimestamp(nowMs, "nowMs", "active gathering filter");
  return gatherings.filter((gathering) => gathering.expiresAt > validNow);
}

/**
 * Strips any bot listed in `rosterOnlyIds` (such as Notebook) from all social entities
 * so roster-only bots never surface in encounters, pins, relationship tags, artifacts,
 * or gatherings.
 */
export function filterSocialStateForPrivacy(
  state: OrganicSocialState,
  rosterOnlyIds: ReadonlySet<string>,
): OrganicSocialState {
  if (rosterOnlyIds.size === 0) {
    return state;
  }

  const encounters = state.encounters.filter(
    (encounter) =>
      !encounter.participantIds.some((id) => rosterOnlyIds.has(id)) &&
      !encounter.lines.some((line) => rosterOnlyIds.has(line.botId)),
  );

  const bulletinPins = state.bulletinPins.filter((pin) => !rosterOnlyIds.has(pin.authorBotId));

  const relationshipTags = state.relationshipTags.filter(
    (tag) => !rosterOnlyIds.has(tag.botIds[0]) && !rosterOnlyIds.has(tag.botIds[1]),
  );

  const artifacts: SocialArtifact[] = [];
  for (const artifact of state.artifacts) {
    if (rosterOnlyIds.has(artifact.holderBotId)) {
      continue;
    }
    const filteredHistory = artifact.history.filter((entry) => !rosterOnlyIds.has(entry.botId));
    artifacts.push({
      ...artifact,
      history: filteredHistory,
    });
  }

  const gatherings: SocialGathering[] = [];
  for (const gathering of state.gatherings) {
    if (rosterOnlyIds.has(gathering.hostBotId)) {
      continue;
    }
    gatherings.push({
      ...gathering,
      invitedBotIds: gathering.invitedBotIds.filter((id) => !rosterOnlyIds.has(id)),
    });
  }

  return {
    schemaVersion: state.schemaVersion,
    dailyCap: state.dailyCap,
    dailyCounts: state.dailyCounts,
    encounters,
    bulletinPins,
    relationshipTags,
    artifacts,
    gatherings,
  };
}

function pruneDailyCounts(
  dailyCounts: Readonly<Record<string, SocialDailyCount>>,
): Record<string, SocialDailyCount> {
  const sortedKeys = Object.keys(dailyCounts).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const keptKeys =
    sortedKeys.length > MAX_DAILY_COUNT_DAYS
      ? sortedKeys.slice(sortedKeys.length - MAX_DAILY_COUNT_DAYS)
      : sortedKeys;
  const result: Record<string, SocialDailyCount> = {};
  for (const key of keptKeys) {
    const entry = dailyCounts[key];
    if (entry !== undefined) {
      result[key] = entry;
    }
  }
  return result;
}

function boundRelationshipTagsForPair(
  tags: readonly SocialRelationshipTag[],
  targetPairKey: string,
): SocialRelationshipTag[] {
  const matchingIndices: number[] = [];
  for (let i = 0; i < tags.length; i += 1) {
    if (tags[i]?.pairKey === targetPairKey) {
      matchingIndices.push(i);
    }
  }
  if (matchingIndices.length <= MAX_RELATIONSHIP_TAGS_PER_PAIR) {
    return [...tags];
  }
  const dropCount = matchingIndices.length - MAX_RELATIONSHIP_TAGS_PER_PAIR;
  const dropIndices = new Set<number>(matchingIndices.slice(0, dropCount));
  const kept: SocialRelationshipTag[] = [];
  for (let i = 0; i < tags.length; i += 1) {
    const item = tags[i];
    if (item !== undefined && !dropIndices.has(i)) {
      kept.push(item);
    }
  }
  return kept;
}

async function readSocialFile(
  filePath: string,
  defaultDailyCap: number,
): Promise<OrganicSocialState> {
  let rawText: string;
  try {
    rawText = await readFile(filePath, "utf8");
  } catch (error) {
    if (isErrnoWithCode(error, "ENOENT")) {
      return createDefaultSocialState(defaultDailyCap);
    }
    throw error;
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = parseJsonObject(rawText, "social store");
  } catch (error) {
    throw new SocialValidationError(
      error instanceof Error ? error.message : "Invalid social store JSON",
    );
  }

  return parseSocialState(parsed, "social store");
}

async function writeSocialFileAtomic(
  filePath: string,
  state: OrganicSocialState,
): Promise<void> {
  const payload = `${JSON.stringify(state, null, 2)}\n`;
  await writeFileAtomic(filePath, payload);
}

type ValidatedTraceMutation =
  | {
      readonly kind: "pin";
      readonly pin: SocialBulletinPin;
    }
  | {
      readonly kind: "relationshipTag";
      readonly tag: SocialRelationshipTag;
    }
  | {
      readonly kind: "passArtifact";
      readonly id?: string;
      readonly name?: string;
      readonly toBotId: string;
      readonly timestamp: number;
      readonly note: string;
    }
  | {
      readonly kind: "gathering";
      readonly gathering: SocialGathering;
    };

function visitEncounterTimestamps(
  state: OrganicSocialState,
  visit: (timestampMs: number) => void,
): void {
  for (const entry of Object.values(state.dailyCounts)) {
    visit(entry.lastEncounterAt);
  }
  for (const encounter of state.encounters) {
    visit(encounter.timestamp);
  }
}

/**
 * Returns the latest encounter timestamp recorded in `dailyCounts` or `encounters`,
 * optionally bounded to timestamps at or before `atOrBeforeMs`.
 */
export function getLastEncounterAt(
  state: OrganicSocialState,
  atOrBeforeMs?: number,
): number | null {
  let latest: number | null = null;
  visitEncounterTimestamps(state, (ts) => {
    if (atOrBeforeMs !== undefined && ts > atOrBeforeMs) {
      return;
    }
    if (latest === null || ts > latest) {
      latest = ts;
    }
  });
  return latest;
}

function findViolatingEncounterTimestamp(
  state: OrganicSocialState,
  effectiveNow: number,
  minIntervalMs: number,
): number | null {
  let latestConflict: number | null = null;
  visitEncounterTimestamps(state, (ts) => {
    if (Math.abs(effectiveNow - ts) < minIntervalMs) {
      if (latestConflict === null || ts > latestConflict) {
        latestConflict = ts;
      }
    }
  });
  return latestConflict;
}

function applyEncounterToState(
  current: OrganicSocialState,
  validatedEncounter: SocialEncounter,
  effectiveNow: number,
  minIntervalMs: number,
): {
  readonly nextState: OrganicSocialState;
  readonly dailyStatus: DailyEncounterStatus;
} {
  if (current.encounters.some((existing) => existing.id === validatedEncounter.id)) {
    throw new SocialValidationError(`Duplicate encounter id "${validatedEncounter.id}"`);
  }

  const dateKey = formatLocalDateKey(effectiveNow);
  const existingDay = current.dailyCounts[dateKey];
  const currentCount = existingDay?.count ?? 0;
  if (currentCount >= current.dailyCap) {
    throw new SocialDailyCapError(dateKey, currentCount, current.dailyCap);
  }

  if (current.dailyCap > 0 && minIntervalMs > 0) {
    const conflictingAt = findViolatingEncounterTimestamp(current, effectiveNow, minIntervalMs);
    if (conflictingAt !== null) {
      const retryAfterMs =
        effectiveNow >= conflictingAt
          ? minIntervalMs - (effectiveNow - conflictingAt)
          : conflictingAt + minIntervalMs - effectiveNow;
      throw new SocialMinIntervalError(conflictingAt, minIntervalMs, Math.max(1, retryAfterMs));
    }
  }

  const boundedEncounters = keepNewest(
    [...current.encounters, validatedEncounter],
    MAX_SOCIAL_ENCOUNTERS,
  );
  const nextDailyCounts = pruneDailyCounts({
    ...current.dailyCounts,
    [dateKey]: {
      count: currentCount + 1,
      lastEncounterAt:
        existingDay !== undefined
          ? Math.max(existingDay.lastEncounterAt, effectiveNow)
          : effectiveNow,
    },
  });

  const nextState: OrganicSocialState = {
    ...current,
    dailyCounts: nextDailyCounts,
    encounters: boundedEncounters,
  };
  return {
    nextState,
    dailyStatus: getDailyEncounterStatus(nextState, effectiveNow),
  };
}

function applyBulletinPinToState(
  current: OrganicSocialState,
  validatedPin: SocialBulletinPin,
  effectiveRosterOnly: ReadonlySet<string>,
): OrganicSocialState {
  const existing = current.bulletinPins.find((pin) => pin.id === validatedPin.id);
  if (existing !== undefined) {
    assertNotRosterOnly([existing.authorBotId], effectiveRosterOnly, "bulletin pin");
  }
  const withoutSameId = current.bulletinPins.filter((pin) => pin.id !== validatedPin.id);
  return {
    ...current,
    bulletinPins: keepNewest([...withoutSameId, validatedPin], MAX_BULLETIN_PINS),
  };
}

function applyRelationshipTagToState(
  current: OrganicSocialState,
  validatedTag: SocialRelationshipTag,
  effectiveRosterOnly: ReadonlySet<string>,
): OrganicSocialState {
  const existing = current.relationshipTags.find((tag) => tag.id === validatedTag.id);
  if (existing !== undefined) {
    assertNotRosterOnly(existing.botIds, effectiveRosterOnly, "relationship tag");
  }
  const withoutSameId = current.relationshipTags.filter((tag) => tag.id !== validatedTag.id);
  const bounded = boundRelationshipTagsForPair([...withoutSameId, validatedTag], validatedTag.pairKey);
  return {
    ...current,
    relationshipTags: bounded,
  };
}

function applyUpsertArtifactToState(
  current: OrganicSocialState,
  validatedArtifact: SocialArtifact,
  effectiveRosterOnly: ReadonlySet<string>,
): OrganicSocialState {
  const existing = current.artifacts.find((item) => item.id === validatedArtifact.id);
  if (existing !== undefined) {
    assertNotRosterOnly([existing.holderBotId], effectiveRosterOnly, "artifact");
  }
  const withoutSameId = current.artifacts.filter((item) => item.id !== validatedArtifact.id);
  return {
    ...current,
    artifacts: keepNewest([...withoutSameId, validatedArtifact], MAX_ARTIFACTS),
  };
}

function applyTransferArtifactToState(
  current: OrganicSocialState,
  input: TransferArtifactInput,
  effectiveRosterOnly: ReadonlySet<string>,
): {
  readonly nextState: OrganicSocialState;
  readonly artifact: SocialArtifact;
} {
  const index = current.artifacts.findIndex((artifact) => artifact.id === input.id);
  if (index === -1) {
    throw new SocialValidationError(`Unknown artifact id "${input.id}"`);
  }
  const existing = current.artifacts[index];
  if (existing === undefined) {
    throw new SocialValidationError(`Unknown artifact id "${input.id}"`);
  }
  assertNotRosterOnly([existing.holderBotId], effectiveRosterOnly, "artifact transfer");

  const boundedHistory = keepNewest(
    [...existing.history, { timestamp: input.timestamp, botId: input.toBotId, note: input.note }],
    MAX_ARTIFACT_HISTORY,
  );
  const updated: SocialArtifact = {
    ...existing,
    holderBotId: input.toBotId,
    history: boundedHistory,
  };
  const nextArtifacts = current.artifacts.map((item, i) => (i === index ? updated : item));
  return {
    nextState: {
      ...current,
      artifacts: nextArtifacts,
    },
    artifact: updated,
  };
}

function applyGatheringToState(
  current: OrganicSocialState,
  validatedGathering: SocialGathering,
  effectiveNow: number,
  effectiveRosterOnly: ReadonlySet<string>,
): OrganicSocialState {
  const existing = current.gatherings.find((gathering) => gathering.id === validatedGathering.id);
  if (existing !== undefined) {
    assertNotRosterOnly([existing.hostBotId], effectiveRosterOnly, "gathering");
  }
  const activeExisting = current.gatherings.filter(
    (gathering) => gathering.expiresAt > effectiveNow && gathering.id !== validatedGathering.id,
  );
  return {
    ...current,
    gatherings: keepNewest([...activeExisting, validatedGathering], MAX_GATHERINGS),
  };
}

function parseArtifactTransferFields(
  input: Pick<TransferArtifactInput, "toBotId" | "timestamp" | "note">,
  context: string,
  effectiveRosterOnly: ReadonlySet<string>,
): Pick<TransferArtifactInput, "toBotId" | "timestamp" | "note"> {
  const toBotId = parseBotId(input.toBotId, "toBotId", context);
  const timestamp = parseTimestamp(input.timestamp, "timestamp", context);
  const note = parseRequiredTextField(input.note, {
    fieldName: "note",
    maxLength: MAX_ARTIFACT_NOTE_LENGTH,
    allowNewlines: true,
    context,
    createError: createSocialError,
  });
  assertNotRosterOnly([toBotId], effectiveRosterOnly, "artifact transfer");
  return { toBotId, timestamp, note };
}

function parseAndGuardTraceMutation(
  trace: SocialEncounterTraceMutation,
  effectiveNow: number,
  effectiveRosterOnly: ReadonlySet<string>,
): ValidatedTraceMutation {
  switch (trace.kind) {
    case "pin": {
      const pin = parseBulletinPin(trace.pin, "bulletin pin");
      assertNotRosterOnly([pin.authorBotId], effectiveRosterOnly, "bulletin pin");
      return { kind: "pin", pin };
    }
    case "relationshipTag": {
      const tag = parseRelationshipTag(trace.tag, "relationship tag", false);
      assertNotRosterOnly(tag.botIds, effectiveRosterOnly, "relationship tag");
      return { kind: "relationshipTag", tag };
    }
    case "passArtifact": {
      const id =
        trace.id !== undefined
          ? parseSingleLineField(trace.id, "id", MAX_SOCIAL_ID_LENGTH, "passArtifact")
          : undefined;
      const name =
        trace.name !== undefined
          ? parseSingleLineField(trace.name, "name", MAX_ARTIFACT_NAME_LENGTH, "passArtifact")
          : undefined;
      if (id === undefined && name === undefined) {
        throw new SocialValidationError(
          "Invalid passArtifact: requires an existing id or a name for a new artifact",
        );
      }
      const fields = parseArtifactTransferFields(trace, "passArtifact", effectiveRosterOnly);
      return {
        kind: "passArtifact",
        ...(id !== undefined ? { id } : {}),
        ...(name !== undefined ? { name } : {}),
        ...fields,
      };
    }
    case "gathering": {
      const gathering = parseGathering(trace.gathering, "gathering");
      if (gathering.expiresAt <= effectiveNow) {
        throw new SocialValidationError(
          "Invalid gathering.expiresAt: gathering is already expired",
        );
      }
      assertNotRosterOnly(
        [gathering.hostBotId, ...gathering.invitedBotIds],
        effectiveRosterOnly,
        "gathering",
      );
      return { kind: "gathering", gathering };
    }
    default: {
      const unreachable: never = trace;
      throw new SocialValidationError(`Invalid trace mutation: ${String(unreachable)}`);
    }
  }
}

function applyValidatedTraceMutationToState(
  current: OrganicSocialState,
  trace: ValidatedTraceMutation,
  effectiveNow: number,
  effectiveRosterOnly: ReadonlySet<string>,
): {
  readonly nextState: OrganicSocialState;
  readonly summary: Readonly<Record<string, string>>;
  readonly pin?: SocialBulletinPin;
  readonly relationshipTag?: SocialRelationshipTag;
  readonly artifact?: SocialArtifact;
  readonly gathering?: SocialGathering;
} {
  switch (trace.kind) {
    case "pin": {
      const nextState = applyBulletinPinToState(current, trace.pin, effectiveRosterOnly);
      return {
        nextState,
        summary: { type: "pin", pinId: trace.pin.id },
        pin: trace.pin,
      };
    }
    case "relationshipTag": {
      const nextState = applyRelationshipTagToState(current, trace.tag, effectiveRosterOnly);
      return {
        nextState,
        summary: {
          type: "relationshipTag",
          tagId: trace.tag.id,
          pairKey: trace.tag.pairKey,
        },
        relationshipTag: trace.tag,
      };
    }
    case "passArtifact": {
      const existing =
        trace.id !== undefined
          ? current.artifacts.find((artifact) => artifact.id === trace.id)
          : undefined;
      if (existing !== undefined) {
        const transferred = applyTransferArtifactToState(
          current,
          {
            id: existing.id,
            toBotId: trace.toBotId,
            timestamp: trace.timestamp,
            note: trace.note,
          },
          effectiveRosterOnly,
        );
        return {
          nextState: transferred.nextState,
          summary: {
            type: "passArtifact",
            artifactId: transferred.artifact.id,
            toBotId: transferred.artifact.holderBotId,
          },
          artifact: transferred.artifact,
        };
      }
      if (trace.name === undefined) {
        throw new SocialValidationError(
          `Unknown artifact id "${trace.id ?? ""}" (provide name to create a new artifact)`,
        );
      }
      const created: SocialArtifact = {
        id: trace.id ?? randomUUID(),
        name: trace.name,
        holderBotId: trace.toBotId,
        history: [{ timestamp: trace.timestamp, botId: trace.toBotId, note: trace.note }],
      };
      const nextState = applyUpsertArtifactToState(current, created, effectiveRosterOnly);
      return {
        nextState,
        summary: {
          type: "passArtifact",
          artifactId: created.id,
          toBotId: created.holderBotId,
        },
        artifact: created,
      };
    }
    case "gathering": {
      const nextState = applyGatheringToState(
        current,
        trace.gathering,
        effectiveNow,
        effectiveRosterOnly,
      );
      return {
        nextState,
        summary: {
          type: "gathering",
          gatheringId: trace.gathering.id,
          regionLabel: trace.gathering.regionLabel,
        },
        gathering: trace.gathering,
      };
    }
    default: {
      const unreachable: never = trace;
      throw new SocialValidationError(`Unhandled trace mutation: ${String(unreachable)}`);
    }
  }
}

/**
 * Creates a file-backed organic social store persisted in `data/organic-social.json`,
 * written atomically via temp file + rename in the same directory. Enforces daily
 * encounter caps with local-date rollover and roster-only privacy exclusions.
 */
export function createSocialStore(
  filePath: string = DEFAULT_ORGANIC_SOCIAL_FILE,
  options: SocialStoreOptions = {},
): SocialStore {
  const resolvedPath = resolve(filePath);
  const defaultDailyCap = parseDailyCapField(
    options.defaultDailyCap ?? DEFAULT_DAILY_ENCOUNTER_CAP,
    "defaultDailyCap",
    "social store options",
  );
  const minIntervalMs = parseNonNegativeIntField(
    options.minIntervalMs ?? MIN_SOCIAL_INTERVAL_MS,
    "minIntervalMs",
    "social store options",
    createSocialError,
  );
  const storeRosterOnlyIds: ReadonlySet<string> = new Set(options.rosterOnlyIds ?? []);
  let writeQueue: Promise<void> = Promise.resolve();

  const enqueueMutation = <T>(task: () => Promise<T>): Promise<T> => {
    const run = writeQueue.then(task);
    writeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const readAll = async (extraRosterOnlyIds?: ReadonlySet<string>): Promise<OrganicSocialState> => {
    const rawState = await readSocialFile(resolvedPath, defaultDailyCap);
    const effectiveRosterOnly = mergeRosterOnlyIds(storeRosterOnlyIds, extraRosterOnlyIds);
    return filterSocialStateForPrivacy(rawState, effectiveRosterOnly);
  };

  const getDailyStatus = async (nowMs: number = Date.now()): Promise<DailyEncounterStatus> => {
    const rawState = await readSocialFile(resolvedPath, defaultDailyCap);
    return getDailyEncounterStatus(rawState, nowMs);
  };

  const setDailyCap = (dailyCap: number): Promise<number> => {
    let validCap: number;
    try {
      validCap = parseDailyCapField(dailyCap, "dailyCap", "social store");
    } catch (error) {
      return Promise.reject(error);
    }

    return enqueueMutation(async () => {
      const current = await readSocialFile(resolvedPath, defaultDailyCap);
      const next: OrganicSocialState = {
        ...current,
        dailyCap: validCap,
      };
      await writeSocialFileAtomic(resolvedPath, next);
      return validCap;
    });
  };

  const recordEncounterWithTrace = (
    input: RecordEncounterWithTraceInput,
    writeOptions?: SocialWriteOptions,
  ): Promise<RecordEncounterWithTraceResult> => {
    let validatedEncounter: SocialEncounter;
    let effectiveNow: number;
    let effectiveRosterOnly: ReadonlySet<string>;
    let validatedTrace: ValidatedTraceMutation | undefined;
    try {
      validatedEncounter = parseEncounter(input.encounter, "encounter");
      effectiveNow =
        writeOptions?.nowMs !== undefined
          ? parseTimestamp(writeOptions.nowMs, "nowMs", "recordEncounterWithTrace")
          : validatedEncounter.timestamp;
      effectiveRosterOnly = mergeRosterOnlyIds(storeRosterOnlyIds, writeOptions?.rosterOnlyIds);
      assertNotRosterOnly(
        [
          ...validatedEncounter.participantIds,
          ...validatedEncounter.lines.map((line) => line.botId),
        ],
        effectiveRosterOnly,
        "social encounter",
      );
      validatedTrace =
        input.trace !== undefined
          ? parseAndGuardTraceMutation(input.trace, effectiveNow, effectiveRosterOnly)
          : undefined;
    } catch (error) {
      return Promise.reject(error);
    }

    return enqueueMutation(async () => {
      const current = await readSocialFile(resolvedPath, defaultDailyCap);

      let stateForEncounter = current;
      let finalEncounter = validatedEncounter;
      let pin: SocialBulletinPin | undefined;
      let relationshipTag: SocialRelationshipTag | undefined;
      let artifact: SocialArtifact | undefined;
      let gathering: SocialGathering | undefined;

      if (validatedTrace !== undefined) {
        const appliedTrace = applyValidatedTraceMutationToState(
          current,
          validatedTrace,
          effectiveNow,
          effectiveRosterOnly,
        );
        const validatedSummary = parseEncounterTrace(appliedTrace.summary, "encounter");
        finalEncounter = {
          ...validatedEncounter,
          trace: validatedSummary,
        };
        stateForEncounter = appliedTrace.nextState;
        pin = appliedTrace.pin;
        relationshipTag = appliedTrace.relationshipTag;
        artifact = appliedTrace.artifact;
        gathering = appliedTrace.gathering;
      }

      const appliedEncounter = applyEncounterToState(
        stateForEncounter,
        finalEncounter,
        effectiveNow,
        minIntervalMs,
      );
      await writeSocialFileAtomic(resolvedPath, appliedEncounter.nextState);

      return {
        encounter: finalEncounter,
        ...(pin !== undefined ? { pin } : {}),
        ...(relationshipTag !== undefined ? { relationshipTag } : {}),
        ...(artifact !== undefined ? { artifact } : {}),
        ...(gathering !== undefined ? { gathering } : {}),
        dailyStatus: appliedEncounter.dailyStatus,
      };
    });
  };

  const recordEncounter = async (
    encounter: SocialEncounter,
    writeOptions?: SocialWriteOptions,
  ): Promise<SocialEncounter> => {
    const result = await recordEncounterWithTrace({ encounter }, writeOptions);
    return result.encounter;
  };

  const addBulletinPin = (
    pin: SocialBulletinPin,
    writeOptions?: Pick<SocialWriteOptions, "rosterOnlyIds">,
  ): Promise<SocialBulletinPin> => {
    let validated: SocialBulletinPin;
    let effectiveRosterOnly: ReadonlySet<string>;
    try {
      validated = parseBulletinPin(pin, "bulletin pin");
      effectiveRosterOnly = mergeRosterOnlyIds(storeRosterOnlyIds, writeOptions?.rosterOnlyIds);
      assertNotRosterOnly([validated.authorBotId], effectiveRosterOnly, "bulletin pin");
    } catch (error) {
      return Promise.reject(error);
    }

    return enqueueMutation(async () => {
      const current = await readSocialFile(resolvedPath, defaultDailyCap);
      const next = applyBulletinPinToState(current, validated, effectiveRosterOnly);
      await writeSocialFileAtomic(resolvedPath, next);
      return validated;
    });
  };

  const removeBulletinPin = (pinId: string): Promise<boolean> => {
    let validId: string;
    try {
      validId = parseSingleLineField(pinId, "pinId", MAX_SOCIAL_ID_LENGTH, "removeBulletinPin");
    } catch (error) {
      return Promise.reject(error);
    }

    return enqueueMutation(async () => {
      const current = await readSocialFile(resolvedPath, defaultDailyCap);
      const remaining = current.bulletinPins.filter((pin) => pin.id !== validId);
      if (remaining.length === current.bulletinPins.length) {
        return false;
      }
      await writeSocialFileAtomic(resolvedPath, {
        ...current,
        bulletinPins: remaining,
      });
      return true;
    });
  };

  const upsertRelationshipTag = (
    input: SocialRelationshipTagInput,
    writeOptions?: Pick<SocialWriteOptions, "rosterOnlyIds">,
  ): Promise<SocialRelationshipTag> => {
    let validated: SocialRelationshipTag;
    let effectiveRosterOnly: ReadonlySet<string>;
    try {
      validated = parseRelationshipTag(input, "relationship tag", false);
      effectiveRosterOnly = mergeRosterOnlyIds(storeRosterOnlyIds, writeOptions?.rosterOnlyIds);
      assertNotRosterOnly(validated.botIds, effectiveRosterOnly, "relationship tag");
    } catch (error) {
      return Promise.reject(error);
    }

    return enqueueMutation(async () => {
      const current = await readSocialFile(resolvedPath, defaultDailyCap);
      const next = applyRelationshipTagToState(current, validated, effectiveRosterOnly);
      await writeSocialFileAtomic(resolvedPath, next);
      return validated;
    });
  };

  const upsertArtifact = (
    artifact: SocialArtifact,
    writeOptions?: Pick<SocialWriteOptions, "rosterOnlyIds">,
  ): Promise<SocialArtifact> => {
    let validated: SocialArtifact;
    let effectiveRosterOnly: ReadonlySet<string>;
    try {
      validated = parseArtifact(artifact, "artifact", false);
      effectiveRosterOnly = mergeRosterOnlyIds(storeRosterOnlyIds, writeOptions?.rosterOnlyIds);
      assertNotRosterOnly(
        [validated.holderBotId, ...validated.history.map((entry) => entry.botId)],
        effectiveRosterOnly,
        "artifact",
      );
    } catch (error) {
      return Promise.reject(error);
    }

    return enqueueMutation(async () => {
      const current = await readSocialFile(resolvedPath, defaultDailyCap);
      const next = applyUpsertArtifactToState(current, validated, effectiveRosterOnly);
      await writeSocialFileAtomic(resolvedPath, next);
      return validated;
    });
  };

  const transferArtifact = (
    input: TransferArtifactInput,
    writeOptions?: Pick<SocialWriteOptions, "rosterOnlyIds">,
  ): Promise<SocialArtifact> => {
    let validatedInput: TransferArtifactInput;
    let effectiveRosterOnly: ReadonlySet<string>;
    try {
      const id = parseSingleLineField(input.id, "id", MAX_SOCIAL_ID_LENGTH, "transferArtifact");
      effectiveRosterOnly = mergeRosterOnlyIds(storeRosterOnlyIds, writeOptions?.rosterOnlyIds);
      const fields = parseArtifactTransferFields(input, "transferArtifact", effectiveRosterOnly);
      validatedInput = { id, ...fields };
    } catch (error) {
      return Promise.reject(error);
    }

    return enqueueMutation(async () => {
      const current = await readSocialFile(resolvedPath, defaultDailyCap);
      const { nextState, artifact } = applyTransferArtifactToState(
        current,
        validatedInput,
        effectiveRosterOnly,
      );
      await writeSocialFileAtomic(resolvedPath, nextState);
      return artifact;
    });
  };

  const upsertGathering = (
    gathering: SocialGathering,
    writeOptions?: SocialWriteOptions,
  ): Promise<SocialGathering> => {
    let validated: SocialGathering;
    let effectiveNow: number;
    let effectiveRosterOnly: ReadonlySet<string>;
    try {
      validated = parseGathering(gathering, "gathering");
      effectiveNow =
        writeOptions?.nowMs !== undefined
          ? parseTimestamp(writeOptions.nowMs, "nowMs", "upsertGathering")
          : validated.createdAt;
      if (validated.expiresAt <= effectiveNow) {
        throw new SocialValidationError(
          `Invalid gathering.expiresAt: gathering is already expired`,
        );
      }
      effectiveRosterOnly = mergeRosterOnlyIds(storeRosterOnlyIds, writeOptions?.rosterOnlyIds);
      assertNotRosterOnly(
        [validated.hostBotId, ...validated.invitedBotIds],
        effectiveRosterOnly,
        "gathering",
      );
    } catch (error) {
      return Promise.reject(error);
    }

    return enqueueMutation(async () => {
      const current = await readSocialFile(resolvedPath, defaultDailyCap);
      const next = applyGatheringToState(current, validated, effectiveNow, effectiveRosterOnly);
      await writeSocialFileAtomic(resolvedPath, next);
      return validated;
    });
  };

  const removeGathering = (gatheringId: string): Promise<boolean> => {
    let validId: string;
    try {
      validId = parseSingleLineField(gatheringId, "gatheringId", MAX_SOCIAL_ID_LENGTH, "removeGathering");
    } catch (error) {
      return Promise.reject(error);
    }

    return enqueueMutation(async () => {
      const current = await readSocialFile(resolvedPath, defaultDailyCap);
      const remaining = current.gatherings.filter((gathering) => gathering.id !== validId);
      if (remaining.length === current.gatherings.length) {
        return false;
      }
      await writeSocialFileAtomic(resolvedPath, {
        ...current,
        gatherings: remaining,
      });
      return true;
    });
  };

  return {
    filePath: resolvedPath,
    readAll,
    getDailyStatus,
    setDailyCap,
    recordEncounter,
    recordEncounterWithTrace,
    addBulletinPin,
    removeBulletinPin,
    upsertRelationshipTag,
    upsertArtifact,
    transferArtifact,
    upsertGathering,
    removeGathering,
  };
}
