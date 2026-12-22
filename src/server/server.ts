import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { clearTimeout, setTimeout } from "node:timers";
import { URL, fileURLToPath } from "node:url";
import { DEFAULT_HEARTBEAT_MAX_AGE_MS } from "../feed/heartbeat.ts";
import { mergeProviderSnapshots } from "../feed/mergeProviders.ts";
import { isErrnoWithCode } from "../feed/persistence.ts";
import {
  formatPollError,
  isValidProviderId,
  type FeedProvider,
  type ProviderBotAvatar,
  type ProviderBotSnapshot,
  type ProviderHealth,
  type ProviderPollResult,
} from "../feed/provider.ts";
export type { ProviderHealth } from "../feed/provider.ts";
import { createProvidersFromConfig } from "../feed/providerRegistry.ts";
import {
  HttpPushValidationError,
  isHttpPushProvider,
  type HttpPushProvider,
} from "../feed/providers/httpPushProvider.ts";
import { resolveJobsDir } from "../jobs/registry.ts";
import type {
  BotActivityKind,
  BotPeer,
  BotStateKind,
  WorldPackage,
  WorldUsage,
} from "../state/model.ts";
export type { WorldPackage, WorldUsage } from "../state/model.ts";
import {
  AvatarValidationError,
  defaultAppearanceForBotId,
  parseAvatarAppearance,
  type AvatarAppearance,
  type PartialAvatarAppearance,
} from "../shared/avatar.ts";
import { isRecord } from "../shared/isRecord.ts";
import { ITEM_CATALOG } from "../world/rooms.ts";
import { formatTownValidationError } from "../world/townEdits.ts";
import {
  BLANK_ORGANIC_TOWN_SPEC,
  DEFAULT_FREEFORM_TOWN_SPEC,
  TownSpecValidationError,
  isFreeformTownSpec,
  type FreeformTownSpec,
  type TownSpec,
} from "../world/townSpec.ts";
import {
  DEFAULT_AVATARS_FILE,
  DEFAULT_ORGANIC_AVATARS_FILE,
  createAvatarStore,
} from "./avatarStore.ts";
import {
  DEFAULT_ORGANIC_BUILD_LOG_FILE,
  MAX_BUILD_LOG_ENTRIES,
  createBuildLogStore,
} from "./buildLogStore.ts";
import {
  DEFAULT_CONFIG_FILE,
  MAX_BOT_ID_LENGTH,
  RESERVED_PORTS_ENV_VAR,
  loadBotWorldConfig,
  loadBotWorldLocalConfig,
  parseReservedPortArray,
  parseReservedPortsList,
  resolveLocalConfigPath,
} from "./config.ts";
import {
  DEFAULT_ORGANIC_PERSONAS_FILE,
  PersonaValidationError,
  createPersonaStore,
  parsePersonaInput,
  type BotPersona,
} from "./personaStore.ts";
import {
  DEFAULT_SUMMARY_BUILD_LOG_LIMIT,
  OrganicActionRequestError,
  OrganicBotAccessError,
  OrganicOwnershipConflictError,
  applyOrganicActionsBatch,
  buildOrganicCatalog,
  buildOrganicSummary,
  parseOrganicActionsRequest,
} from "./organicActions.ts";
import {
  DEFAULT_ORGANIC_OWNERSHIP_FILE,
  createOwnershipStore,
} from "./organicOwnershipStore.ts";
import {
  DEFAULT_ORGANIC_SOCIAL_FILE,
  MAX_SOCIAL_ENCOUNTERS,
  MIN_SOCIAL_INTERVAL_MS,
  SocialDailyCapError,
  SocialMinIntervalError,
  SocialRosterOnlyError,
  SocialValidationError,
  createSocialStore,
} from "./socialStore.ts";
import {
  DEFAULT_SETTINGS_FILE,
  SettingsValidationError,
  buildEffectiveFeedProviders,
  createSettingsStore,
  isToggleableProviderType,
  parseBotWorldSettingsPatch,
  type BotWorldSettings,
} from "./settingsStore.ts";
import {
  DEFAULT_SOCIAL_ENCOUNTERS_LIMIT,
  OrganicSocialRequestError,
  buildOrganicSocialOverview,
  parseRecordSocialEncounterRequest,
  recordOrganicSocialEncounter,
  selectSocialCandidates,
} from "./organicSocial.ts";
import { createStaticFileHandler, type StaticFileHandler } from "./staticFiles.ts";
import {
  DEFAULT_ORGANIC_TOWN_FILE,
  DEFAULT_TOWN_FILE,
  createTownStore,
} from "./townStore.ts";

const DEFAULT_SERVER_HOST = "127.0.0.1";
const DEFAULT_SERVER_PORT = 4310;
export const DEFAULT_FALLBACK_PREFERRED_PORT = 4320;
const VITE_DEV_PORT = 4311;
const DEFAULT_POLL_MS = 5000;
const WORLD_MODE_ENV_VAR = "BOT_WORLD_MODE";
const AVATARS_ROUTE_PREFIX = "/api/avatars/";
const PERSONAS_ROUTE_PATH = "/api/personas";
const PERSONAS_ROUTE_PREFIX = "/api/personas/";
const BUILD_LOG_ROUTE_PATH = "/api/build-log";
const ORGANIC_CATALOG_ROUTE_PATH = "/api/organic/catalog";
const ORGANIC_SUMMARY_ROUTE_PATH = "/api/organic/summary";
const ORGANIC_ACTIONS_ROUTE_PATH = "/api/organic/actions";
const ORGANIC_SOCIAL_ROUTE_PATH = "/api/organic/social";
const ORGANIC_SOCIAL_CANDIDATES_ROUTE_PATH = "/api/organic/social/candidates";
const ORGANIC_SOCIAL_ENCOUNTERS_ROUTE_PATH = "/api/organic/social/encounters";
const PROVIDER_PUSH_ROUTE_PATH = "/api/providers/push";
const SETTINGS_ROUTE_PATH = "/api/settings";
const TOWN_ROUTE_PATH = "/api/town";
const MAX_AVATAR_BODY_BYTES = 8 * 1024;
const MAX_PERSONA_BODY_BYTES = 16 * 1024;
const MAX_SETTINGS_BODY_BYTES = 16 * 1024;
const MAX_TOWN_BODY_BYTES = 256 * 1024;
const MAX_ORGANIC_ACTIONS_BODY_BYTES = 256 * 1024;
const MAX_ORGANIC_SOCIAL_BODY_BYTES = 64 * 1024;
const MAX_PROVIDER_PUSH_BODY_BYTES = 128 * 1024;
const MAX_FALLBACK_BIND_ATTEMPTS = 16;

type WorldMode = "classic" | "organic";

const DEFAULT_RESERVED_FALLBACK_PORTS: ReadonlySet<number> = new Set([
  DEFAULT_SERVER_PORT,
  VITE_DEV_PORT,
]);

export interface StartServerOptions {
  readonly mode?: WorldMode;
  readonly port?: number;
  readonly host?: string;
  readonly cacheDir?: string;
  readonly sessionsDir?: string;
  readonly jobsDir?: string;
  readonly avatarsFile?: string;
  readonly townFile?: string;
  readonly personasFile?: string;
  readonly buildLogFile?: string;
  readonly ownershipFile?: string;
  readonly socialFile?: string;
  readonly settingsFile?: string;
  readonly configFile?: string;
  readonly localConfigFile?: string;
  readonly reservedFallbackPorts?: readonly number[];
  readonly staticDir?: string;
  readonly fallbackToFreePort?: boolean;
  readonly heartbeatMaxAgeMs?: number;
  readonly pollMs?: number;
  readonly socialMinIntervalMs?: number;
  readonly providers?: readonly FeedProvider[];
}

