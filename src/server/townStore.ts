import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { open, readFile, rm } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import { URL, fileURLToPath } from "node:url";
import { describeNonSensitiveValue, parseJsonObject } from "../feed/parse.ts";
import { isErrnoWithCode } from "../feed/persistence.ts";
import { claimStableHashSlot } from "../shared/hash.ts";
import { isRecord } from "../shared/isRecord.ts";
import {
  reconcileBuildingGroupMembers,
  validateEditedFreeformTownSpec,
  validateEditedTownSpec,
  validateResetTownSpec,
} from "../world/townEdits.ts";
import {
  DEFAULT_FREEFORM_TOWN_SPEC,
  TownSpecValidationError,
  isFreeformTownSpecCandidate,
  migrateTownSpecToFreeform,
  validateFreeformTownSpecWithNotes,
  validateTownSpec,
  type FreeformTownSpec,
  type PlacedHomeRoom,
  type PlacedRoom,
  type TownSpec,
} from "../world/townSpec.ts";
import { writeFileAtomic } from "./atomicWrite.ts";

/** Legacy schema version 1 supported for one-time home-assignment, clock-tower, and schema 4 migrations. */
const LEGACY_V1_TOWN_SCHEMA_VERSION = 1;

/** Legacy schema version 2 supported for one-time outdoor clock-tower and schema 4 migrations. */
const LEGACY_V2_TOWN_SCHEMA_VERSION = 2;

/** Legacy room-based schema version 3 supported for one-time schema 4 migration. */
const LEGACY_V3_TOWN_SCHEMA_VERSION = 3;

/** Freeform schema version 4 persisted for layer-based `FreeformTownSpec` towns. */
const FREEFORM_TOWN_SCHEMA_VERSION = 4;

const MAX_BACKUP_COLLISION_ATTEMPTS = 100;

type LegacyTownSchemaVersion =
  | typeof LEGACY_V1_TOWN_SCHEMA_VERSION
  | typeof LEGACY_V2_TOWN_SCHEMA_VERSION
  | typeof LEGACY_V3_TOWN_SCHEMA_VERSION;

type SupportedTownSchemaVersion = LegacyTownSchemaVersion | typeof FREEFORM_TOWN_SCHEMA_VERSION;

/** Default persistence path (`data/town.json` in the project root, gitignored). */
export const DEFAULT_TOWN_FILE = resolve(
  fileURLToPath(new URL("../../data/town.json", import.meta.url)),
);

/** Default organic-mode persistence path (`data/organic-town.json` in the project root, gitignored). */
export const DEFAULT_ORGANIC_TOWN_FILE = resolve(
  fileURLToPath(new URL("../../data/organic-town.json", import.meta.url)),
);

/** Optional load options (roster bot ids enable one-time v1 home-assignment migration). */
interface TownLoadOptions {
  readonly migrateWithBotIds?: readonly string[];
}

/** Optional store behavior overrides (e.g. blank all-grass default/reset in organic mode). */
interface TownStoreOptions {
  readonly defaultSpec?: () => FreeformTownSpec;
}

/** Result returned by loading the persisted town file (and by `GET /api/town`). */
type TownLoadResult =
  | {
      readonly spec: FreeformTownSpec;
      readonly source: "saved";
      readonly error: null;
    }
  | {
      readonly spec: FreeformTownSpec | null;
      readonly source: "default";
      readonly error: string | null;
    };

interface TownStore {
  readonly filePath: string;
  readonly getRevision: () => number;
  readonly load: (options?: TownLoadOptions) => Promise<TownLoadResult>;
  readonly save: (candidateSpec: unknown) => Promise<FreeformTownSpec>;
  readonly reset: () => Promise<FreeformTownSpec>;
}

interface ClockTowerMigrationInfo {
  readonly count: number;
  readonly detachedGroupCount: number;
}

type FreeformLoadNotes = ReturnType<typeof validateFreeformTownSpecWithNotes>["notes"];

