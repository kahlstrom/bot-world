import { randomUUID } from "node:crypto";
import { isRecord } from "../shared/isRecord.ts";
import { createWorldLayoutFromTownMap, placeBots, type PlaceableBot } from "../world/placement.ts";
import { ITEM_CATALOG, type CompiledRegionDef } from "../world/rooms.ts";
import { townMapRegions } from "../world/townMap.ts";
import {
  compileFreeformTownSpec,
  furnitureFootprintTiles,
  isTileInRect,
  type FreeformTownSpec,
} from "../world/townSpec.ts";
import { MAX_BOT_ID_LENGTH } from "./config.ts";
import { OrganicBotAccessError } from "./organicActions.ts";
import type { OrganicOwnershipState } from "./organicOwnershipStore.ts";
import type { BotPersona } from "./personaStore.ts";
import {
  MAX_ARTIFACT_NAME_LENGTH,
  MAX_ARTIFACT_NOTE_LENGTH,
  MAX_BULLETIN_PIN_LENGTH,
  MAX_ENCOUNTER_LINES,
  MAX_ENCOUNTER_LINE_LENGTH,
  MAX_GATHERING_INVITEES,
  MAX_GATHERING_TITLE_LENGTH,
  MAX_RELATIONSHIP_TAG_LENGTH,
  MAX_SOCIAL_ID_LENGTH,
  MAX_SOCIAL_REGION_LABEL_LENGTH,
  MIN_SOCIAL_INTERVAL_MS,
  createSocialStore,
  filterActiveGatherings,
  filterSocialStateForPrivacy,
  formatRelationshipPairKey,
  getDailyEncounterStatus,
  getLastEncounterAt,
  type OrganicSocialState,
  type SocialArtifact,
  type SocialBulletinPin,
  type SocialEncounter,
  type SocialEncounterTraceMutation,
  type SocialGathering,
} from "./socialStore.ts";
import { parseNonNegativeIntField, parseRequiredTextField } from "./storeValidation.ts";

/** Default number of recent encounters included in `GET /api/organic/social`. */
export const DEFAULT_SOCIAL_ENCOUNTERS_LIMIT = 20;

/** Default per-bot cooldown between social encounters (4 hours). */
const DEFAULT_SOCIAL_COOLDOWN_MS = 4 * 60 * 60 * 1000;

const MIN_ENCOUNTER_PARTICIPANTS = 2;
const MAX_ENCOUNTER_PARTICIPANTS = 3;
const MAX_CANDIDATE_RECENT_PINS = 5;
const MAX_CANDIDATE_SHARED_TAGS = 5;
const DEFAULT_GATHERING_DURATION_MS = 2 * 60 * 60 * 1000;
const MAX_GATHERING_DURATION_MS = 7 * 24 * 60 * 60 * 1000;
const FALLBACK_PUBLIC_REGION_LABEL = "Town Square";

const ALLOWED_RECORD_REQUEST_KEYS: ReadonlySet<string> = new Set([
  "id",
  "regionLabel",
  "participantIds",
  "lines",
  "trace",
]);
const ALLOWED_LINE_KEYS: ReadonlySet<string> = new Set(["botId", "text"]);
const ALLOWED_PIN_TRACE_KEYS: ReadonlySet<string> = new Set([
  "type",
  "id",
  "authorBotId",
  "regionLabel",
  "text",
]);
const ALLOWED_RELATIONSHIP_TAG_TRACE_KEYS: ReadonlySet<string> = new Set([
  "type",
  "id",
  "botIds",
  "tag",
]);
const ALLOWED_PASS_ARTIFACT_TRACE_KEYS: ReadonlySet<string> = new Set([
  "type",
  "id",
  "name",
  "toBotId",
  "note",
]);
const ALLOWED_GATHERING_TRACE_KEYS: ReadonlySet<string> = new Set([
  "type",
  "id",
  "hostBotId",
  "regionLabel",
  "title",
  "invitedBotIds",
  "expiresAt",
  "durationMs",
]);

type SocialStore = ReturnType<typeof createSocialStore>;
type SocialRelationshipTag = OrganicSocialState["relationshipTags"][number];
type SocialEncounterLine = SocialEncounter["lines"][number];

/** Minimal roster bot shape needed by social candidate selection and encounter validation. */
interface SocialRosterBot extends PlaceableBot {
  readonly name: string;
  readonly rosterOnly: boolean;
}

/** Daily social encounter budget exposed by social HTTP endpoints. */
interface SocialDailyBudget {
  readonly dateKey: string;
  readonly dailyCap: number;
  readonly usedToday: number;
  readonly remainingToday: number;
  readonly lastEncounterAt: number | null;
  readonly capReached: boolean;
}

/** Participant entry returned in a social candidate context packet. */
interface SocialCandidateParticipant {
  readonly id: string;
  readonly name: string;
  readonly persona: BotPersona | null;
}