export type WorldBotAvatar = ProviderBotAvatar;

export interface WorldBot {
  readonly id: string;
  readonly name: string;
  readonly avatar: WorldBotAvatar;
  readonly appearance: AvatarAppearance;
  readonly state: BotStateKind;
  readonly since: number | null;
  readonly lastActivityAt: number | null;
  readonly peers: readonly BotPeer[];
  readonly activity: BotActivityKind | null;
  readonly activitySince: number | null;
  readonly rosterOnly: boolean;
  readonly provider?: string;
  readonly providerLabel?: string;
}

export interface WorldSnapshot {
  readonly generatedAt: number;
  readonly feedStale: boolean;
  readonly error: string | null;
  readonly bots: readonly WorldBot[];
  readonly packages: readonly WorldPackage[];
  /** Safe account-level weekly usage numbers, or `null` when missing, invalid, or stale. */
  readonly usage?: WorldUsage | null;
  readonly mode?: WorldMode;
  readonly townRevision?: number;
  readonly providers?: readonly ProviderHealth[];
}

interface BaseWorldSnapshot {
  readonly generatedAt: number;
  readonly feedStale: boolean;
  readonly error: string | null;
  readonly bots: readonly ProviderBotSnapshot[];
  readonly packages: readonly WorldPackage[];
  readonly usage: WorldUsage | null;
  readonly providers: readonly ProviderHealth[];
}

export interface RunningServer {
  readonly host: string;
  readonly port: number;
  readonly url: string;
  readonly stop: () => Promise<void>;
}

function resolveWorldMode(explicitMode: WorldMode | undefined): WorldMode {
  if (explicitMode !== undefined) {
    if (explicitMode !== "classic" && explicitMode !== "organic") {
      throw new Error(`Invalid mode: expected "classic" or "organic"`);
    }
    return explicitMode;
  }
  const rawEnv = process.env[WORLD_MODE_ENV_VAR];
  if (rawEnv === undefined || rawEnv.trim().length === 0) {
    return "classic";
  }
  const normalized = rawEnv.trim();
  if (normalized === "classic" || normalized === "organic") {
    return normalized;
  }
  throw new Error(`Invalid ${WORLD_MODE_ENV_VAR}: expected "classic" or "organic"`);
}

function validateOptions(options: StartServerOptions): {
  readonly mode: WorldMode;
  readonly host: string;
  readonly port: number;
  readonly cacheDir: string | null;
  readonly sessionsDir: string | null;
  readonly jobsDir: string | null;
  readonly avatarsFile: string;
  readonly townFile: string;
  readonly personasFile: string;
  readonly buildLogFile: string;
  readonly ownershipFile: string;
  readonly socialFile: string;
  readonly settingsFile: string;
  readonly configFile: string;
  readonly localConfigFile: string | null;
  readonly reservedFallbackPorts: ReadonlySet<number> | null;
  readonly staticDir: string | null;
  readonly fallbackToFreePort: boolean;
  readonly heartbeatMaxAgeMs: number;
  readonly pollMs: number;
  readonly socialMinIntervalMs: number;
} {
  const mode = resolveWorldMode(options.mode);
  const host = options.host ?? DEFAULT_SERVER_HOST;
  if (host !== DEFAULT_SERVER_HOST) {
    throw new Error(
      `Bot World server may only bind ${DEFAULT_SERVER_HOST} (refused host: ${host})`,
    );
  }

  const fallbackToFreePort = options.fallbackToFreePort ?? false;
  const port =
    options.port ?? (fallbackToFreePort ? DEFAULT_FALLBACK_PREFERRED_PORT : DEFAULT_SERVER_PORT);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid server port: expected integer 0..65535`);
  }

  const reservedFallbackPorts =
    options.reservedFallbackPorts !== undefined
      ? parseReservedPortArray(options.reservedFallbackPorts, "reservedFallbackPorts")
      : null;

  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  if (!Number.isFinite(pollMs) || pollMs <= 0) {
    throw new Error(`Invalid pollMs: expected positive finite number`);
  }

  const heartbeatMaxAgeMs = options.heartbeatMaxAgeMs ?? DEFAULT_HEARTBEAT_MAX_AGE_MS;
  if (!Number.isFinite(heartbeatMaxAgeMs) || heartbeatMaxAgeMs < 0) {
    throw new Error(`Invalid heartbeatMaxAgeMs: expected non-negative finite number`);
  }

  const socialMinIntervalMs = options.socialMinIntervalMs ?? MIN_SOCIAL_INTERVAL_MS;
  if (!Number.isSafeInteger(socialMinIntervalMs) || socialMinIntervalMs < 0) {
    throw new Error(`Invalid socialMinIntervalMs: expected non-negative integer`);
  }

  return {
    mode,
    host,
    port,
    cacheDir: options.cacheDir ?? null,
    sessionsDir: options.sessionsDir ?? null,
    jobsDir: options.jobsDir ?? null,
    avatarsFile:
      options.avatarsFile ??
      (mode === "organic" ? DEFAULT_ORGANIC_AVATARS_FILE : DEFAULT_AVATARS_FILE),
    townFile:
      options.townFile ??
      (mode === "organic" ? DEFAULT_ORGANIC_TOWN_FILE : DEFAULT_TOWN_FILE),
    personasFile: options.personasFile ?? DEFAULT_ORGANIC_PERSONAS_FILE,
    buildLogFile: options.buildLogFile ?? DEFAULT_ORGANIC_BUILD_LOG_FILE,
    ownershipFile: options.ownershipFile ?? DEFAULT_ORGANIC_OWNERSHIP_FILE,
    socialFile: options.socialFile ?? DEFAULT_ORGANIC_SOCIAL_FILE,
    settingsFile: options.settingsFile ?? DEFAULT_SETTINGS_FILE,
    configFile: options.configFile ?? DEFAULT_CONFIG_FILE,
    localConfigFile: options.localConfigFile ?? null,
    reservedFallbackPorts,
    staticDir: options.staticDir ?? null,
    fallbackToFreePort,
    heartbeatMaxAgeMs,
    pollMs,
    socialMinIntervalMs,
  };
}

async function resolveReservedFallbackPorts(
  explicitPorts: ReadonlySet<number> | null,
  localConfigFile: string | null,
): Promise<ReadonlySet<number>> {
  const merged = new Set<number>(DEFAULT_RESERVED_FALLBACK_PORTS);
  if (explicitPorts !== null) {
    for (const port of explicitPorts) {
      merged.add(port);
    }
    return merged;
  }

  const envPortsRaw = process.env[RESERVED_PORTS_ENV_VAR];
  if (envPortsRaw !== undefined) {
    for (const port of parseReservedPortsList(envPortsRaw, RESERVED_PORTS_ENV_VAR)) {
      merged.add(port);
    }
    return merged;
  }

  const localConfig = await loadBotWorldLocalConfig(resolveLocalConfigPath(localConfigFile));
  for (const port of localConfig.reservedFallbackPorts) {
    merged.add(port);
  }
  return merged;
}

function buildAllowedHosts(port: number): ReadonlySet<string> {
  return new Set([
    `127.0.0.1:${port}`,
    `localhost:${port}`,
    `127.0.0.1:${VITE_DEV_PORT}`,
    `localhost:${VITE_DEV_PORT}`,
  ]);
}

function parseRequestUrl(req: IncomingMessage): URL | null {
  try {
    return new URL(req.url ?? "/", `http://${DEFAULT_SERVER_HOST}`);
  } catch {
    return null;
  }
}

class RequestBodyTooLargeError extends Error {
  constructor() {
    super("Request body too large");
    this.name = "RequestBodyTooLargeError";
  }
}

