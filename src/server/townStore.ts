import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { URL, fileURLToPath } from "node:url";
import { describeNonSensitiveValue, parseJsonObject } from "../feed/parse.ts";
import { isErrnoWithCode } from "../feed/persistence.ts";
import { claimStableHashSlot } from "../shared/hash.ts";
import { isRecord } from "../shared/isRecord.ts";
import {
  reconcileBuildingGroupMembers,
  validateEditedTownSpec,
  validateResetTownSpec,
} from "../world/townEdits.ts";
import {
  DEFAULT_TOWN_SPEC,
  TownSpecValidationError,
  validateTownSpec,
  type PlacedHomeRoom,
  type PlacedRoom,
  type TownSpec,
} from "../world/townSpec.ts";
import { writeFileAtomic } from "./atomicWrite.ts";

/** Legacy schema version 1 supported for one-time home-assignment and clock-tower migrations. */
const LEGACY_V1_TOWN_SCHEMA_VERSION = 1;

/** Legacy schema version 2 supported for one-time outdoor clock-tower migration. */
const LEGACY_V2_TOWN_SCHEMA_VERSION = 2;

/** Current schema version persisted in `data/town.json`. */
const TOWN_SCHEMA_VERSION = 3;

type SupportedTownSchemaVersion =
  | typeof LEGACY_V1_TOWN_SCHEMA_VERSION
  | typeof LEGACY_V2_TOWN_SCHEMA_VERSION
  | typeof TOWN_SCHEMA_VERSION;

/** Default persistence path (`data/town.json` in the project root, gitignored). */
export const DEFAULT_TOWN_FILE = resolve(
  fileURLToPath(new URL("../../data/town.json", import.meta.url)),
);

/** Optional load options (roster bot ids enable one-time v1 home-assignment migration). */
interface TownLoadOptions {
  readonly migrateWithBotIds?: readonly string[];
}

/** Result returned by loading the persisted town file (and by `GET /api/town`). */
type TownLoadResult =
  | {
      readonly spec: TownSpec;
      readonly source: "saved";
      readonly error: null;
    }
  | {
      readonly spec: null;
      readonly source: "default";
      readonly error: string | null;
    };

interface TownStore {
  readonly filePath: string;
  readonly load: (options?: TownLoadOptions) => Promise<TownLoadResult>;
  readonly save: (candidateSpec: unknown) => Promise<TownSpec>;
  readonly reset: () => Promise<TownSpec>;
}

interface ClockTowerMigrationInfo {
  readonly count: number;
  readonly detachedGroupCount: number;
}