/** Payload returned by `GET /api/organic/social`. */
export interface OrganicSocialOverview {
  readonly mode: "organic";
  readonly generatedAt: number;
  readonly dailyBudget: SocialDailyBudget;
  readonly bulletinPins: readonly SocialBulletinPin[];
  readonly encounters: readonly SocialEncounter[];
  readonly artifacts: readonly SocialArtifact[];
  readonly gatherings: readonly SocialGathering[];
  readonly relationshipTags: readonly SocialRelationshipTag[];
}

/** Payload returned by `GET /api/organic/social/candidates`. */
interface SocialCandidatesResponse {
  readonly eligible: boolean;
  readonly reason?: string;
  readonly regionLabel: string | null;
  readonly participants: readonly SocialCandidateParticipant[];
  readonly recentPins: readonly SocialBulletinPin[];
  readonly sharedTags: readonly SocialRelationshipTag[];
  readonly heldArtifacts: readonly SocialArtifact[];
  readonly remainingToday: number;
}

type SocialTraceInput =
  | {
      readonly type: "pin";
      readonly id?: string;
      readonly authorBotId?: string;
      readonly regionLabel?: string;
      readonly text: string;
    }
  | {
      readonly type: "relationshipTag";
      readonly id?: string;
      readonly botIds?: readonly [string, string];
      readonly tag: string;
    }
  | {
      readonly type: "passArtifact";
      readonly id?: string;
      readonly name?: string;
      readonly toBotId: string;
      readonly note: string;
    }
  | {
      readonly type: "gathering";
      readonly id?: string;
      readonly hostBotId?: string;
      readonly regionLabel?: string;
      readonly title: string;
      readonly invitedBotIds?: readonly string[];
      readonly expiresAt?: number;
      readonly durationMs?: number;
    };

/** Parsed and validated `POST /api/organic/social/encounters` request body. */
interface RecordSocialEncounterRequest {
  readonly id?: string;
  readonly regionLabel?: string;
  readonly participantIds: readonly string[];
  readonly lines: readonly SocialEncounterLine[];
  readonly trace?: SocialTraceInput;
}

/** Payload returned by `POST /api/organic/social/encounters`. */
interface RecordSocialEncounterResult {
  readonly ok: true;
  readonly encounter: SocialEncounter;
  readonly pin?: SocialBulletinPin;
  readonly relationshipTag?: SocialRelationshipTag;
  readonly artifact?: SocialArtifact;
  readonly gathering?: SocialGathering;
  readonly dailyBudget: SocialDailyBudget;
}

/** Error thrown when an organic social HTTP request body fails validation (HTTP 400). */
export class OrganicSocialRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OrganicSocialRequestError";
  }
}

const createRequestError = (message: string): Error => new OrganicSocialRequestError(message);

function toDailyBudget(status: ReturnType<typeof getDailyEncounterStatus>): SocialDailyBudget {
  return {
    dateKey: status.dateKey,
    dailyCap: status.dailyCap,
    usedToday: status.count,
    remainingToday: status.remaining,
    lastEncounterAt: status.lastEncounterAt,
    capReached: status.capReached,
  };
}

function mergeRosterOnlySet(
  rosterOnlyIds: ReadonlySet<string>,
  bots: readonly Pick<SocialRosterBot, "id" | "rosterOnly">[],
): ReadonlySet<string> {
  const merged = new Set<string>(rosterOnlyIds);
  for (const bot of bots) {
    if (bot.rosterOnly) {
      merged.add(bot.id);
    }
  }
  return merged;
}

function assertAllowedKeys(
  raw: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  context: string,
): void {
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) {
      throw new OrganicSocialRequestError(`Invalid ${context}: unknown key "${key}"`);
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
    createError: createRequestError,
  });
}

function parseOptionalSingleLineField(
  raw: Record<string, unknown>,
  fieldName: string,
  maxLength: number,
  context: string,
): string | undefined {
  if (!Object.hasOwn(raw, fieldName) || raw[fieldName] === undefined) {
    return undefined;
  }
  return parseSingleLineField(raw[fieldName], fieldName, maxLength, context);
}

function parseUniqueBotIds(
  raw: unknown,
  fieldName: string,
  minLength: number,
  maxLength: number,
  context: string,
): string[] {
  if (!Array.isArray(raw)) {
    throw new OrganicSocialRequestError(`Invalid ${context}.${fieldName}: expected array`);
  }
  if (raw.length < minLength || raw.length > maxLength) {
    throw new OrganicSocialRequestError(
      `Invalid ${context}.${fieldName}: expected between ${minLength} and ${maxLength} bot ids`,
    );
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const botId = parseSingleLineField(raw[i], `${fieldName}[${i}]`, MAX_BOT_ID_LENGTH, context);
    if (seen.has(botId)) {
      throw new OrganicSocialRequestError(
        `Invalid ${context}.${fieldName}: duplicate bot id "${botId}"`,
      );
    }
    seen.add(botId);
    result.push(botId);
  }
  return result;
}

