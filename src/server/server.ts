import { Buffer } from "node:buffer";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { clearTimeout, setTimeout } from "node:timers";
import { URL, fileURLToPath } from "node:url";
import { readActivity } from "../feed/activity.ts";
import {
  DEFAULT_HEARTBEAT_MAX_AGE_MS,
  DEFAULT_SESSIONS_DIR,
  readAppHeartbeat,
  sessionsDirForDataDir,
} from "../feed/heartbeat.ts";
import { readLiveJobs } from "../feed/jobs.ts";
import {
  DEFAULT_PERSISTENCE_DIR,
  createFeedSliceCache,
  isErrnoWithCode,
  persistenceDirForDataDir,
} from "../feed/persistence.ts";
import { readRoster } from "../feed/roster.ts";
import { readWeeklyUsage } from "../feed/usage.ts";
import type { PrivacyPolicy, RosterBot } from "../feed/types.ts";
import { resolveJobsDir } from "../jobs/registry.ts";
import {
  DEFAULT_STATE_THRESHOLDS,
  computePackages,
  computeStates,
  type BotActivityKind,
  type BotPeer,
  type BotState,
  type BotStateKind,
  type WorldPackage,
  type WorldUsage,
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
import {
  DEFAULT_FREEFORM_TOWN_SPEC,
  TownSpecValidationError,
  isFreeformTownSpec,
  type FreeformTownSpec,
  type TownSpec,
} from "../world/townSpec.ts";
import { DEFAULT_AVATARS_FILE, createAvatarStore } from "./avatarStore.ts";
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
import { createStaticFileHandler, type StaticFileHandler } from "./staticFiles.ts";
import { DEFAULT_TOWN_FILE, createTownStore } from "./townStore.ts";

const DEFAULT_SERVER_HOST = "127.0.0.1";
const DEFAULT_SERVER_PORT = 4310;
export const DEFAULT_FALLBACK_PREFERRED_PORT = 4320;
const VITE_DEV_PORT = 4311;
const DEFAULT_POLL_MS = 5000;
const AVATARS_ROUTE_PREFIX = "/api/avatars/";
const TOWN_ROUTE_PATH = "/api/town";
const MAX_AVATAR_BODY_BYTES = 8 * 1024;
const MAX_TOWN_BODY_BYTES = 256 * 1024;
const MAX_FALLBACK_BIND_ATTEMPTS = 16;

const DEFAULT_RESERVED_FALLBACK_PORTS: ReadonlySet<number> = new Set([
  DEFAULT_SERVER_PORT,
  VITE_DEV_PORT,
]);

export interface StartServerOptions {
  readonly port?: number;
  readonly host?: string;
  readonly cacheDir?: string;
  readonly sessionsDir?: string;
  readonly jobsDir?: string;
  readonly avatarsFile?: string;
  readonly townFile?: string;
  readonly configFile?: string;
  readonly localConfigFile?: string;
  readonly reservedFallbackPorts?: readonly number[];
  readonly staticDir?: string;
  readonly fallbackToFreePort?: boolean;
  readonly heartbeatMaxAgeMs?: number;
  readonly pollMs?: number;
}

export interface WorldBotAvatar {
  readonly color: string | null;
  readonly shape: string | null;
  readonly version: number | string | null;
  readonly photoKey: string | null;
}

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
}

export interface WorldSnapshot {
  readonly generatedAt: number;
  readonly feedStale: boolean;
  readonly error: string | null;
  readonly bots: readonly WorldBot[];
  readonly packages: readonly WorldPackage[];
  /** Safe account-level weekly usage numbers, or `null` when missing, invalid, or stale. */
  readonly usage?: WorldUsage | null;
}

type BaseWorldBot = Omit<WorldBot, "appearance">;

interface BaseWorldSnapshot extends Omit<WorldSnapshot, "bots" | "usage"> {
  readonly bots: readonly BaseWorldBot[];
  readonly usage: WorldUsage | null;
}

export interface RunningServer {
  readonly host: string;
  readonly port: number;
  readonly url: string;
  readonly stop: () => Promise<void>;
}