type ParsedTownFile =
  | {
      readonly schemaVersion: LegacyTownSchemaVersion;
      readonly spec: TownSpec;
      readonly clockTowerMigration: ClockTowerMigrationInfo | null;
    }
  | {
      readonly schemaVersion: typeof FREEFORM_TOWN_SCHEMA_VERSION;
      readonly spec: FreeformTownSpec;
      readonly clockTowerMigration: null;
      readonly validationNotes: FreeformLoadNotes;
    };

function formatLoadValidationNotesSummary(notes: FreeformLoadNotes): string {
  const countsByCode = new Map<string, number>();
  for (const note of notes) {
    countsByCode.set(note.code, (countsByCode.get(note.code) ?? 0) + 1);
  }
  const parts = Array.from(countsByCode.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([code, count]) => `${code} (${count})`);
  return `dropped ${notes.length} invalid visual ${notes.length === 1 ? "override" : "overrides"}: ${parts.join(", ")}`;
}

function getErrnoCode(error: unknown): string | null {
  if (isRecord(error) && typeof error.code === "string" && error.code.length > 0) {
    return error.code;
  }
  return null;
}

function formatReadError(error: unknown): string {
  const code = getErrnoCode(error);
  return code !== null ? `Failed to read town file (${code})` : "Failed to read town file";
}

function formatMigrationPersistError(error: unknown): string {
  const code = getErrnoCode(error);
  return code !== null
    ? `Failed to persist migrated town file (${code})`
    : "Failed to persist migrated town file";
}

function isSupportedSchemaVersion(value: unknown): value is SupportedTownSchemaVersion {
  return (
    value === LEGACY_V1_TOWN_SCHEMA_VERSION ||
    value === LEGACY_V2_TOWN_SCHEMA_VERSION ||
    value === LEGACY_V3_TOWN_SCHEMA_VERSION ||
    value === FREEFORM_TOWN_SCHEMA_VERSION
  );
}

function formatBackupTimestamp(now: Date): string {
  const year = String(now.getUTCFullYear()).padStart(4, "0");
  const month = String(now.getUTCMonth() + 1).padStart(2, "0");
  const day = String(now.getUTCDate()).padStart(2, "0");
  const hours = String(now.getUTCHours()).padStart(2, "0");
  const minutes = String(now.getUTCMinutes()).padStart(2, "0");
  const seconds = String(now.getUTCSeconds()).padStart(2, "0");
  const millis = String(now.getUTCMilliseconds()).padStart(3, "0");
  return `${year}${month}${day}T${hours}${minutes}${seconds}${millis}Z`;
}

/**
 * Writes exact pre-overwrite bytes to a timestamped sibling backup file
 * (e.g. `town.backup-v3-20261130T125616123Z.json` for load-time migration or
 * `town.backup-reset-20261130T125616123Z.json` for reset) using exclusive
 * creation (`wx`, mode `0o600`) and fsync before overwriting the town file.
 */
async function writeExclusiveBackup(
  targetFilePath: string,
  tag: string,
  rawBytes: Uint8Array,
): Promise<string> {
  const dir = dirname(targetFilePath);
  const ext = extname(targetFilePath);
  const base = basename(targetFilePath, ext);
  const timestamp = formatBackupTimestamp(new Date());

  for (let attempt = 0; attempt < MAX_BACKUP_COLLISION_ATTEMPTS; attempt += 1) {
    const suffix = attempt === 0 ? "" : `-${attempt}`;
    const candidatePath = join(dir, `${base}.backup-${tag}-${timestamp}${suffix}${ext}`);
    let handle: Awaited<ReturnType<typeof open>> | null = null;
    let created = false;
    try {
      handle = await open(candidatePath, "wx", 0o600);
      created = true;
      await handle.writeFile(rawBytes);
      await handle.sync();
      await handle.close();
      handle = null;
      return candidatePath;
    } catch (error) {
      if (handle !== null) {
        await handle.close().catch(() => undefined);
      }
      if (created) {
        await rm(candidatePath, { force: true }).catch(() => undefined);
      }
      if (!created && isErrnoWithCode(error, "EEXIST") && attempt + 1 < MAX_BACKUP_COLLISION_ATTEMPTS) {
        continue;
      }
      throw error;
    }
  }

  throw new Error("Unable to allocate unique town backup filename");
}