function isJsonContentType(header: string | undefined): boolean {
  if (typeof header !== "string") {
    return false;
  }
  const mediaType = header.split(";")[0]?.trim().toLowerCase() ?? "";
  return mediaType === "application/json";
}

function parseBotIdRoute(
  pathname: string,
  prefix: string,
): { readonly kind: "ok"; readonly botId: string } | { readonly kind: "invalid" } | null {
  if (!pathname.startsWith(prefix)) {
    return null;
  }
  const rawSegment = pathname.slice(prefix.length);
  if (rawSegment.length === 0 || rawSegment.includes("/")) {
    return null;
  }
  let botId: string;
  try {
    botId = decodeURIComponent(rawSegment);
  } catch {
    return { kind: "invalid" };
  }
  if (botId.trim().length === 0 || botId.length > MAX_BOT_ID_LENGTH) {
    return { kind: "invalid" };
  }
  return { kind: "ok", botId };
}

async function readRequestBodyUtf8(req: IncomingMessage, maxBytes: number): Promise<string> {
  return await new Promise<string>((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const fail = (error: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      rejectBody(error);
    };

    req.on("data", (chunk: Buffer | string) => {
      if (settled) {
        return;
      }
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      totalBytes += buf.byteLength;
      if (totalBytes > maxBytes) {
        req.resume();
        fail(new RequestBodyTooLargeError());
        return;
      }
      chunks.push(buf);
    });

    req.on("end", () => {
      if (settled) {
        return;
      }
      settled = true;
      resolveBody(Buffer.concat(chunks).toString("utf8"));
    });

    req.on("close", () => {
      if (!settled && !req.complete) {
        fail(new Error("Request aborted"));
      }
    });

    req.on("error", (err: Error) => {
      fail(err);
    });
  });
}

function withAppearances(
  baseSnapshot: BaseWorldSnapshot,
  storedAppearances: ReadonlyMap<string, AvatarAppearance>,
  defaultOverrides: ReadonlyMap<string, PartialAvatarAppearance>,
  mode: WorldMode,
  townRevision: number,
): WorldSnapshot {
  return {
    generatedAt: baseSnapshot.generatedAt,
    feedStale: baseSnapshot.feedStale,
    error: baseSnapshot.error,
    bots: baseSnapshot.bots.map((bot) => ({
      ...bot,
      appearance:
        storedAppearances.get(bot.id) ??
        defaultAppearanceForBotId(bot.id, defaultOverrides.get(bot.id)),
    })),
    packages: baseSnapshot.packages,
    usage: baseSnapshot.usage,
    mode,
    townRevision,
    providers: baseSnapshot.providers,
  };
}

function parsePositiveIntLimit(rawLimit: string | null, maxLimit: number): number | null {
  if (rawLimit === null) {
    return maxLimit;
  }
  if (!/^\d+$/.test(rawLimit)) {
    return null;
  }
  const parsed = Number(rawLimit);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > maxLimit) {
    return null;
  }
  return parsed;
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  headOnly: boolean,
  extraHeaders?: Readonly<Record<string, string>>,
): void {
  const payload = JSON.stringify(body);
  const headers: Record<string, string | number> = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(payload),
    ...extraHeaders,
  };
  res.writeHead(statusCode, headers);
  if (headOnly) {
    res.end();
    return;
  }
  res.end(payload);
}

function sendMethodNotAllowed(res: ServerResponse, allow: string): void {
  sendJson(res, 405, { error: "Method not allowed" }, false, { Allow: allow });
}

function sendOrganicOnlyError(res: ServerResponse, headOnly: boolean): void {
  sendJson(res, 409, { error: "Organic endpoints are only available in organic mode" }, headOnly);
}

async function readJsonRequestBody(
  req: IncomingMessage,
  res: ServerResponse,
  maxBytes: number,
): Promise<{ readonly ok: true; readonly value: unknown } | { readonly ok: false }> {
  if (!isJsonContentType(req.headers["content-type"])) {
    sendJson(res, 400, { error: "Content-Type must be application/json" }, false);
    return { ok: false };
  }

  const rawBody = await readRequestBodyUtf8(req, maxBytes);
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    sendJson(res, 400, { error: "Invalid JSON body" }, false);
    return { ok: false };
  }
  return { ok: true, value: parsed };
}

type TownPutRequest =
  | { readonly kind: "save"; readonly spec: unknown }
  | { readonly kind: "reset" };

function parseTownPutBody(
  raw: unknown,
):
  | { readonly ok: true; readonly request: TownPutRequest }
  | { readonly ok: false; readonly error: string } {
  if (!isRecord(raw)) {
    return {
      ok: false,
      error: "Invalid request body: expected JSON object with spec or reset",
    };
  }
  const keys = Object.keys(raw);
  if (Object.hasOwn(raw, "reset")) {
    if (keys.length !== 1) {
      return {
        ok: false,
        error: "Invalid request body: reset cannot be combined with other keys",
      };
    }
    if (raw.reset !== true) {
      return { ok: false, error: "Invalid request body: reset must be true" };
    }
    return { ok: true, request: { kind: "reset" } };
  }
  for (const key of keys) {
    if (key !== "spec") {
      return { ok: false, error: `Invalid request body: unknown key "${key}"` };
    }
  }
  if (!Object.hasOwn(raw, "spec")) {
    return { ok: false, error: "Invalid request body: missing spec" };
  }
  return { ok: true, request: { kind: "save", spec: raw.spec } };
}

async function closeHttpServer(server: Server): Promise<void> {
  await new Promise<void>((resolveClose, rejectClose) => {
    server.close((err) => {
      if (err !== undefined && err !== null) {
        rejectClose(err);
        return;
      }
      resolveClose();
    });
    server.closeAllConnections();
  });
}

