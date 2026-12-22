import { join } from "node:path";
import type { StateRoles } from "../state/model.ts";
import { DEFAULT_SESSIONS_DIR, sessionsDirForDataDir } from "./heartbeat.ts";
import { DEFAULT_PERSISTENCE_DIR, persistenceDirForDataDir } from "./persistence.ts";
import type { FeedProvider, FeedProviderConfig } from "./provider.ts";
import { createGrokProvider } from "./providers/grokProvider.ts";
import { createHermesProvider } from "./providers/hermesProvider.ts";
import { createHttpPushProvider } from "./providers/httpPushProvider.ts";
import { createOpenbotProvider } from "./providers/openbotProvider.ts";
import { createOrcaProvider } from "./providers/orcaProvider.ts";
import type { PrivacyPolicy } from "./types.ts";

interface CreateProvidersFromConfigOptions {
  readonly grokBotDataDir?: string | null;
  readonly cacheDir?: string | null;
  readonly sessionsDir?: string | null;
  readonly jobsDir?: string;
  readonly privacy?: PrivacyPolicy;
  readonly roles?: StateRoles;
  readonly heartbeatMaxAgeMs?: number;
  readonly resolvePresentRoomTypes?: (
    rosterIds: readonly string[],
  ) => Promise<ReadonlySet<string> | undefined> | ReadonlySet<string> | undefined;
}

/**
 * Resolves every enabled `FeedProviderConfig` entry into its concrete
 * `FeedProvider` implementation (`grok`, `orca`, `openbot`, `hermes`, `http-push`).
 */
export function createProvidersFromConfig(
  feedProviders: readonly FeedProviderConfig[],
  options: CreateProvidersFromConfigOptions = {},
): FeedProvider[] {
  return feedProviders
    .filter((entry) => entry.enabled)
    .map((entry): FeedProvider => {
      switch (entry.type) {
        case "grok": {
          const cacheDir =
            entry.dataDir !== undefined
              ? persistenceDirForDataDir(entry.dataDir)
              : (options.cacheDir ??
                (options.grokBotDataDir !== undefined && options.grokBotDataDir !== null
                  ? persistenceDirForDataDir(options.grokBotDataDir)
                  : DEFAULT_PERSISTENCE_DIR));
          const sessionsDir =
            entry.dataDir !== undefined
              ? sessionsDirForDataDir(entry.dataDir)
              : (options.sessionsDir ??
                (options.grokBotDataDir !== undefined && options.grokBotDataDir !== null
                  ? sessionsDirForDataDir(options.grokBotDataDir)
                  : DEFAULT_SESSIONS_DIR));
          return createGrokProvider({
            id: entry.id,
            label: entry.label,
            cacheDir,
            sessionsDir,
            ...(options.jobsDir !== undefined ? { jobsDir: options.jobsDir } : {}),
            ...(options.privacy !== undefined ? { privacy: options.privacy } : {}),
            ...(options.roles !== undefined ? { roles: options.roles } : {}),
            ...(options.heartbeatMaxAgeMs !== undefined
              ? { heartbeatMaxAgeMs: options.heartbeatMaxAgeMs }
              : {}),
            ...(options.resolvePresentRoomTypes !== undefined
              ? { resolvePresentRoomTypes: options.resolvePresentRoomTypes }
              : {}),
          });
        }
        case "orca":
          return createOrcaProvider({
            id: entry.id,
            label: entry.label,
            ...(entry.dataDir !== undefined
              ? { botsDir: join(entry.dataDir, "bots"), dataDir: entry.dataDir }
              : {}),
          });
        case "openbot":
          return createOpenbotProvider({
            id: entry.id,
            label: entry.label,
            ...(entry.dataDir !== undefined ? { dataDir: entry.dataDir } : {}),
            ...(options.heartbeatMaxAgeMs !== undefined
              ? { heartbeatMaxAgeMs: options.heartbeatMaxAgeMs }
              : {}),
          });
        case "hermes":
          return createHermesProvider({
            id: entry.id,
            label: entry.label,
            ...(entry.dataDir !== undefined ? { dataDir: entry.dataDir } : {}),
          });
        case "http-push":
          return createHttpPushProvider({
            id: entry.id,
            label: entry.label,
            ...(entry.tokenEnv !== undefined ? { tokenEnv: entry.tokenEnv } : {}),
            ...(entry.ttlMs !== undefined ? { ttlMs: entry.ttlMs } : {}),
          });
        default: {
          const unreachable: never = entry.type;
          throw new Error(`Unsupported feed provider type: ${String(unreachable)}`);
        }
      }
    });
}