function isNonEmptyStringValue(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function omitBuildingGroupField(rawRoom: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rawRoom)) {
    if (key !== "buildingGroup") {
      copy[key] = value;
    }
  }
  return copy;
}

/**
 * Validates a legacy v1/v2 `spec` while converting any indoor `clock-tower` rooms
 * in place at the same origin and 5x5 footprint and dropping them from indoor
 * `buildingGroup`s (reconciling remaining group members into connected components).
 */
function parseAndMigrateLegacyClockTowers(
  rawSpec: unknown,
): { readonly spec: TownSpec; readonly migration: ClockTowerMigrationInfo | null } {
  if (!isRecord(rawSpec) || !Array.isArray(rawSpec.rooms)) {
    return { spec: validateTownSpec(rawSpec), migration: null };
  }

  let clockTowerCount = 0;
  const detachedGroups = new Set<string>();
  for (const rawRoom of rawSpec.rooms) {
    if (!isRecord(rawRoom) || rawRoom.type !== "clock-tower") {
      continue;
    }
    clockTowerCount += 1;
    if (isNonEmptyStringValue(rawRoom.buildingGroup)) {
      detachedGroups.add(rawRoom.buildingGroup);
    }
  }

  if (clockTowerCount === 0) {
    return { spec: validateTownSpec(rawSpec), migration: null };
  }

  if (detachedGroups.size === 0) {
    return {
      spec: validateTownSpec(rawSpec),
      migration: { count: clockTowerCount, detachedGroupCount: 0 },
    };
  }

  const memberRoomIdsByGroup = new Map<string, Set<string>>();
  for (const groupId of detachedGroups) {
    memberRoomIdsByGroup.set(groupId, new Set());
  }

  const normalizedRooms: unknown[] = rawSpec.rooms.map((rawRoom) => {
    if (!isRecord(rawRoom)) {
      return rawRoom;
    }
    if (rawRoom.type === "clock-tower") {
      return isNonEmptyStringValue(rawRoom.buildingGroup)
        ? omitBuildingGroupField(rawRoom)
        : rawRoom;
    }
    if (isNonEmptyStringValue(rawRoom.buildingGroup) && detachedGroups.has(rawRoom.buildingGroup)) {
      if (isNonEmptyStringValue(rawRoom.id)) {
        memberRoomIdsByGroup.get(rawRoom.buildingGroup)?.add(rawRoom.id);
      }
      return omitBuildingGroupField(rawRoom);
    }
    return rawRoom;
  });

  const validated = validateTownSpec({ ...rawSpec, rooms: normalizedRooms });

  let reconciledRooms: readonly PlacedRoom[] = validated.rooms;
  for (const [groupId, memberIds] of memberRoomIdsByGroup) {
    reconciledRooms = reconcileBuildingGroupMembers(
      reconciledRooms,
      groupId,
      memberIds,
      detachedGroups,
    );
  }

  const finalSpec = validateTownSpec({
    cols: validated.cols,
    rows: validated.rows,
    rooms: reconciledRooms,
    pathTiles: validated.pathTiles,
    outdoorDecor: validated.outdoorDecor,
  });

  return {
    spec: finalSpec,
    migration: { count: clockTowerCount, detachedGroupCount: detachedGroups.size },
  };
}