async function listenOnce(
  server: Server,
  port: number,
  host: string,
  onAccepted: (boundPort: number) => void,
  reservedFallbackPorts: ReadonlySet<number> | null,
): Promise<AddressInfo> {
  return await new Promise<AddressInfo>((resolveListen, rejectListen) => {
    const onError = (err: Error): void => {
      server.off("listening", onListening);
      rejectListen(err);
    };
    const onListening = (): void => {
      server.off("error", onError);
      const bound = server.address();
      if (bound === null || typeof bound === "string") {
        closeHttpServer(server).finally(() => {
          rejectListen(new Error("Failed to determine bound HTTP server address"));
        });
        return;
      }
      if (reservedFallbackPorts === null || !reservedFallbackPorts.has(bound.port)) {
        onAccepted(bound.port);
      }
      resolveListen(bound);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });
}

async function bindServer(
  server: Server,
  host: string,
  port: number,
  fallbackToFreePort: boolean,
  reservedFallbackPorts: ReadonlySet<number>,
  onAccepted: (boundPort: number) => void,
): Promise<AddressInfo> {
  const bindEphemeralNonReserved = async (): Promise<AddressInfo> => {
    for (let attempt = 0; attempt < MAX_FALLBACK_BIND_ATTEMPTS; attempt += 1) {
      const bound = await listenOnce(server, 0, host, onAccepted, reservedFallbackPorts);
      if (!reservedFallbackPorts.has(bound.port)) {
        return bound;
      }
      await closeHttpServer(server);
    }
    throw new Error(
      `Failed to bind a non-reserved free port after ${MAX_FALLBACK_BIND_ATTEMPTS} attempts`,
    );
  };

  if (fallbackToFreePort && port === 0) {
    return await bindEphemeralNonReserved();
  }

  try {
    return await listenOnce(server, port, host, onAccepted, null);
  } catch (error) {
    if (fallbackToFreePort && isErrnoWithCode(error, "EADDRINUSE")) {
      return await bindEphemeralNonReserved();
    }
    throw error;
  }
}

function presentRoomTypesForSpec(spec: TownSpec | FreeformTownSpec): ReadonlySet<string> {
  if (!isFreeformTownSpec(spec)) {
    return new Set<string>(spec.rooms.map((room) => room.type));
  }
  const present = new Set<string>();
  for (const item of spec.items) {
    if (item.kind === "usage-vault") {
      present.add("usage-vault");
      continue;
    }
    switch (ITEM_CATALOG[item.kind].role) {
      case "post-office":
        present.add("post-office");
        break;
      case "cafe":
        present.add("cafe");
        break;
      case "review":
        present.add("review-desk");
        break;
      case "library":
        present.add("library");
        break;
      case "clock-tower":
        present.add("clock-tower");
        break;
      case "gym":
        present.add("gym");
        break;
      case "waiting":
        present.add("ceo-office");
        break;
      case "work":
      case "collaborate":
      case "rest":
      case "sleep":
      case null:
        break;
    }
  }
  return present;
}

/**
 * Starts the local-only Bot World server on `127.0.0.1`, polling the
 * Grok Bot cache every `pollMs`, serving `GET /api/world`,
 * `GET`/`PUT /api/avatars/:botId`, `GET`/`PUT /api/town`,
 * `GET /api/personas`, `PUT /api/personas/:botId`, and `GET /api/build-log`,
 * and optionally serving static UI files with SPA fallback from `staticDir`.
 */
export async function startServer(
  options: StartServerOptions = {},
): Promise<RunningServer> {
  const serverOptions = validateOptions(options);
  const reservedFallbackPorts = serverOptions.fallbackToFreePort
    ? await resolveReservedFallbackPorts(
        serverOptions.reservedFallbackPorts,
        serverOptions.localConfigFile,
      )
    : DEFAULT_RESERVED_FALLBACK_PORTS;
  if (serverOptions.fallbackToFreePort && reservedFallbackPorts.has(serverOptions.port)) {
    throw new Error(
      `Refused to bind reserved port ${serverOptions.port} when port fallback is enabled`,
    );
  }
  // Fail loudly at startup if bot-world.config.json is malformed or has unknown keys.
  const worldConfig = await loadBotWorldConfig(serverOptions.configFile);
  const settingsStore = createSettingsStore(serverOptions.settingsFile, {
    defaultFeedProviders: worldConfig.feedProviders,
  });
  // Fail loudly at startup if bot-world.settings.json is malformed or violates schema.
  const { settings: initialSettings, fromFile: settingsLoadedFromDisk } =
    await settingsStore.readWithSource();
  let currentSettings: BotWorldSettings = initialSettings;

  const jobsDir = serverOptions.jobsDir ?? resolveJobsDir();
  const staticHandler: StaticFileHandler | null =
    serverOptions.staticDir !== null ? await createStaticFileHandler(serverOptions.staticDir) : null;
  const defaultTownSpec =
    serverOptions.mode === "organic" ? BLANK_ORGANIC_TOWN_SPEC : DEFAULT_FREEFORM_TOWN_SPEC;
  const avatarStore = createAvatarStore(serverOptions.avatarsFile, worldConfig.avatars);
  const townStore =
    serverOptions.mode === "organic"
      ? createTownStore(serverOptions.townFile, { defaultSpec: BLANK_ORGANIC_TOWN_SPEC })
      : createTownStore(serverOptions.townFile);
  const organicRuntime =
    serverOptions.mode === "organic"
      ? {
          personaStore: createPersonaStore(serverOptions.personasFile),
          buildLogStore: createBuildLogStore(serverOptions.buildLogFile),
          ownershipStore: createOwnershipStore(serverOptions.ownershipFile),
          socialStore: createSocialStore(serverOptions.socialFile, {
            defaultDailyCap: initialSettings.social.dailyCap,
            minIntervalMs: serverOptions.socialMinIntervalMs,
            rosterOnlyIds: worldConfig.privacy.rosterOnly,
          }),
          catalog: buildOrganicCatalog(),
        }
      : null;

  // Fail loudly at startup if persisted store files are malformed.
  await avatarStore.readAll();
  // Load the persisted town once at startup so a bad file logs loudly while falling back safely.
  await townStore.load();
  if (organicRuntime !== null) {
    await organicRuntime.personaStore.readAll();
    await organicRuntime.buildLogStore.readAll();
    await organicRuntime.ownershipStore.readAll();
    const initialSocialState = await organicRuntime.socialStore.readAll();
    if (
      settingsLoadedFromDisk &&
      initialSocialState.dailyCap !== initialSettings.social.dailyCap
    ) {
      await organicRuntime.socialStore.setDailyCap(initialSettings.social.dailyCap);
    }
  }

  let organicActionQueue: Promise<void> = Promise.resolve();
  const enqueueOrganicAction = <T>(task: () => Promise<T>): Promise<T> => {
    const run = organicActionQueue.then(task);
    organicActionQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  let settingsApplyQueue: Promise<void> = Promise.resolve();
  const enqueueSettingsApply = <T>(task: () => Promise<T>): Promise<T> => {
    const run = settingsApplyQueue.then(task);
    settingsApplyQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const resolvePresentRoomTypes = async (
    rosterIds: readonly string[],
  ): Promise<ReadonlySet<string>> => {
    const loadedTown = await townStore.load({ migrateWithBotIds: rosterIds });
    const activeTownSpec = loadedTown.spec ?? defaultTownSpec();
    return presentRoomTypesForSpec(activeTownSpec);
  };

  const providerFactoryOptions = {
    grokBotDataDir: worldConfig.grokBotDataDir,
    cacheDir: serverOptions.cacheDir,
    sessionsDir: serverOptions.sessionsDir,
    jobsDir,
    privacy: worldConfig.privacy,
    roles: worldConfig.roles,
    heartbeatMaxAgeMs: serverOptions.heartbeatMaxAgeMs,
    resolvePresentRoomTypes,
  };

  let providers: readonly FeedProvider[] =
    options.providers ??
    createProvidersFromConfig(
      buildEffectiveFeedProviders(worldConfig.feedProviders, currentSettings.providers),
      providerFactoryOptions,
    );
  let httpPushProviders: readonly HttpPushProvider[] = providers.filter(isHttpPushProvider);
  let providerGeneration = 0;

  const rebuildActiveProviders = (
    nextProvidersSettings: BotWorldSettings["providers"],
  ): void => {
    if (options.providers !== undefined) {
      providers = options.providers.filter((provider) =>
        isToggleableProviderType(provider.type) ? nextProvidersSettings[provider.type] : true,
      );
    } else {
      const existingHttpPushById = new Map<string, HttpPushProvider>(
        httpPushProviders.map((provider) => [provider.id, provider]),
      );
      const effectiveConfigs = buildEffectiveFeedProviders(
        worldConfig.feedProviders,
        nextProvidersSettings,
      );
      providers = createProvidersFromConfig(effectiveConfigs, providerFactoryOptions).map(
        (provider) =>
          provider.type === "http-push"
            ? (existingHttpPushById.get(provider.id) ?? provider)
            : provider,
      );
    }
    httpPushProviders = providers.filter(isHttpPushProvider);
    providerGeneration += 1;
  };

  let hasLoadedRoster = false;
  let snapshot: BaseWorldSnapshot = {
    generatedAt: Date.now(),
    feedStale: true,
    error: "Initial feed poll has not completed",
    bots: [],
    packages: [],
    usage: null,
    providers: [],
  };

  let stopped = false;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let inFlightPoll: Promise<void> | null = null;

  const pollProviderSafely = async (
    provider: FeedProvider,
    now: number,
  ): Promise<ProviderPollResult> => {
    try {
      return await provider.poll(now);
    } catch (error) {
      return {
        bots: [],
        rosterLoaded: false,
        health: {
          providerId: provider.id,
          type: provider.type,
          label: provider.label,
          ok: false,
          stale: true,
          botCount: 0,
          lastUpdatedAt: null,
          error: formatPollError(error),
        },
      };
    }
  };

  const pollOnce = async (): Promise<void> => {
    const generation = providerGeneration;
    const activeProviders = providers;
    const now = Date.now();
    if (activeProviders.length === 0) {
      if (generation !== providerGeneration) {
        return;
      }
      snapshot = {
        generatedAt: now,
        feedStale: false,
        error: null,
        bots: [],
        packages: [],
        usage: null,
        providers: [],
      };
      return;
    }
    const results = await Promise.all(
      activeProviders.map((provider) => pollProviderSafely(provider, now)),
    );
    if (generation !== providerGeneration) {
      return;
    }
    const merged = mergeProviderSnapshots(results, now);
    snapshot = {
      generatedAt: merged.generatedAt,
      feedStale: merged.feedStale,
      error: merged.error,
      bots: merged.bots,
      packages: merged.packages,
      usage: merged.usage,
      providers: merged.providers,
    };
    if (merged.rosterLoaded) {
      hasLoadedRoster = true;
    }
  };

  const scheduleNextPoll = (): void => {
    if (stopped) {
      return;
    }
    pollTimer = setTimeout(() => {
      pollTimer = null;
      if (stopped) {
        return;
      }
      const run = pollOnce().finally(() => {
        if (inFlightPoll === run) {
          inFlightPoll = null;
        }
        scheduleNextPoll();
      });
      inFlightPoll = run;
    }, serverOptions.pollMs);
  };

  const refreshSnapshotNow = async (): Promise<void> => {
    if (stopped) {
      return;
    }
    if (inFlightPoll !== null) {
      await inFlightPoll;
    }
    if (stopped) {
      return;
    }
    const run = pollOnce().finally(() => {
      if (inFlightPoll === run) {
        inFlightPoll = null;
      }
    });
    inFlightPoll = run;
    await run;
  };

  // Run the initial poll before accepting HTTP requests so /api/world is populated.
  await pollOnce();

  let allowedHosts: ReadonlySet<string> = new Set();

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const rawHost = req.headers.host;
    if (typeof rawHost !== "string" || !allowedHosts.has(rawHost.toLowerCase())) {
      sendJson(res, 403, { error: "Forbidden host" }, req.method === "HEAD");
      return;
    }

    const requestUrl = parseRequestUrl(req);
    const pathname = requestUrl?.pathname ?? "";

    if (pathname === "/api/world") {
      if (req.method !== "GET" && req.method !== "HEAD") {
        sendMethodNotAllowed(res, "GET, HEAD");
        return;
      }

      const storedAppearances = await avatarStore.readAll();
      sendJson(
        res,
        200,
        withAppearances(
          snapshot,
          storedAppearances,
          worldConfig.avatars,
          serverOptions.mode,
          townStore.getRevision(),
        ),
        req.method === "HEAD",
      );
      return;
    }

    if (pathname === SETTINGS_ROUTE_PATH) {
      if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "PATCH") {
        sendMethodNotAllowed(res, "GET, HEAD, PATCH");
        return;
      }

      if (req.method === "GET" || req.method === "HEAD") {
        const settings = await settingsStore.read();
        sendJson(res, 200, settings, req.method === "HEAD");
        return;
      }

      const bodyResult = await readJsonRequestBody(req, res, MAX_SETTINGS_BODY_BYTES);
      if (!bodyResult.ok) {
        return;
      }

      let validatedPatch: ReturnType<typeof parseBotWorldSettingsPatch>;
      try {
        validatedPatch = parseBotWorldSettingsPatch(bodyResult.value);
      } catch (error) {
        if (error instanceof SettingsValidationError) {
          sendJson(res, 400, { error: error.message }, false);
          return;
        }
        throw error;
      }

      const updated = await enqueueSettingsApply(async () => {
        const previous = currentSettings;
        const next = await settingsStore.patch(validatedPatch);
        currentSettings = next;

        if (validatedPatch.social !== undefined && organicRuntime !== null) {
          await organicRuntime.socialStore.setDailyCap(next.social.dailyCap);
        }

        const providersChanged =
          previous.providers.grok !== next.providers.grok ||
          previous.providers.orca !== next.providers.orca ||
          previous.providers.openbot !== next.providers.openbot ||
          previous.providers.hermes !== next.providers.hermes;

        if (
          providersChanged ||
          (validatedPatch.providers !== undefined && options.providers !== undefined)
        ) {
          rebuildActiveProviders(next.providers);
          await refreshSnapshotNow();
        }

        return next;
      });

      sendJson(res, 200, updated, false);
      return;
    }

    if (pathname === TOWN_ROUTE_PATH) {
      if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "PUT") {
        sendMethodNotAllowed(res, "GET, HEAD, PUT");
        return;
      }

      if (req.method === "GET" || req.method === "HEAD") {
        const town = await townStore.load();
        sendJson(res, 200, town, req.method === "HEAD");
        return;
      }

      const bodyResult = await readJsonRequestBody(req, res, MAX_TOWN_BODY_BYTES);
      if (!bodyResult.ok) {
        return;
      }

      const envelope = parseTownPutBody(bodyResult.value);
      if (!envelope.ok) {
        sendJson(res, 400, { error: envelope.error }, false);
        return;
      }

      try {
        const saved =
          envelope.request.kind === "reset"
            ? await townStore.reset()
            : await townStore.save(envelope.request.spec);
        if (envelope.request.kind === "reset" && organicRuntime !== null) {
          await organicRuntime.ownershipStore.reset();
        }
        await refreshSnapshotNow();
        sendJson(res, 200, { spec: saved, source: "saved", error: null }, false);
      } catch (error) {
        if (error instanceof TownSpecValidationError) {
          sendJson(res, 422, { error: error.message }, false);
          return;
        }
        throw error;
      }
      return;
    }

    if (pathname === PERSONAS_ROUTE_PATH) {
      if (req.method !== "GET" && req.method !== "HEAD") {
        sendMethodNotAllowed(res, "GET, HEAD");
        return;
      }

      if (organicRuntime === null) {
        sendJson(res, 200, {}, req.method === "HEAD");
        return;
      }

      const storedPersonas = await organicRuntime.personaStore.readAll();
      const visiblePersonas: Record<string, BotPersona> = {};
      const sortedIds = Array.from(storedPersonas.keys())
        .filter((botId) => !worldConfig.privacy.rosterOnly.has(botId))
        .sort((a, b) => a.localeCompare(b));
      for (const botId of sortedIds) {
        const persona = storedPersonas.get(botId);
        if (persona !== undefined) {
          visiblePersonas[botId] = persona;
        }
      }
      sendJson(res, 200, visiblePersonas, req.method === "HEAD");
      return;
    }

    const personaRoute = parseBotIdRoute(pathname, PERSONAS_ROUTE_PREFIX);
    if (personaRoute !== null) {
      if (organicRuntime === null) {
        sendOrganicOnlyError(res, req.method === "HEAD");
        return;
      }

      if (personaRoute.kind === "invalid") {
        sendJson(res, 400, { error: "Invalid bot id" }, req.method === "HEAD");
        return;
      }

      if (req.method !== "PUT") {
        sendMethodNotAllowed(res, "PUT");
        return;
      }

      if (!hasLoadedRoster) {
        sendJson(res, 503, { error: "Roster unavailable" }, false);
        return;
      }

      const rosterBot = snapshot.bots.find((bot) => bot.id === personaRoute.botId);
      if (rosterBot === undefined) {
        sendJson(res, 404, { error: "Unknown bot id" }, false);
        return;
      }

      if (rosterBot.rosterOnly) {
        sendJson(res, 403, { error: "Roster-only bots cannot set a persona" }, false);
        return;
      }

      const bodyResult = await readJsonRequestBody(req, res, MAX_PERSONA_BODY_BYTES);
      if (!bodyResult.ok) {
        return;
      }

      let validatedPersonaInput: ReturnType<typeof parsePersonaInput>;
      try {
        validatedPersonaInput = parsePersonaInput(bodyResult.value, "persona");
      } catch (error) {
        if (error instanceof PersonaValidationError) {
          sendJson(res, 400, { error: error.message }, false);
          return;
        }
        throw error;
      }

      const savedPersona = await organicRuntime.personaStore.set(
        personaRoute.botId,
        validatedPersonaInput,
      );
      sendJson(res, 200, savedPersona, false);
      return;
    }

    if (pathname === BUILD_LOG_ROUTE_PATH) {
      if (req.method !== "GET" && req.method !== "HEAD") {
        sendMethodNotAllowed(res, "GET, HEAD");
        return;
      }

      const limit = parsePositiveIntLimit(
        requestUrl?.searchParams.get("limit") ?? null,
        MAX_BUILD_LOG_ENTRIES,
      );
      if (limit === null) {
        sendJson(res, 400, { error: "Invalid limit parameter" }, req.method === "HEAD");
        return;
      }

      if (organicRuntime === null) {
        sendJson(res, 200, [], req.method === "HEAD");
        return;
      }

      const allEntries = await organicRuntime.buildLogStore.readAll();
      const visibleEntries = allEntries.filter(
        (entry) => !worldConfig.privacy.rosterOnly.has(entry.botId),
      );
      const boundedEntries =
        visibleEntries.length > limit
          ? visibleEntries.slice(visibleEntries.length - limit)
          : visibleEntries;
      sendJson(res, 200, boundedEntries, req.method === "HEAD");
      return;
    }

    if (pathname === ORGANIC_CATALOG_ROUTE_PATH) {
      if (organicRuntime === null) {
        sendOrganicOnlyError(res, req.method === "HEAD");
        return;
      }
      if (req.method !== "GET" && req.method !== "HEAD") {
        sendMethodNotAllowed(res, "GET, HEAD");
        return;
      }
      sendJson(res, 200, organicRuntime.catalog, req.method === "HEAD");
      return;
    }

    if (pathname === ORGANIC_SUMMARY_ROUTE_PATH) {
      if (organicRuntime === null) {
        sendOrganicOnlyError(res, req.method === "HEAD");
        return;
      }
      if (req.method !== "GET" && req.method !== "HEAD") {
        sendMethodNotAllowed(res, "GET, HEAD");
        return;
      }
      const rawLimit = requestUrl?.searchParams.get("limit") ?? null;
      const recentLogLimit =
        rawLimit === null
          ? DEFAULT_SUMMARY_BUILD_LOG_LIMIT
          : parsePositiveIntLimit(rawLimit, MAX_BUILD_LOG_ENTRIES);
      if (recentLogLimit === null) {
        sendJson(res, 400, { error: "Invalid limit parameter" }, req.method === "HEAD");
        return;
      }

      const [loadedTown, ownership, personas, buildLog] = await Promise.all([
        townStore.load(),
        organicRuntime.ownershipStore.readAll(),
        organicRuntime.personaStore.readAll(),
        organicRuntime.buildLogStore.readAll(),
      ]);
      const activeSpec = loadedTown.spec ?? BLANK_ORGANIC_TOWN_SPEC();
      sendJson(
        res,
        200,
        buildOrganicSummary({
          spec: activeSpec,
          townSource: loadedTown.source,
          revision: townStore.getRevision(),
          ownership,
          bots: snapshot.bots,
          personas,
          buildLog,
          rosterOnlyIds: worldConfig.privacy.rosterOnly,
          recentLogLimit,
        }),
        req.method === "HEAD",
      );
      return;
    }

    if (pathname === ORGANIC_ACTIONS_ROUTE_PATH) {
      if (organicRuntime === null) {
        sendOrganicOnlyError(res, false);
        return;
      }
      if (req.method !== "POST") {
        sendMethodNotAllowed(res, "POST");
        return;
      }
      if (!hasLoadedRoster) {
        sendJson(res, 503, { error: "Roster unavailable" }, false);
        return;
      }

      const bodyResult = await readJsonRequestBody(req, res, MAX_ORGANIC_ACTIONS_BODY_BYTES);
      if (!bodyResult.ok) {
        return;
      }

      let parsedRequest: ReturnType<typeof parseOrganicActionsRequest>;
      try {
        parsedRequest = parseOrganicActionsRequest(bodyResult.value);
      } catch (error) {
        if (error instanceof OrganicActionRequestError) {
          sendJson(res, 400, { error: error.message }, false);
          return;
        }
        throw error;
      }

      const { ownershipStore, personaStore, buildLogStore } = organicRuntime;
      const outcome = await enqueueOrganicAction(async () => {
        const loadedTown = await townStore.load();
        if (loadedTown.error !== null) {
          return {
            statusCode: 409,
            body: { error: "Cannot apply organic actions while town file has a load error" },
          } as const;
        }
        const currentSpec = loadedTown.spec ?? BLANK_ORGANIC_TOWN_SPEC();
        const currentOwnership = await ownershipStore.readAll();

        let applied: ReturnType<typeof applyOrganicActionsBatch>;
        try {
          applied = applyOrganicActionsBatch({
            request: parsedRequest,
            currentSpec,
            currentOwnership,
            rosterBots: snapshot.bots,
          });
        } catch (error) {
          if (error instanceof OrganicBotAccessError) {
            return { statusCode: error.statusCode, body: { error: error.message } } as const;
          }
          if (error instanceof OrganicOwnershipConflictError) {
            return {
              statusCode: 409,
              body: {
                error: error.message,
                ownerBotId: error.ownerBotId,
                ownerName: error.ownerName,
              },
            } as const;
          }
          if (error instanceof TownSpecValidationError) {
            return {
              statusCode: 422,
              body: {
                error: formatTownValidationError(error, error.message),
                code: error.code ?? null,
                detail: error.message,
              },
            } as const;
          }
          throw error;
        }

        const timestamp = Date.now();
        if (applied.townChanged) {
          await townStore.save(applied.validatedSpec);
          await ownershipStore.save(applied.nextOwnership);
        }
        const savedPersona =
          parsedRequest.persona !== undefined
            ? await personaStore.set(parsedRequest.botId, parsedRequest.persona, timestamp)
            : undefined;
        const savedAvatar =
          parsedRequest.avatar !== undefined
            ? await avatarStore.set(parsedRequest.botId, parsedRequest.avatar)
            : undefined;
        const revision = townStore.getRevision();
        const buildLogEntry = await buildLogStore.append({
          id: randomUUID(),
          timestamp,
          botId: parsedRequest.botId,
          action: applied.actionKind,
          summary: applied.actionSummary,
          reason: parsedRequest.reason,
          revision,
        });
        if (applied.townChanged) {
          await refreshSnapshotNow();
        }
        return {
          statusCode: 200,
          body: {
            ok: true,
            revision,
            dimensions: {
              cols: applied.validatedSpec.cols,
              rows: applied.validatedSpec.rows,
            },
            createdItemIds: applied.createdItemIds,
            createdRegionIds: applied.createdRegionIds,
            buildLogEntry,
            ...(savedPersona !== undefined ? { persona: savedPersona } : {}),
            ...(savedAvatar !== undefined ? { avatar: savedAvatar } : {}),
          },
        } as const;
      });

      sendJson(res, outcome.statusCode, outcome.body, false);
      return;
    }

    const collectRosterOnlyIds = (): ReadonlySet<string> => {
      const merged = new Set<string>(worldConfig.privacy.rosterOnly);
      for (const bot of snapshot.bots) {
        if (bot.rosterOnly) {
          merged.add(bot.id);
        }
      }
      return merged;
    };

    if (pathname === ORGANIC_SOCIAL_ROUTE_PATH) {
      if (organicRuntime === null) {
        sendOrganicOnlyError(res, req.method === "HEAD");
        return;
      }
      if (req.method !== "GET" && req.method !== "HEAD") {
        sendMethodNotAllowed(res, "GET, HEAD");
        return;
      }
      const rawLimit = requestUrl?.searchParams.get("limit") ?? null;
      const recentEncountersLimit =
        rawLimit === null
          ? DEFAULT_SOCIAL_ENCOUNTERS_LIMIT
          : parsePositiveIntLimit(rawLimit, MAX_SOCIAL_ENCOUNTERS);
      if (recentEncountersLimit === null) {
        sendJson(res, 400, { error: "Invalid limit parameter" }, req.method === "HEAD");
        return;
      }

      const rosterOnlyIds = collectRosterOnlyIds();
      const socialState = await organicRuntime.socialStore.readAll(rosterOnlyIds);
      sendJson(
        res,
        200,
        buildOrganicSocialOverview({
          state: socialState,
          rosterOnlyIds,
          recentEncountersLimit,
        }),
        req.method === "HEAD",
      );
      return;
    }

    if (pathname === ORGANIC_SOCIAL_CANDIDATES_ROUTE_PATH) {
      if (organicRuntime === null) {
        sendOrganicOnlyError(res, req.method === "HEAD");
        return;
      }
      if (req.method !== "GET" && req.method !== "HEAD") {
        sendMethodNotAllowed(res, "GET, HEAD");
        return;
      }

      const rosterOnlyIds = collectRosterOnlyIds();
      const [loadedTown, ownership, personas, socialState] = await Promise.all([
        townStore.load(),
        organicRuntime.ownershipStore.readAll(),
        organicRuntime.personaStore.readAll(),
        organicRuntime.socialStore.readAll(rosterOnlyIds),
      ]);
      const activeSpec = loadedTown.spec ?? BLANK_ORGANIC_TOWN_SPEC();
      sendJson(
        res,
        200,
        selectSocialCandidates({
          spec: activeSpec,
          ownership,
          bots: snapshot.bots,
          personas,
          socialState,
          rosterOnlyIds,
          hasLoadedRoster,
          minIntervalMs: serverOptions.socialMinIntervalMs,
        }),
        req.method === "HEAD",
      );
      return;
    }

    if (pathname === ORGANIC_SOCIAL_ENCOUNTERS_ROUTE_PATH) {
      if (organicRuntime === null) {
        sendOrganicOnlyError(res, false);
        return;
      }
      if (req.method !== "POST") {
        sendMethodNotAllowed(res, "POST");
        return;
      }
      if (!hasLoadedRoster) {
        sendJson(res, 503, { error: "Roster unavailable" }, false);
        return;
      }

      const bodyResult = await readJsonRequestBody(req, res, MAX_ORGANIC_SOCIAL_BODY_BYTES);
      if (!bodyResult.ok) {
        return;
      }

      let parsedRequest: ReturnType<typeof parseRecordSocialEncounterRequest>;
      try {
        parsedRequest = parseRecordSocialEncounterRequest(bodyResult.value);
      } catch (error) {
        if (error instanceof OrganicSocialRequestError) {
          sendJson(res, 400, { error: error.message }, false);
          return;
        }
        throw error;
      }

      const { socialStore } = organicRuntime;
      const outcome = await enqueueOrganicAction(async () => {
        try {
          const result = await recordOrganicSocialEncounter({
            request: parsedRequest,
            socialStore,
            rosterBots: snapshot.bots,
            rosterOnlyIds: worldConfig.privacy.rosterOnly,
          });
          return { statusCode: 200, body: result } as const;
        } catch (error) {
          if (error instanceof OrganicBotAccessError) {
            return { statusCode: error.statusCode, body: { error: error.message } } as const;
          }
          if (error instanceof SocialRosterOnlyError) {
            return { statusCode: 403, body: { error: error.message } } as const;
          }
          if (
            error instanceof OrganicSocialRequestError ||
            error instanceof SocialValidationError
          ) {
            return { statusCode: 400, body: { error: error.message } } as const;
          }
          if (error instanceof SocialDailyCapError) {
            return {
              statusCode: 429,
              body: {
                error: error.message,
                dateKey: error.dateKey,
                dailyCap: error.dailyCap,
                usedToday: error.count,
                remainingToday: 0,
              },
            } as const;
          }
          if (error instanceof SocialMinIntervalError) {
            return {
              statusCode: 429,
              body: {
                error: error.message,
                lastEncounterAt: error.lastEncounterAt,
                minIntervalMs: error.minIntervalMs,
                retryAfterMs: error.retryAfterMs,
              },
            } as const;
          }
          throw error;
        }
      });

      sendJson(res, outcome.statusCode, outcome.body, false);
      return;
    }

    if (pathname === PROVIDER_PUSH_ROUTE_PATH) {
      if (req.method !== "POST") {
        sendMethodNotAllowed(res, "POST");
        return;
      }

      if (httpPushProviders.length === 0) {
        sendJson(res, 404, { error: "No http-push provider configured" }, false);
        return;
      }

      const authHeader =
        typeof req.headers.authorization === "string" ? req.headers.authorization : undefined;

      if (httpPushProviders.length === 1) {
        const onlyProvider = httpPushProviders[0];
        if (onlyProvider !== undefined) {
          const authResult = onlyProvider.authorize(authHeader);
          if (!authResult.ok) {
            sendJson(res, authResult.statusCode, { error: authResult.error }, false);
            return;
          }
        }
      }

      const bodyResult = await readJsonRequestBody(req, res, MAX_PROVIDER_PUSH_BODY_BYTES);
      if (!bodyResult.ok) {
        return;
      }

      if (!isRecord(bodyResult.value)) {
        sendJson(res, 400, { error: "Invalid push payload: expected JSON object" }, false);
        return;
      }

      let targetProvider: HttpPushProvider | undefined;
      const rawProviderId = bodyResult.value.provider;
      if (rawProviderId !== undefined) {
        if (typeof rawProviderId !== "string" || !isValidProviderId(rawProviderId)) {
          sendJson(
            res,
            400,
            { error: "Invalid push payload.provider: expected valid provider id" },
            false,
          );
          return;
        }
        targetProvider = httpPushProviders.find((provider) => provider.id === rawProviderId);
        if (targetProvider === undefined) {
          sendJson(res, 404, { error: `Unknown http-push provider "${rawProviderId}"` }, false);
          return;
        }
      } else if (httpPushProviders.length === 1) {
        targetProvider = httpPushProviders[0];
      } else {
        sendJson(
          res,
          400,
          { error: 'Multiple http-push providers configured; specify "provider" id' },
          false,
        );
        return;
      }

      if (targetProvider === undefined) {
        sendJson(res, 404, { error: "No http-push provider configured" }, false);
        return;
      }

      if (httpPushProviders.length > 1) {
        const authResult = targetProvider.authorize(authHeader);
        if (!authResult.ok) {
          sendJson(res, authResult.statusCode, { error: authResult.error }, false);
          return;
        }
      }

      let ingestResult: ReturnType<HttpPushProvider["ingest"]>;
      try {
        ingestResult = targetProvider.ingest(bodyResult.value, Date.now());
      } catch (error) {
        if (error instanceof HttpPushValidationError) {
          sendJson(res, 400, { error: error.message }, false);
          return;
        }
        throw error;
      }

      await refreshSnapshotNow();
      sendJson(res, 200, { ok: true, count: ingestResult.count }, false);
      return;
    }

    const avatarRoute = parseBotIdRoute(pathname, AVATARS_ROUTE_PREFIX);
    if (avatarRoute !== null) {
      if (avatarRoute.kind === "invalid") {
        sendJson(res, 400, { error: "Invalid bot id" }, req.method === "HEAD");
        return;
      }

      if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "PUT") {
        sendMethodNotAllowed(res, "GET, HEAD, PUT");
        return;
      }

      if (!hasLoadedRoster) {
        sendJson(res, 503, { error: "Roster unavailable" }, req.method === "HEAD");
        return;
      }

      if (!snapshot.bots.some((bot) => bot.id === avatarRoute.botId)) {
        sendJson(res, 404, { error: "Unknown bot id" }, req.method === "HEAD");
        return;
      }

      if (req.method === "GET" || req.method === "HEAD") {
        const appearance = await avatarStore.get(avatarRoute.botId);
        sendJson(res, 200, appearance, req.method === "HEAD");
        return;
      }

      const bodyResult = await readJsonRequestBody(req, res, MAX_AVATAR_BODY_BYTES);
      if (!bodyResult.ok) {
        return;
      }

      let validated: AvatarAppearance;
      try {
        validated = parseAvatarAppearance(bodyResult.value, "appearance");
      } catch (error) {
        if (error instanceof AvatarValidationError) {
          sendJson(res, 400, { error: error.message }, false);
          return;
        }
        throw error;
      }

      const saved = await avatarStore.set(avatarRoute.botId, validated);
      sendJson(res, 200, saved, false);
      return;
    }

    if (pathname === "/api" || pathname.startsWith("/api/")) {
      sendJson(res, 404, { error: "Not found" }, req.method === "HEAD");
      return;
    }

    if (staticHandler === null) {
      sendJson(res, 404, { error: "Not found" }, req.method === "HEAD");
      return;
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      sendMethodNotAllowed(res, "GET, HEAD");
      return;
    }

    const headOnly = req.method === "HEAD";
    const staticResult = await staticHandler.resolveRequest(req.url ?? "/", headOnly);
    switch (staticResult.kind) {
      case "file":
        res.writeHead(200, {
          "Content-Type": staticResult.contentType,
          "Content-Length": staticResult.contentLength,
          "Cache-Control": "no-cache",
          "X-Content-Type-Options": "nosniff",
        });
        if (headOnly || staticResult.body === null) {
          res.end();
          return;
        }
        res.end(staticResult.body);
        return;
      case "bad-request":
        sendJson(res, 400, { error: "Bad request" }, headOnly);
        return;
      case "forbidden":
        sendJson(res, 403, { error: "Forbidden" }, headOnly);
        return;
      case "not-found":
        sendJson(res, 404, { error: "Not found" }, headOnly);
        return;
      default: {
        const unreachable: never = staticResult;
        return unreachable;
      }
    }
  };

  const server = createServer((req, res) => {
    handleRequest(req, res).catch((error: unknown) => {
      if (res.headersSent || res.writableEnded) {
        return;
      }
      if (error instanceof RequestBodyTooLargeError) {
        sendJson(res, 413, { error: error.message }, false);
        return;
      }
      process.stderr.write(`Bot World request error: ${formatPollError(error)}\n`);
      sendJson(res, 500, { error: "Internal server error" }, req.method === "HEAD");
    });
  });

  const address = await bindServer(
    server,
    serverOptions.host,
    serverOptions.port,
    serverOptions.fallbackToFreePort,
    reservedFallbackPorts,
    (boundPort) => {
      allowedHosts = buildAllowedHosts(boundPort);
    },
  );

  scheduleNextPoll();

  let stopPromise: Promise<void> | null = null;
  const stop = (): Promise<void> => {
    if (stopPromise !== null) {
      return stopPromise;
    }
    stopped = true;
    if (pollTimer !== null) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    stopPromise = (async () => {
      await Promise.all([closeHttpServer(server), inFlightPoll ?? Promise.resolve()]);
    })();
    return stopPromise;
  };

  return {
    host: address.address,
    port: address.port,
    url: `http://${address.address}:${address.port}`,
    stop,
  };
}