function parseTraceInput(raw: unknown): SocialTraceInput {
  if (!isRecord(raw)) {
    throw new OrganicSocialRequestError("Invalid trace: expected JSON object");
  }
  if (typeof raw.type !== "string") {
    throw new OrganicSocialRequestError(
      'Invalid trace.type: expected "pin", "relationshipTag", "passArtifact", or "gathering"',
    );
  }

  switch (raw.type) {
    case "pin": {
      assertAllowedKeys(raw, ALLOWED_PIN_TRACE_KEYS, "trace");
      const id = parseOptionalSingleLineField(raw, "id", MAX_SOCIAL_ID_LENGTH, "trace");
      const authorBotId = parseOptionalSingleLineField(
        raw,
        "authorBotId",
        MAX_BOT_ID_LENGTH,
        "trace",
      );
      const regionLabel = parseOptionalSingleLineField(
        raw,
        "regionLabel",
        MAX_SOCIAL_REGION_LABEL_LENGTH,
        "trace",
      );
      const text = parseRequiredTextField(raw.text, {
        fieldName: "text",
        maxLength: MAX_BULLETIN_PIN_LENGTH,
        allowNewlines: true,
        context: "trace",
        createError: createRequestError,
      });
      return {
        type: "pin",
        ...(id !== undefined ? { id } : {}),
        ...(authorBotId !== undefined ? { authorBotId } : {}),
        ...(regionLabel !== undefined ? { regionLabel } : {}),
        text,
      };
    }
    case "relationshipTag": {
      assertAllowedKeys(raw, ALLOWED_RELATIONSHIP_TAG_TRACE_KEYS, "trace");
      const id = parseOptionalSingleLineField(raw, "id", MAX_SOCIAL_ID_LENGTH, "trace");
      let botIds: readonly [string, string] | undefined;
      if (Object.hasOwn(raw, "botIds") && raw.botIds !== undefined) {
        const parsedPair = parseUniqueBotIds(raw.botIds, "botIds", 2, 2, "trace");
        const first = parsedPair[0];
        const second = parsedPair[1];
        if (first === undefined || second === undefined) {
          throw new OrganicSocialRequestError("Invalid trace.botIds: expected 2 distinct bot ids");
        }
        botIds = [first, second];
      }
      const tag = parseSingleLineField(raw.tag, "tag", MAX_RELATIONSHIP_TAG_LENGTH, "trace");
      return {
        type: "relationshipTag",
        ...(id !== undefined ? { id } : {}),
        ...(botIds !== undefined ? { botIds } : {}),
        tag,
      };
    }
    case "passArtifact": {
      assertAllowedKeys(raw, ALLOWED_PASS_ARTIFACT_TRACE_KEYS, "trace");
      const id = parseOptionalSingleLineField(raw, "id", MAX_SOCIAL_ID_LENGTH, "trace");
      const name = parseOptionalSingleLineField(raw, "name", MAX_ARTIFACT_NAME_LENGTH, "trace");
      if (id === undefined && name === undefined) {
        throw new OrganicSocialRequestError(
          "Invalid trace: passArtifact requires an existing id or a name for a new artifact",
        );
      }
      const toBotId = parseSingleLineField(raw.toBotId, "toBotId", MAX_BOT_ID_LENGTH, "trace");
      const note = parseRequiredTextField(raw.note, {
        fieldName: "note",
        maxLength: MAX_ARTIFACT_NOTE_LENGTH,
        allowNewlines: true,
        context: "trace",
        createError: createRequestError,
      });
      return {
        type: "passArtifact",
        ...(id !== undefined ? { id } : {}),
        ...(name !== undefined ? { name } : {}),
        toBotId,
        note,
      };
    }
    case "gathering": {
      assertAllowedKeys(raw, ALLOWED_GATHERING_TRACE_KEYS, "trace");
      const id = parseOptionalSingleLineField(raw, "id", MAX_SOCIAL_ID_LENGTH, "trace");
      const hostBotId = parseOptionalSingleLineField(
        raw,
        "hostBotId",
        MAX_BOT_ID_LENGTH,
        "trace",
      );
      const regionLabel = parseOptionalSingleLineField(
        raw,
        "regionLabel",
        MAX_SOCIAL_REGION_LABEL_LENGTH,
        "trace",
      );
      const title = parseSingleLineField(raw.title, "title", MAX_GATHERING_TITLE_LENGTH, "trace");
      const invitedBotIds =
        Object.hasOwn(raw, "invitedBotIds") && raw.invitedBotIds !== undefined
          ? parseUniqueBotIds(raw.invitedBotIds, "invitedBotIds", 0, MAX_GATHERING_INVITEES, "trace")
          : undefined;

      const hasExpiresAt = Object.hasOwn(raw, "expiresAt") && raw.expiresAt !== undefined;
      const hasDurationMs = Object.hasOwn(raw, "durationMs") && raw.durationMs !== undefined;
      if (hasExpiresAt && hasDurationMs) {
        throw new OrganicSocialRequestError(
          "Invalid trace: specify either expiresAt or durationMs, not both",
        );
      }
      const expiresAt = hasExpiresAt
        ? parseNonNegativeIntField(
            raw.expiresAt,
            "expiresAt",
            "trace",
            createRequestError,
            "non-negative integer timestamp",
          )
        : undefined;
      let durationMs: number | undefined;
      if (hasDurationMs) {
        durationMs = parseNonNegativeIntField(
          raw.durationMs,
          "durationMs",
          "trace",
          createRequestError,
          "positive integer duration in ms",
        );
        if (durationMs < 1 || durationMs > MAX_GATHERING_DURATION_MS) {
          throw new OrganicSocialRequestError(
            `Invalid trace.durationMs: expected between 1 and ${MAX_GATHERING_DURATION_MS} ms`,
          );
        }
      }
      return {
        type: "gathering",
        ...(id !== undefined ? { id } : {}),
        ...(hostBotId !== undefined ? { hostBotId } : {}),
        ...(regionLabel !== undefined ? { regionLabel } : {}),
        title,
        ...(invitedBotIds !== undefined ? { invitedBotIds } : {}),
        ...(expiresAt !== undefined ? { expiresAt } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
      };
    }
    default:
      throw new OrganicSocialRequestError(
        `Invalid trace.type "${raw.type}": expected "pin", "relationshipTag", "passArtifact", or "gathering"`,
      );
  }
}

/** Validates an untrusted `POST /api/organic/social/encounters` JSON request body. */
export function parseRecordSocialEncounterRequest(raw: unknown): RecordSocialEncounterRequest {
  if (!isRecord(raw)) {
    throw new OrganicSocialRequestError("Invalid request body: expected JSON object");
  }
  assertAllowedKeys(raw, ALLOWED_RECORD_REQUEST_KEYS, "request");

  const id = parseOptionalSingleLineField(raw, "id", MAX_SOCIAL_ID_LENGTH, "request");
  const regionLabel = parseOptionalSingleLineField(
    raw,
    "regionLabel",
    MAX_SOCIAL_REGION_LABEL_LENGTH,
    "request",
  );
  const participantIds = parseUniqueBotIds(
    raw.participantIds,
    "participantIds",
    MIN_ENCOUNTER_PARTICIPANTS,
    MAX_ENCOUNTER_PARTICIPANTS,
    "request",
  );
  const participantSet = new Set(participantIds);

  if (!Array.isArray(raw.lines)) {
    throw new OrganicSocialRequestError("Invalid request.lines: expected array");
  }
  if (raw.lines.length < 1 || raw.lines.length > MAX_ENCOUNTER_LINES) {
    throw new OrganicSocialRequestError(
      `Invalid request.lines: expected between 1 and ${MAX_ENCOUNTER_LINES} lines`,
    );
  }
  const lines: SocialEncounterLine[] = [];
  for (let i = 0; i < raw.lines.length; i += 1) {
    const rawLine = raw.lines[i];
    const lineContext = `request.lines[${i}]`;
    if (!isRecord(rawLine)) {
      throw new OrganicSocialRequestError(`Invalid ${lineContext}: expected JSON object`);
    }
    assertAllowedKeys(rawLine, ALLOWED_LINE_KEYS, lineContext);
    const botId = parseSingleLineField(rawLine.botId, "botId", MAX_BOT_ID_LENGTH, lineContext);
    if (!participantSet.has(botId)) {
      throw new OrganicSocialRequestError(
        `Invalid ${lineContext}.botId: speaker "${botId}" must be in participantIds`,
      );
    }
    const text = parseRequiredTextField(rawLine.text, {
      fieldName: "text",
      maxLength: MAX_ENCOUNTER_LINE_LENGTH,
      allowNewlines: true,
      context: lineContext,
      createError: createRequestError,
    });
    lines.push({ botId, text });
  }

  const trace =
    Object.hasOwn(raw, "trace") && raw.trace !== undefined ? parseTraceInput(raw.trace) : undefined;

  return {
    ...(id !== undefined ? { id } : {}),
    ...(regionLabel !== undefined ? { regionLabel } : {}),
    participantIds,
    lines,
    ...(trace !== undefined ? { trace } : {}),
  };
}

/** Builds the `GET /api/organic/social` response with privacy filtering and active gatherings. */
export function buildOrganicSocialOverview(options: {
  readonly state: OrganicSocialState;
  readonly rosterOnlyIds: ReadonlySet<string>;
  readonly nowMs?: number;
  readonly recentEncountersLimit?: number;
}): OrganicSocialOverview {
  const nowMs = options.nowMs ?? Date.now();
  const limit = options.recentEncountersLimit ?? DEFAULT_SOCIAL_ENCOUNTERS_LIMIT;
  const filtered = filterSocialStateForPrivacy(options.state, options.rosterOnlyIds);
  const dailyStatus = getDailyEncounterStatus(filtered, nowMs);
  const recentEncounters =
    filtered.encounters.length > limit
      ? filtered.encounters.slice(filtered.encounters.length - limit)
      : filtered.encounters;
  const activeGatherings = filterActiveGatherings(filtered.gatherings, nowMs);

  return {
    mode: "organic",
    generatedAt: nowMs,
    dailyBudget: toDailyBudget(dailyStatus),
    bulletinPins: filtered.bulletinPins,
    encounters: recentEncounters,
    artifacts: filtered.artifacts,
    gatherings: activeGatherings,
    relationshipTags: filtered.relationshipTags,
  };
}

function getLatestPins(pins: readonly SocialBulletinPin[]): readonly SocialBulletinPin[] {
  return [...pins]
    .sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id))
    .slice(0, MAX_CANDIDATE_RECENT_PINS);
}