function parseTownFileText(rawText: string): ParsedTownFile {
  const parsed = parseJsonObject(rawText, "town file");
  for (const key of Object.keys(parsed)) {
    if (key !== "schemaVersion" && key !== "spec") {
      throw new TownSpecValidationError(`Invalid town file: unknown key "${key}"`);
    }
  }
  if (!Object.hasOwn(parsed, "schemaVersion")) {
    throw new TownSpecValidationError("Invalid town file: missing schemaVersion");
  }
  if (!isSupportedSchemaVersion(parsed.schemaVersion)) {
    throw new TownSpecValidationError(
      `Unsupported town file schemaVersion: expected ${LEGACY_V1_TOWN_SCHEMA_VERSION}, ${LEGACY_V2_TOWN_SCHEMA_VERSION}, ${LEGACY_V3_TOWN_SCHEMA_VERSION}, or ${FREEFORM_TOWN_SCHEMA_VERSION}, got ${describeNonSensitiveValue(parsed.schemaVersion)}`,
    );
  }
  if (!Object.hasOwn(parsed, "spec")) {
    throw new TownSpecValidationError("Invalid town file: missing spec");
  }
  if (parsed.schemaVersion === FREEFORM_TOWN_SCHEMA_VERSION) {
    const validated = validateFreeformTownSpecWithNotes(parsed.spec);
    return {
      schemaVersion: FREEFORM_TOWN_SCHEMA_VERSION,
      spec: validated.spec,
      clockTowerMigration: null,
      validationNotes: validated.notes,
    };
  }
  if (parsed.schemaVersion < LEGACY_V3_TOWN_SCHEMA_VERSION) {
    const migrated = parseAndMigrateLegacyClockTowers(parsed.spec);
    return {
      schemaVersion: parsed.schemaVersion,
      spec: migrated.spec,
      clockTowerMigration: migrated.migration,
    };
  }
  return {
    schemaVersion: parsed.schemaVersion,
    spec: validateTownSpec(parsed.spec),
    clockTowerMigration: null,
  };
}

function hasUnmigratedV1Homes(parsed: ParsedTownFile): boolean {
  if (parsed.schemaVersion !== LEGACY_V1_TOWN_SCHEMA_VERSION) {
    return false;
  }
  const homes = parsed.spec.rooms.filter(
    (room): room is PlacedHomeRoom => room.type === "home",
  );
  return homes.length > 0 && homes.every((home) => home.assignedBotId === undefined);
}

interface LoadMigrationPlan {
  readonly migrateHomes: boolean;
  readonly clockTower: ClockTowerMigrationInfo | null;
  readonly shouldPersist: boolean;
}

function resolveLoadMigrationPlan(
  parsed: ParsedTownFile,
  migrateWithBotIds: readonly string[] | undefined,
): LoadMigrationPlan {
  if (parsed.schemaVersion === FREEFORM_TOWN_SCHEMA_VERSION) {
    return {
      migrateHomes: false,
      clockTower: null,
      shouldPersist: false,
    };
  }
  const hasRosterIds = migrateWithBotIds !== undefined && migrateWithBotIds.length > 0;
  const needsV1Homes = hasUnmigratedV1Homes(parsed);
  const migrateHomes = needsV1Homes && hasRosterIds;
  const deferForV1Homes = needsV1Homes && !hasRosterIds;
  return {
    migrateHomes,
    clockTower: parsed.clockTowerMigration,
    shouldPersist: !deferForV1Homes,
  };
}

/**
 * Snapshots sticky-hash home assignments (id-order FNV-1a linear probe)
 * onto unassigned homes in a legacy v1 town spec.
 */
function snapshotStickyHomeAssignments(spec: TownSpec, botIds: readonly string[]): TownSpec {
  const homeRooms = spec.rooms.filter(
    (room): room is PlacedHomeRoom => room.type === "home",
  );
  if (homeRooms.length === 0) {
    return spec;
  }

  const sortedUniqueBotIds = Array.from(
    new Set(botIds.filter((id) => id.trim().length > 0)),
  ).sort((a, b) => a.localeCompare(b));
  if (sortedUniqueBotIds.length === 0) {
    return spec;
  }

  const occupiedHomeIds = new Set<string>();
  const botIdByHomeId = new Map<string, string>();
  for (const botId of sortedUniqueBotIds) {
    const assignedHome = claimStableHashSlot(
      botId,
      homeRooms,
      occupiedHomeIds,
      (home) => home.id,
    );
    if (assignedHome === null) {
      break;
    }
    botIdByHomeId.set(assignedHome.id, botId);
  }

  const migratedRooms: PlacedRoom[] = spec.rooms.map((room) => {
    if (room.type !== "home") {
      return room;
    }
    const assignedBotId = botIdByHomeId.get(room.id);
    return assignedBotId !== undefined ? { ...room, assignedBotId } : room;
  });

  return validateTownSpec({
    cols: spec.cols,
    rows: spec.rows,
    rooms: migratedRooms,
    pathTiles: spec.pathTiles,
    outdoorDecor: spec.outdoorDecor,
  });
}