function validateOptions(options: StartServerOptions): {
  readonly host: string;
  readonly port: number;
  readonly cacheDir: string | null;
  readonly sessionsDir: string | null;
  readonly jobsDir: string | null;
  readonly avatarsFile: string;
  readonly townFile: string;
  readonly configFile: string;
  readonly localConfigFile: string | null;
  readonly reservedFallbackPorts: ReadonlySet<number> | null;
  readonly staticDir: string | null;
  readonly fallbackToFreePort: boolean;
  readonly heartbeatMaxAgeMs: number;
  readonly pollMs: number;
} {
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

  return {
    host,
    port,
    cacheDir: options.cacheDir ?? null,
    sessionsDir: options.sessionsDir ?? null,
    jobsDir: options.jobsDir ?? null,
    avatarsFile: options.avatarsFile ?? DEFAULT_AVATARS_FILE,
    townFile: options.townFile ?? DEFAULT_TOWN_FILE,
    configFile: options.configFile ?? DEFAULT_CONFIG_FILE,
    localConfigFile: options.localConfigFile ?? null,
    reservedFallbackPorts,
    staticDir: options.staticDir ?? null,
    fallbackToFreePort,
    heartbeatMaxAgeMs,
    pollMs,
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

function joinWorldBots(
  roster: readonly RosterBot[],
  states: readonly BotState[],
  privacy: PrivacyPolicy,
): BaseWorldBot[] {
  const rosterById = new Map<string, RosterBot>();
  for (const bot of roster) {
    rosterById.set(bot.id, bot);
  }

  return states.map((botState) => {
    const rosterBot = rosterById.get(botState.id);
    return {
      id: botState.id,
      name: botState.name,
      avatar: {
        color: rosterBot?.avatarColor ?? null,
        shape: rosterBot?.avatarShape ?? null,
        version: rosterBot?.avatarVersion ?? null,
        photoKey: rosterBot?.avatarPhotoKey ?? null,
      },
      state: botState.state,
      since: botState.since,
      lastActivityAt: rosterBot?.lastActivityAt ?? null,
      peers: botState.peers,
      activity: botState.activity,
      activitySince: botState.activitySince,
      rosterOnly: privacy.rosterOnly.has(botState.id),
    };
  });
}

function formatPollError(error: unknown): string {
  if (error instanceof Error) {
    return error.message.length > 0 ? error.message : error.name;
  }
  return "Feed poll failed";
}

function buildAllowedHosts(port: number): ReadonlySet<string> {
  return new Set([
    `127.0.0.1:${port}`,
    `localhost:${port}`,
    `127.0.0.1:${VITE_DEV_PORT}`,
    `localhost:${VITE_DEV_PORT}`,
  ]);
}

function getRequestPathname(req: IncomingMessage): string {
  try {
    return new URL(req.url ?? "/", `http://${DEFAULT_SERVER_HOST}`).pathname;
  } catch {
    return "";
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

function parseAvatarRouteBotId(
  pathname: string,
): { readonly kind: "ok"; readonly botId: string } | { readonly kind: "invalid" } | null {
  if (!pathname.startsWith(AVATARS_ROUTE_PREFIX)) {
    return null;
  }
  const rawSegment = pathname.slice(AVATARS_ROUTE_PREFIX.length);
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
  };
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
 * `GET`/`PUT /api/avatars/:botId`, and `GET`/`PUT /api/town`, and optionally
 * serving static UI files with SPA fallback from `staticDir`.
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
  const cacheDir =
    serverOptions.cacheDir ??
    (worldConfig.grokBotDataDir !== null
      ? persistenceDirForDataDir(worldConfig.grokBotDataDir)
      : DEFAULT_PERSISTENCE_DIR);
  const sessionsDir =
    serverOptions.sessionsDir ??
    (worldConfig.grokBotDataDir !== null
      ? sessionsDirForDataDir(worldConfig.grokBotDataDir)
      : DEFAULT_SESSIONS_DIR);
  const jobsDir = serverOptions.jobsDir ?? resolveJobsDir();
  const staticHandler: StaticFileHandler | null =
    serverOptions.staticDir !== null ? await createStaticFileHandler(serverOptions.staticDir) : null;
  const avatarStore = createAvatarStore(serverOptions.avatarsFile, worldConfig.avatars);
  const townStore = createTownStore(serverOptions.townFile);

  // Fail loudly at startup if the persisted avatars file is malformed.
  await avatarStore.readAll();
  // Load the persisted town once at startup so a bad file logs loudly while falling back safely.
  await townStore.load();

  const sliceCache = createFeedSliceCache();

  let hasGoodSnapshot = false;
  let hasLoadedRoster = false;
  let snapshot: BaseWorldSnapshot = {
    generatedAt: Date.now(),
    feedStale: true,
    error: "Initial feed poll has not completed",
    bots: [],
    packages: [],
    usage: null,
  };

  let stopped = false;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let inFlightPoll: Promise<void> | null = null;

  const readWorldData = async (
    roster: readonly RosterBot[],
    now: number,
  ): Promise<{
    readonly bots: BaseWorldBot[];
    readonly packages: WorldPackage[];
    readonly usage: WorldUsage | null;
  }> => {
    const ids = roster.map((bot) => bot.id);
    const loadedTown = await townStore.load({ migrateWithBotIds: ids });
    const activeTownSpec = loadedTown.spec ?? DEFAULT_FREEFORM_TOWN_SPEC();
    const presentRoomTypes = presentRoomTypesForSpec(activeTownSpec);
    const [activity, usage, liveJobs] = await Promise.all([
      readActivity(cacheDir, ids, sliceCache, worldConfig.privacy),
      presentRoomTypes.has("usage-vault")
        ? readWeeklyUsage(cacheDir, now, sliceCache)
        : Promise.resolve(null),
      readLiveJobs(jobsDir, roster, worldConfig.privacy, { now }),
    ]);
    const states = computeStates(
      roster,
      activity,
      now,
      DEFAULT_STATE_THRESHOLDS,
      {
        privacy: worldConfig.privacy,
        roles: worldConfig.roles,
        presentRoomTypes,
      },
      liveJobs,
    );
    const packages = presentRoomTypes.has("post-office")
      ? computePackages(
          roster,
          activity,
          now,
          DEFAULT_STATE_THRESHOLDS,
          worldConfig.privacy,
        )
      : [];
    return {
      bots: joinWorldBots(roster, states, worldConfig.privacy),
      packages,
      usage,
    };
  };

  const pollOnce = async (): Promise<void> => {
    try {
      const now = Date.now();
      const heartbeat = await readAppHeartbeat(
        sessionsDir,
        now,
        serverOptions.heartbeatMaxAgeMs,
      );

      if (!heartbeat.fresh) {
        if (hasGoodSnapshot || snapshot.bots.length > 0) {
          snapshot = {
            generatedAt: snapshot.generatedAt,
            feedStale: true,
            error: heartbeat.reason,
            bots: snapshot.bots,
            packages: snapshot.packages,
            usage: snapshot.usage,
          };
          return;
        }
        const roster = await readRoster(cacheDir, sliceCache);
        const { bots, packages, usage } = await readWorldData(roster, now);
        snapshot = {
          generatedAt: heartbeat.heartbeatAtMs ?? snapshot.generatedAt,
          feedStale: true,
          error: heartbeat.reason,
          bots,
          packages,
          usage,
        };
        hasLoadedRoster = true;
        return;
      }

      const roster = await readRoster(cacheDir, sliceCache);
      const { bots, packages, usage } = await readWorldData(roster, now);
      snapshot = {
        generatedAt: now,
        feedStale: false,
        error: null,
        bots,
        packages,
        usage,
      };
      hasGoodSnapshot = true;
      hasLoadedRoster = true;
    } catch (error) {
      snapshot = {
        generatedAt: hasGoodSnapshot ? snapshot.generatedAt : Date.now(),
        feedStale: true,
        error: formatPollError(error),
        bots: snapshot.bots,
        packages: snapshot.packages,
        usage: null,
      };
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

    const pathname = getRequestPathname(req);

    if (pathname === "/api/world") {
      if (req.method !== "GET" && req.method !== "HEAD") {
        sendMethodNotAllowed(res, "GET, HEAD");
        return;
      }

      const storedAppearances = await avatarStore.readAll();
      sendJson(
        res,
        200,
        withAppearances(snapshot, storedAppearances, worldConfig.avatars),
        req.method === "HEAD",
      );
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

    const avatarRoute = parseAvatarRouteBotId(pathname);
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
  let port: number | undefined;
  let staticDir: string | undefined;
  let configFile: string | undefined;
  let localConfigFile: string | undefined;
  let reservedFallbackPorts: number[] | undefined;
  let fallbackToFreePort = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--static") {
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