function isPrivateHomeRegion(region: CompiledRegionDef, spec: FreeformTownSpec): boolean {
  if (region.roomType === "home") {
    return true;
  }
  let hasAssignedSleep = false;
  let hasSocialItem = false;
  for (const item of spec.items) {
    const inside = furnitureFootprintTiles(item).some((tile) => isTileInRect(tile, region.rect));
    if (!inside) {
      continue;
    }
    const role = ITEM_CATALOG[item.kind].role;
    if (role === "sleep" && item.assignedBotId !== undefined) {
      hasAssignedSleep = true;
    } else if (role === "rest" || role === "cafe" || role === "collaborate") {
      hasSocialItem = true;
    }
  }
  return hasAssignedSleep && !hasSocialItem;
}

function regionHasSocialFurniture(region: CompiledRegionDef, spec: FreeformTownSpec): boolean {
  for (const item of spec.items) {
    const role = ITEM_CATALOG[item.kind].role;
    if (role !== "rest" && role !== "cafe" && role !== "collaborate") {
      continue;
    }
    if (furnitureFootprintTiles(item).some((tile) => isTileInRect(tile, region.rect))) {
      return true;
    }
  }
  return false;
}

function findRegionForTile(
  regions: readonly CompiledRegionDef[],
  tile: { readonly x: number; readonly y: number },
): CompiledRegionDef | null {
  let best: CompiledRegionDef | null = null;
  let bestArea = Number.POSITIVE_INFINITY;
  for (const region of regions) {
    if (!isTileInRect(tile, region.rect)) {
      continue;
    }
    const area = region.rect.width * region.rect.height;
    if (
      best === null ||
      area < bestArea ||
      (area === bestArea && region.id.localeCompare(best.id) < 0)
    ) {
      best = region;
      bestArea = area;
    }
  }
  return best;
}