function fingerprintTownBytes(rawBytes: Uint8Array): string {
  return `saved:${createHash("sha256").update(rawBytes).digest("hex")}`;
}

async function writeTownFileAtomic(filePath: string, spec: FreeformTownSpec): Promise<string> {
  const payload = `${JSON.stringify({ schemaVersion: FREEFORM_TOWN_SCHEMA_VERSION, spec }, null, 2)}\n`;
  await writeFileAtomic(filePath, payload);
  return fingerprintTownBytes(Buffer.from(payload, "utf8"));
}

function expandParsedTownInMemory(parsed: ParsedTownFile): FreeformTownSpec {
  if (parsed.schemaVersion === FREEFORM_TOWN_SCHEMA_VERSION) {
    return parsed.spec;
  }
  return migrateTownSpecToFreeform(parsed.spec);
}

/**
 * Creates a file-backed town layout store persisted as
 * `{ "schemaVersion": 4, "spec": FreeformTownSpec }`, written atomically via
 * temp file + rename in the same directory.
 *
 * Valid legacy schema 1–3 files are expanded to schema 4 on load (running v1
 * sticky-hash home assignment snapshotting when roster bot ids are supplied and
 * v1/v2 indoor clock-tower conversion first, then copying each home's
 * `assignedBotId` onto that home's `bed`). Any automatic on-disk rewrite on
 * load first writes an exclusive timestamped backup of the exact original bytes
 * next to the town file (e.g. `town.backup-v3-<timestamp>.json`), then
 * atomically writes the schema 4 file. Explicit `reset` calls also write an
 * exclusive timestamped backup of the existing file bytes (e.g.
 * `town.backup-reset-<timestamp>.json`) before overwriting when a file exists
 * (and write no backup when no file exists). Ordinary `save` calls write schema
 * 4 directly without a backup. A missing file quietly falls back to default; an
 * unreadable, malformed, or invalid file logs one loud stderr line, leaves the
 * file untouched without writing a backup, and falls back safely with an
 * `error` message.
 */