interface ParsedTownFile {
  readonly schemaVersion: SupportedTownSchemaVersion;
  readonly spec: TownSpec;
  readonly clockTowerMigration: ClockTowerMigrationInfo | null;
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
    value === TOWN_SCHEMA_VERSION
  );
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
      `Unsupported town file schemaVersion: expected ${LEGACY_V1_TOWN_SCHEMA_VERSION}, ${LEGACY_V2_TOWN_SCHEMA_VERSION}, or ${TOWN_SCHEMA_VERSION}, got ${describeNonSensitiveValue(parsed.schemaVersion)}`,
    );
  }
  if (!Object.hasOwn(parsed, "spec")) {
    throw new TownSpecValidationError("Invalid town file: missing spec");
  }
  if (parsed.schemaVersion < TOWN_SCHEMA_VERSION) {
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
  const hasRosterIds = migrateWithBotIds !== undefined && migrateWithBotIds.length > 0;
  const needsV1Homes = hasUnmigratedV1Homes(parsed);
  const migrateHomes = needsV1Homes && hasRosterIds;
  const deferForV1Homes = needsV1Homes && !hasRosterIds;
  const clockTower = parsed.clockTowerMigration;
  return {
    migrateHomes,
    clockTower,
    shouldPersist: migrateHomes || (clockTower !== null && !deferForV1Homes),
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

async function writeTownFileAtomic(filePath: string, spec: TownSpec): Promise<void> {
  const payload = `${JSON.stringify({ schemaVersion: TOWN_SCHEMA_VERSION, spec }, null, 2)}\n`;
  await writeFileAtomic(filePath, payload);
}

/**
 * Creates a file-backed town layout store persisted as
 * `{ "schemaVersion": 3, "spec": TownSpec }`, written atomically via
 * temp file + rename in the same directory.
 *
 * Legacy v1 files with homes and no `assignedBotId` fields are migrated once on
 * load when roster bot ids are supplied by snapshotting sticky-hash assignments.
 * Legacy v1/v2 files containing indoor `clock-tower` rooms are migrated once on
 * load into outdoor 5x5 plazas (dropped from indoor building groups), persisted
 * at schemaVersion 3, and logged once to stderr.
 * A missing file quietly falls back to default; an unreadable, malformed, or
 * invalid file logs one loud stderr line, leaves the file untouched, and falls
 * back safely with an `error` message.
 */
export function createTownStore(filePath: string = DEFAULT_TOWN_FILE): TownStore {
  const resolvedPath = resolve(filePath);
  let writeQueue: Promise<void> = Promise.resolve();
  let lastLoggedError: string | null = null;
  let lastLoggedMigrationWarning: string | null = null;
  let loggedClockTowerMigration = false;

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

  const logMigrationWarningOnce = (reason: string): void => {
    if (lastLoggedMigrationWarning === reason) {
      return;
    }
    lastLoggedMigrationWarning = reason;
    const singleLine = reason.replace(/[\r\n]+/g, " ").trim();
    process.stderr.write(`Bot World town migration warning (${resolvedPath}): ${singleLine}\n`);
  };

  const logClockTowerMigrationOnce = (
    fromVersion: SupportedTownSchemaVersion,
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
      `Bot World town migration (${resolvedPath}): converted ${info.count} clock-tower ${info.count === 1 ? "room" : "rooms"} to outdoor plaza${groupDetail}, schemaVersion ${fromVersion} -> ${TOWN_SCHEMA_VERSION}\n`,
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
    | { readonly kind: "ok"; readonly parsed: ParsedTownFile }
    | { readonly kind: "missing" }
    | { readonly kind: "error"; readonly reason: string }
  > => {
    let rawText: string;
    try {
      rawText = await readFile(resolvedPath, "utf8");
    } catch (error) {
      if (isErrnoWithCode(error, "ENOENT")) {
        lastLoggedError = null;
        return { kind: "missing" };
      }
      const reason = formatReadError(error);
      logFallbackOnce(reason);
      return { kind: "error", reason };
    }

    try {
      const parsed = parseTownFileText(rawText);
      lastLoggedError = null;
      return { kind: "ok", parsed };
    } catch (error) {
      const reason =
        error instanceof Error && error.message.length > 0
          ? error.message
          : "Invalid town file";
      logFallbackOnce(reason);
      return { kind: "error", reason };
    }
  };

  const load = async (options?: TownLoadOptions): Promise<TownLoadResult> => {
    const readResult = await readParsedFromDisk();
    if (readResult.kind === "missing") {
      return { spec: null, source: "default", error: null };
    }
    if (readResult.kind === "error") {
      return { spec: null, source: "default", error: readResult.reason };
    }

    const migrateWithBotIds = options?.migrateWithBotIds;
    const plan = resolveLoadMigrationPlan(readResult.parsed, migrateWithBotIds);

    if (plan.shouldPersist) {
      return await enqueueWrite(async () => {
        const freshRead = await readParsedFromDisk();
        if (freshRead.kind === "missing") {
          return { spec: null, source: "default", error: null };
        }
        if (freshRead.kind === "error") {
          return { spec: null, source: "default", error: freshRead.reason };
        }
        const freshPlan = resolveLoadMigrationPlan(freshRead.parsed, migrateWithBotIds);
        if (!freshPlan.shouldPersist) {
          return { spec: freshRead.parsed.spec, source: "saved", error: null };
        }
        const migrated =
          freshPlan.migrateHomes && migrateWithBotIds !== undefined
            ? snapshotStickyHomeAssignments(freshRead.parsed.spec, migrateWithBotIds)
            : freshRead.parsed.spec;
        try {
          await writeTownFileAtomic(resolvedPath, migrated);
          lastLoggedMigrationWarning = null;
          if (freshPlan.clockTower !== null) {
            logClockTowerMigrationOnce(freshRead.parsed.schemaVersion, freshPlan.clockTower);
          }
        } catch (error) {
          logMigrationWarningOnce(formatMigrationPersistError(error));
        }
        return { spec: migrated, source: "saved", error: null };
      });
    }

    return { spec: readResult.parsed.spec, source: "saved", error: null };
  };

  const save = (candidateSpec: unknown): Promise<TownSpec> => {
    return enqueueWrite(async () => {
      const current = await load();
      const previous = current.spec !== null ? current.spec : DEFAULT_TOWN_SPEC();
      const validated = validateEditedTownSpec(candidateSpec, { previous });
      await writeTownFileAtomic(resolvedPath, validated);
      lastLoggedError = null;
      return validated;
    });
  };

  const reset = (): Promise<TownSpec> => {
    return enqueueWrite(async () => {
      const validated = validateResetTownSpec();
      await writeTownFileAtomic(resolvedPath, validated);
      lastLoggedError = null;
      return validated;
    });
  };

  return {
    filePath: resolvedPath,
    load,
    save,
    reset,
  };
}