function pickFallbackPublicRegionLabel(
  regions: readonly CompiledRegionDef[],
  spec: FreeformTownSpec,
  ownership: OrganicOwnershipState,
): string {
  const publicRegions = regions.filter((region) => !isPrivateHomeRegion(region, spec));
  if (publicRegions.length === 0) {
    return FALLBACK_PUBLIC_REGION_LABEL;
  }
  const scored = publicRegions.map((region) => ({
    region,
    unowned: ownership.regions[region.id] === undefined ? 1 : 0,
    hasSocial: regionHasSocialFurniture(region, spec) ? 1 : 0,
  }));
  scored.sort(
    (a, b) =>
      b.unowned - a.unowned ||
      b.hasSocial - a.hasSocial ||
      a.region.label.localeCompare(b.region.label) ||
      a.region.id.localeCompare(b.region.id),
  );
  return scored[0]?.region.label ?? FALLBACK_PUBLIC_REGION_LABEL;
}

function sortBotsByFreshness<T extends { readonly id: string }>(
  bots: readonly T[],
  lastEncounterAtByBot: ReadonlyMap<string, number>,
): T[] {
  return [...bots].sort((a, b) => {
    const aLast = lastEncounterAtByBot.get(a.id) ?? Number.NEGATIVE_INFINITY;
    const bLast = lastEncounterAtByBot.get(b.id) ?? Number.NEGATIVE_INFINITY;
    if (aLast !== bLast) {
      return aLast - bLast;
    }
    return a.id.localeCompare(b.id);
  });
}