export function createTownStore(
  filePath: string = DEFAULT_TOWN_FILE,
  options?: TownStoreOptions,
): TownStore {
  const resolvedPath = resolve(filePath);
  const customDefaultSpec = options?.defaultSpec;
  let writeQueue: Promise<void> = Promise.resolve();
  let revision = 0;
  let lastKnownFingerprint: string | null = null;
  let lastLoggedError: string | null = null;
  let lastLoggedLoadWarning: string | null = null;
  let lastLoggedMigrationWarning: string | null = null;
  let loggedClockTowerMigration = false;

  const fallbackLoadResult = (error: string | null): TownLoadResult => ({
    spec: customDefaultSpec !== undefined ? customDefaultSpec() : null,
    source: "default",
    error,
  });

  const observeDiskFingerprint = (fingerprint: string): void => {
    if (lastKnownFingerprint === null) {
      lastKnownFingerprint = fingerprint;
      return;
    }
    if (lastKnownFingerprint !== fingerprint) {
      lastKnownFingerprint = fingerprint;
      revision += 1;
    }
  };

  const commitWrittenFingerprint = (fingerprint: string): void => {
    lastKnownFingerprint = fingerprint;
    revision += 1;
  };

  const logFallbackOnce = (reason: string): void => {
    if (lastLoggedError === reason) {
      return;
    }
    lastLoggedError = reason;
    const singleLine = reason.replace(/[\r\n]+/g, " ").trim();
    process.stderr.write(
      `Bot World town file error (${resolvedPath}): ${singleLine}; falling back to default town\n`,
    );
  };

  const logLoadWarningOnce = (reason: string): void => {
    if (lastLoggedLoadWarning === reason) {
      return;
    }
    lastLoggedLoadWarning = reason;
    const singleLine = reason.replace(/[\r\n]+/g, " ").trim();
    process.stderr.write(`Bot World town load warning (${resolvedPath}): ${singleLine}\n`);
  };

  const logMigrationWarningOnce = (reason: string): void => {
    if (lastLoggedMigrationWarning === reason) {
      return;
    }
    lastLoggedMigrationWarning = reason;
    const singleLine = reason.replace(/[\r\n]+/g, " ").trim();
    process.stderr.write(`Bot World town migration warning (${resolvedPath}): ${singleLine}\n`);
  };

  const logClockTowerMigrationOnce = (
    fromVersion: LegacyTownSchemaVersion,
    info: ClockTowerMigrationInfo,
  ): void => {
    if (loggedClockTowerMigration) {
      return;
    }
    loggedClockTowerMigration = true;
    const groupDetail =
      info.detachedGroupCount > 0
        ? ` (dropped from ${info.detachedGroupCount} indoor building ${info.detachedGroupCount === 1 ? "group" : "groups"})`
        : "";
    process.stderr.write(
      `Bot World town migration (${resolvedPath}): converted ${info.count} clock-tower ${info.count === 1 ? "room" : "rooms"} to outdoor plaza${groupDetail}, schemaVersion ${fromVersion} -> ${FREEFORM_TOWN_SCHEMA_VERSION}\n`,
    );
  };

  const enqueueWrite = <T>(task: () => Promise<T>): Promise<T> => {
    const run = writeQueue.then(task);
    writeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const readParsedFromDisk = async (): Promise<
    | { readonly kind: "ok"; readonly parsed: ParsedTownFile; readonly rawBytes: Uint8Array }
    | { readonly kind: "missing" }
    | { readonly kind: "error"; readonly reason: string }
  > => {
    let rawBytes: Uint8Array;
    let rawText: string;
    try {
      const buffer = await readFile(resolvedPath);
      rawBytes = buffer;
      rawText = buffer.toString("utf8");
    } catch (error) {
      if (isErrnoWithCode(error, "ENOENT")) {
        lastLoggedError = null;
        lastLoggedLoadWarning = null;
        return { kind: "missing" };
      }
      const reason = formatReadError(error);
      lastLoggedLoadWarning = null;
      logFallbackOnce(reason);
      return { kind: "error", reason };
    }

    try {
      const parsed = parseTownFileText(rawText);
      lastLoggedError = null;
      return { kind: "ok", parsed, rawBytes };
    } catch (error) {
      const reason =
        error instanceof Error && error.message.length > 0
          ? error.message
          : "Invalid town file";
      lastLoggedLoadWarning = null;
      logFallbackOnce(reason);
      return { kind: "error", reason };
    }
  };

  const load = async (options?: TownLoadOptions): Promise<TownLoadResult> => {
    const readResult = await readParsedFromDisk();
    if (readResult.kind === "missing") {
      observeDiskFingerprint("missing");
      return fallbackLoadResult(null);
    }
    if (readResult.kind === "error") {
      observeDiskFingerprint("error");
      return fallbackLoadResult(readResult.reason);
    }

    const migrateWithBotIds = options?.migrateWithBotIds;
    const plan = resolveLoadMigrationPlan(readResult.parsed, migrateWithBotIds);

    if (plan.shouldPersist) {
      return await enqueueWrite(async () => {
        const freshRead = await readParsedFromDisk();
        if (freshRead.kind === "missing") {
          observeDiskFingerprint("missing");
          return fallbackLoadResult(null);
        }
        if (freshRead.kind === "error") {
          observeDiskFingerprint("error");
          return fallbackLoadResult(freshRead.reason);
        }
        const freshPlan = resolveLoadMigrationPlan(freshRead.parsed, migrateWithBotIds);
        if (
          !freshPlan.shouldPersist ||
          freshRead.parsed.schemaVersion === FREEFORM_TOWN_SCHEMA_VERSION
        ) {
          observeDiskFingerprint(fingerprintTownBytes(freshRead.rawBytes));
          return {
            spec: expandParsedTownInMemory(freshRead.parsed),
            source: "saved",
            error: null,
          };
        }
        const roomSpec =
          freshPlan.migrateHomes && migrateWithBotIds !== undefined
            ? snapshotStickyHomeAssignments(freshRead.parsed.spec, migrateWithBotIds)
            : freshRead.parsed.spec;
        const migrated = migrateTownSpecToFreeform(roomSpec);
        try {
          await writeExclusiveBackup(
            resolvedPath,
            `v${freshRead.parsed.schemaVersion}`,
            freshRead.rawBytes,
          );
          const writtenFingerprint = await writeTownFileAtomic(resolvedPath, migrated);
          if (lastKnownFingerprint === null) {
            lastKnownFingerprint = writtenFingerprint;
          } else {
            commitWrittenFingerprint(writtenFingerprint);
          }
          lastLoggedMigrationWarning = null;
          if (freshPlan.clockTower !== null) {
            logClockTowerMigrationOnce(freshRead.parsed.schemaVersion, freshPlan.clockTower);
          }
        } catch (error) {
          observeDiskFingerprint(fingerprintTownBytes(freshRead.rawBytes));
          logMigrationWarningOnce(formatMigrationPersistError(error));
        }
        return { spec: migrated, source: "saved", error: null };
      });
    }

    observeDiskFingerprint(fingerprintTownBytes(readResult.rawBytes));

    if (readResult.parsed.schemaVersion === FREEFORM_TOWN_SCHEMA_VERSION) {
      if (readResult.parsed.validationNotes.length > 0) {
        logLoadWarningOnce(formatLoadValidationNotesSummary(readResult.parsed.validationNotes));
      } else {
        lastLoggedLoadWarning = null;
      }
    }

    return {
      spec: expandParsedTownInMemory(readResult.parsed),
      source: "saved",
      error: null,
    };
  };

  const save = (candidateSpec: unknown): Promise<FreeformTownSpec> => {
    return enqueueWrite(async () => {
      const current = await readParsedFromDisk();
      if (isFreeformTownSpecCandidate(candidateSpec)) {
        const validated = validateEditedFreeformTownSpec(
          candidateSpec,
          current.kind === "ok" ? { previous: current.parsed.spec } : undefined,
        );
        const writtenFingerprint = await writeTownFileAtomic(resolvedPath, validated);
        commitWrittenFingerprint(writtenFingerprint);
        lastLoggedError = null;
        lastLoggedLoadWarning = null;
        return validated;
      }
      const previous =
        current.kind === "ok"
          ? current.parsed.spec
          : customDefaultSpec !== undefined
            ? customDefaultSpec()
            : DEFAULT_FREEFORM_TOWN_SPEC();
      const validated = validateEditedTownSpec(candidateSpec, { previous });
      const migrated = migrateTownSpecToFreeform(validated);
      const writtenFingerprint = await writeTownFileAtomic(resolvedPath, migrated);
      commitWrittenFingerprint(writtenFingerprint);
      lastLoggedError = null;
      lastLoggedLoadWarning = null;
      return migrated;
    });
  };

  const reset = (): Promise<FreeformTownSpec> => {
    return enqueueWrite(async () => {
      const validated =
        customDefaultSpec !== undefined
          ? validateEditedFreeformTownSpec(customDefaultSpec())
          : validateResetTownSpec();
      let existingBytes: Uint8Array | null = null;
      try {
        existingBytes = await readFile(resolvedPath);
      } catch (error) {
        if (!isErrnoWithCode(error, "ENOENT")) {
          throw error;
        }
      }
      if (existingBytes !== null) {
        await writeExclusiveBackup(resolvedPath, "reset", existingBytes);
      }
      const writtenFingerprint = await writeTownFileAtomic(resolvedPath, validated);
      commitWrittenFingerprint(writtenFingerprint);
      lastLoggedError = null;
      lastLoggedLoadWarning = null;
      return validated;
    });
  };

  return {
    filePath: resolvedPath,
    getRevision: () => revision,
    load,
    save,
    reset,
  };
}