function parseCliArgs(argv: readonly string[]): StartServerOptions {
  let mode: WorldMode | undefined;
  let port: number | undefined;
  let staticDir: string | undefined;
  let configFile: string | undefined;
  let localConfigFile: string | undefined;
  let reservedFallbackPorts: number[] | undefined;
  let fallbackToFreePort = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--organic") {
      mode = "organic";
    } else if (arg === "--static") {
      const value = argv[i + 1];
      if (value === undefined || value.trim().length === 0) {
        throw new Error("Missing value for --static");
      }
      staticDir = resolve(value);
      i += 1;
    } else if (arg === "--config") {
      const value = argv[i + 1];
      if (value === undefined || value.trim().length === 0) {
        throw new Error("Missing value for --config");
      }
      configFile = resolve(value);
      i += 1;
    } else if (arg === "--local-config") {
      const value = argv[i + 1];
      if (value === undefined || value.trim().length === 0) {
        throw new Error("Missing value for --local-config");
      }
      localConfigFile = resolve(value);
      i += 1;
    } else if (arg === "--reserved-ports") {
      const value = argv[i + 1];
      if (value === undefined) {
        throw new Error("Missing value for --reserved-ports");
      }
      reservedFallbackPorts = Array.from(parseReservedPortsList(value, "--reserved-ports"));
      i += 1;
    } else if (arg === "--port") {
      const value = argv[i + 1];
      if (value === undefined || !/^\d+$/.test(value)) {
        throw new Error("Invalid value for --port: expected integer 0..65535");
      }
      port = Number(value);
      i += 1;
    } else if (arg === "--fallback") {
      fallbackToFreePort = true;
    } else {
      throw new Error(`Unknown server argument: ${arg ?? ""}`);
    }
  }

  return {
    ...(mode !== undefined ? { mode } : {}),
    ...(port !== undefined ? { port } : {}),
    ...(staticDir !== undefined ? { staticDir } : {}),
    ...(configFile !== undefined ? { configFile } : {}),
    ...(localConfigFile !== undefined ? { localConfigFile } : {}),
    ...(reservedFallbackPorts !== undefined ? { reservedFallbackPorts } : {}),
    ...(fallbackToFreePort ? { fallbackToFreePort: true } : {}),
  };
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) {
    return false;
  }
  return resolve(entry) === fileURLToPath(import.meta.url);
}

if (isMainModule()) {
  let cliOptions: StartServerOptions;
  try {
    cliOptions = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`Failed to start Bot World server: ${formatPollError(error)}\n`);
    process.exitCode = 1;
    cliOptions = {};
  }

  if (process.exitCode !== 1) {
    startServer(cliOptions)
      .then((running) => {
        if (cliOptions.staticDir !== undefined) {
          if (cliOptions.port !== undefined && running.port !== cliOptions.port) {
            process.stdout.write(
              `Port ${cliOptions.port} is busy; Bot World listening on ${running.url}\n`,
            );
          } else {
            process.stdout.write(`Bot World listening on ${running.url}\n`);
          }
        } else {
          process.stdout.write(`Bot World feed server listening on ${running.url}\n`);
        }
        const shutdown = (): void => {
          running.stop().finally(() => {
            process.exit(0);
          });
        };
        process.once("SIGINT", shutdown);
        process.once("SIGTERM", shutdown);
      })
      .catch((error: unknown) => {
        process.stderr.write(`Failed to start Bot World server: ${formatPollError(error)}\n`);
        process.exitCode = 1;
      });
  }
}