function collectSharedTags(
  participantIds: readonly string[],
  tags: readonly SocialRelationshipTag[],
): readonly SocialRelationshipTag[] {
  const pairKeys = new Set<string>();
  for (let i = 0; i < participantIds.length; i += 1) {
    const first = participantIds[i];
    if (first === undefined) {
      continue;
    }
    for (let j = i + 1; j < participantIds.length; j += 1) {
      const second = participantIds[j];
      if (second === undefined) {
        continue;
      }
      pairKeys.add(formatRelationshipPairKey(first, second).pairKey);
    }
  }
  return tags
    .filter((tag) => pairKeys.has(tag.pairKey))
    .sort((a, b) => b.updatedAt - a.updatedAt || b.id.localeCompare(a.id))
    .slice(0, MAX_CANDIDATE_SHARED_TAGS);
}

/**
 * Picks 2-3 eligible idle/lounging non-roster-only bots sharing a region (respecting the
 * daily encounter budget and per-bot cooldown), or falls back to any 2-3 eligible idle bots
 * at a shared/public region, and assembles a compact context packet.
 */
export function selectSocialCandidates(options: {
  readonly spec: FreeformTownSpec;
  readonly ownership: OrganicOwnershipState;
  readonly bots: readonly SocialRosterBot[];
  readonly personas: ReadonlyMap<string, BotPersona>;
  readonly socialState: OrganicSocialState;
  readonly rosterOnlyIds: ReadonlySet<string>;
  readonly hasLoadedRoster?: boolean;
  readonly nowMs?: number;
  readonly cooldownMs?: number;
  readonly minIntervalMs?: number;
}): SocialCandidatesResponse {
  const nowMs = options.nowMs ?? Date.now();
  const cooldownMs = options.cooldownMs ?? DEFAULT_SOCIAL_COOLDOWN_MS;
  const minIntervalMs = options.minIntervalMs ?? MIN_SOCIAL_INTERVAL_MS;
  const effectiveRosterOnly = mergeRosterOnlySet(options.rosterOnlyIds, options.bots);
  const filteredState = filterSocialStateForPrivacy(options.socialState, effectiveRosterOnly);
  const dailyStatus = getDailyEncounterStatus(filteredState, nowMs);
  const recentPins = getLatestPins(filteredState.bulletinPins);

  const ineligible = (reason: string): SocialCandidatesResponse => ({
    eligible: false,
    reason,
    regionLabel: null,
    participants: [],
    recentPins,
    sharedTags: [],
    heldArtifacts: [],
    remainingToday: dailyStatus.remaining,
  });

  if (options.hasLoadedRoster === false) {
    return ineligible("Roster unavailable");
  }

  if (dailyStatus.dailyCap === 0) {
    return ineligible("Social encounters disabled (daily cap is 0)");
  }

  if (dailyStatus.capReached) {
    return ineligible("Daily social encounter cap reached");
  }

  if (minIntervalMs > 0) {
    const lastEncounterAt = getLastEncounterAt(filteredState, nowMs);
    if (lastEncounterAt !== null && nowMs - lastEncounterAt < minIntervalMs) {
      return ineligible("Social encounter minimum interval cooldown active");
    }
  }

  const idleBots = options.bots.filter(
    (bot) => !effectiveRosterOnly.has(bot.id) && bot.state === "idle",
  );
  if (idleBots.length < MIN_ENCOUNTER_PARTICIPANTS) {
    return ineligible("Fewer than 2 eligible idle bots available");
  }

  const lastEncounterAtByBot = new Map<string, number>();
  for (const encounter of filteredState.encounters) {
    for (const botId of encounter.participantIds) {
      const prev = lastEncounterAtByBot.get(botId);
      if (prev === undefined || encounter.timestamp > prev) {
        lastEncounterAtByBot.set(botId, encounter.timestamp);
      }
    }
  }

  const eligibleBots = idleBots.filter((bot) => {
    const lastAt = lastEncounterAtByBot.get(bot.id);
    if (lastAt === undefined) {
      return true;
    }
    return nowMs - lastAt >= cooldownMs;
  });
  if (eligibleBots.length < MIN_ENCOUNTER_PARTICIPANTS) {
    return ineligible("Fewer than 2 idle bots are off social cooldown");
  }

  const townMap = compileFreeformTownSpec(options.spec);
  const layout = createWorldLayoutFromTownMap(townMap);
  const placed = placeBots(options.bots, layout);
  const regions = townMapRegions(townMap);
  const eligibleById = new Map<string, SocialRosterBot>(eligibleBots.map((bot) => [bot.id, bot]));

  const botsByRegionId = new Map<
    string,
    { readonly region: CompiledRegionDef; readonly bots: SocialRosterBot[] }
  >();
  for (const entry of placed) {
    const eligibleBot = eligibleById.get(entry.bot.id);
    if (eligibleBot === undefined) {
      continue;
    }
    const region = findRegionForTile(regions, entry.tile);
    if (region === null) {
      continue;
    }
    const group = botsByRegionId.get(region.id);
    if (group === undefined) {
      botsByRegionId.set(region.id, { region, bots: [eligibleBot] });
    } else {
      group.bots.push(eligibleBot);
    }
  }

  const sharedRegionGroups = Array.from(botsByRegionId.values())
    .filter((group) => group.bots.length >= MIN_ENCOUNTER_PARTICIPANTS)
    .map((group) => {
      const ordered = sortBotsByFreshness(group.bots, lastEncounterAtByBot).slice(
        0,
        MAX_ENCOUNTER_PARTICIPANTS,
      );
      const maxLastAt = ordered.reduce(
        (max, bot) => Math.max(max, lastEncounterAtByBot.get(bot.id) ?? Number.NEGATIVE_INFINITY),
        Number.NEGATIVE_INFINITY,
      );
      return {
        region: group.region,
        isPublic: isPrivateHomeRegion(group.region, options.spec) ? 0 : 1,
        selected: ordered,
        maxLastAt,
      };
    });

  let selectedBots: readonly SocialRosterBot[];
  let regionLabel: string;
  if (sharedRegionGroups.length > 0) {
    sharedRegionGroups.sort(
      (a, b) =>
        b.isPublic - a.isPublic ||
        b.selected.length - a.selected.length ||
        a.maxLastAt - b.maxLastAt ||
        a.region.label.localeCompare(b.region.label) ||
        a.region.id.localeCompare(b.region.id),
    );
    const winner = sharedRegionGroups[0];
    if (winner === undefined) {
      return ineligible("Fewer than 2 eligible idle bots available");
    }
    selectedBots = winner.selected;
    regionLabel = winner.region.label;
  } else {
    selectedBots = sortBotsByFreshness(eligibleBots, lastEncounterAtByBot).slice(
      0,
      MAX_ENCOUNTER_PARTICIPANTS,
    );
    regionLabel = pickFallbackPublicRegionLabel(regions, options.spec, options.ownership);
  }

  const participantIds = selectedBots.map((bot) => bot.id);
  const participantIdSet = new Set<string>(participantIds);
  const participants: SocialCandidateParticipant[] = selectedBots.map((bot) => ({
    id: bot.id,
    name: bot.name,
    persona: options.personas.get(bot.id) ?? null,
  }));
  const sharedTags = collectSharedTags(participantIds, filteredState.relationshipTags);
  const heldArtifacts = filteredState.artifacts.filter((artifact) =>
    participantIdSet.has(artifact.holderBotId),
  );

  return {
    eligible: true,
    regionLabel,
    participants,
    recentPins,
    sharedTags,
    heldArtifacts,
    remainingToday: dailyStatus.remaining,
  };
}

function assertKnownNonRosterOnlyBots(
  botIds: Iterable<string>,
  rosterById: ReadonlyMap<string, SocialRosterBot>,
  effectiveRosterOnly: ReadonlySet<string>,
): void {
  for (const botId of botIds) {
    if (effectiveRosterOnly.has(botId)) {
      throw new OrganicBotAccessError(
        403,
        `Roster-only bot "${botId}" cannot participate in social encounters`,
      );
    }
    if (!rosterById.has(botId)) {
      throw new OrganicBotAccessError(404, `Unknown bot id "${botId}"`);
    }
  }
}

function buildTraceMutation(
  request: RecordSocialEncounterRequest,
  nowMs: number,
  rosterById: ReadonlyMap<string, SocialRosterBot>,
  effectiveRosterOnly: ReadonlySet<string>,
): SocialEncounterTraceMutation | undefined {
  const trace = request.trace;
  if (trace === undefined) {
    return undefined;
  }

  switch (trace.type) {
    case "pin": {
      const authorBotId = trace.authorBotId ?? request.lines[0]?.botId ?? request.participantIds[0];
      if (authorBotId === undefined) {
        throw new OrganicSocialRequestError("Invalid trace.authorBotId: missing author bot id");
      }
      assertKnownNonRosterOnlyBots([authorBotId], rosterById, effectiveRosterOnly);
      const pinId = trace.id ?? randomUUID();
      const regionLabel = trace.regionLabel ?? request.regionLabel;
      return {
        kind: "pin",
        pin: {
          id: pinId,
          createdAt: nowMs,
          authorBotId,
          ...(regionLabel !== undefined ? { regionLabel } : {}),
          text: trace.text,
        },
      };
    }
    case "relationshipTag": {
      let botIds: readonly [string, string];
      if (trace.botIds !== undefined) {
        botIds = trace.botIds;
      } else if (request.participantIds.length === 2) {
        const first = request.participantIds[0];
        const second = request.participantIds[1];
        if (first === undefined || second === undefined) {
          throw new OrganicSocialRequestError("Invalid trace.botIds: missing participant pair");
        }
        botIds = [first, second];
      } else {
        throw new OrganicSocialRequestError(
          "Invalid trace.botIds: required when encounter has more than 2 participants",
        );
      }
      assertKnownNonRosterOnlyBots(botIds, rosterById, effectiveRosterOnly);
      const canonical = formatRelationshipPairKey(botIds[0], botIds[1]);
      return {
        kind: "relationshipTag",
        tag: {
          id: trace.id ?? randomUUID(),
          botIds: canonical.botIds,
          pairKey: canonical.pairKey,
          tag: trace.tag,
          updatedAt: nowMs,
        },
      };
    }
    case "passArtifact": {
      assertKnownNonRosterOnlyBots([trace.toBotId], rosterById, effectiveRosterOnly);
      return {
        kind: "passArtifact",
        ...(trace.id !== undefined ? { id: trace.id } : {}),
        ...(trace.name !== undefined ? { name: trace.name } : {}),
        toBotId: trace.toBotId,
        timestamp: nowMs,
        note: trace.note,
      };
    }
    case "gathering": {
      const hostBotId = trace.hostBotId ?? request.participantIds[0];
      if (hostBotId === undefined) {
        throw new OrganicSocialRequestError("Invalid trace.hostBotId: missing host bot id");
      }
      const invitedBotIds =
        trace.invitedBotIds ?? request.participantIds.filter((id) => id !== hostBotId);
      assertKnownNonRosterOnlyBots([hostBotId, ...invitedBotIds], rosterById, effectiveRosterOnly);
      const regionLabel = trace.regionLabel ?? request.regionLabel;
      if (regionLabel === undefined) {
        throw new OrganicSocialRequestError(
          "Invalid trace.regionLabel: required when encounter has no regionLabel",
        );
      }
      const expiresAt =
        trace.expiresAt ?? nowMs + (trace.durationMs ?? DEFAULT_GATHERING_DURATION_MS);
      if (expiresAt <= nowMs) {
        throw new OrganicSocialRequestError(
          "Invalid trace.expiresAt: gathering expiration must be in the future",
        );
      }
      return {
        kind: "gathering",
        gathering: {
          id: trace.id ?? randomUUID(),
          createdAt: nowMs,
          expiresAt,
          hostBotId,
          regionLabel,
          title: trace.title,
          invitedBotIds,
        },
      };
    }
    default: {
      const unreachable: never = trace;
      throw new OrganicSocialRequestError(`Unsupported trace type: ${String(unreachable)}`);
    }
  }
}

/**
 * Validates participants, daily budget, and optional persistent trace, then persists
 * the encounter and trace atomically in a single `socialStore` transaction.
 */
export async function recordOrganicSocialEncounter(options: {
  readonly request: RecordSocialEncounterRequest;
  readonly socialStore: SocialStore;
  readonly rosterBots: readonly SocialRosterBot[];
  readonly rosterOnlyIds: ReadonlySet<string>;
  readonly nowMs?: number;
}): Promise<RecordSocialEncounterResult> {
  const { request, socialStore, rosterBots, rosterOnlyIds } = options;
  const nowMs = options.nowMs ?? Date.now();
  const effectiveRosterOnly = mergeRosterOnlySet(rosterOnlyIds, rosterBots);
  const rosterById = new Map<string, SocialRosterBot>(rosterBots.map((bot) => [bot.id, bot]));

  assertKnownNonRosterOnlyBots(request.participantIds, rosterById, effectiveRosterOnly);

  const traceMutation = buildTraceMutation(request, nowMs, rosterById, effectiveRosterOnly);
  const encounterId = request.id ?? randomUUID();

  const encounterInput: SocialEncounter = {
    id: encounterId,
    timestamp: nowMs,
    ...(request.regionLabel !== undefined ? { regionLabel: request.regionLabel } : {}),
    participantIds: request.participantIds,
    lines: request.lines,
  };

  const result = await socialStore.recordEncounterWithTrace(
    {
      encounter: encounterInput,
      ...(traceMutation !== undefined ? { trace: traceMutation } : {}),
    },
    {
      nowMs,
      rosterOnlyIds: effectiveRosterOnly,
    },
  );

  return {
    ok: true,
    encounter: result.encounter,
    ...(result.pin !== undefined ? { pin: result.pin } : {}),
    ...(result.relationshipTag !== undefined ? { relationshipTag: result.relationshipTag } : {}),
    ...(result.artifact !== undefined ? { artifact: result.artifact } : {}),
    ...(result.gathering !== undefined ? { gathering: result.gathering } : {}),
    dailyBudget: toDailyBudget(result.dailyStatus),
  };
}
