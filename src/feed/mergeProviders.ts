import type { WorldPackage, WorldUsage } from "../state/model.ts";
import type {
  ProviderBotSnapshot,
  ProviderHealth,
  ProviderPollResult,
} from "./provider.ts";

const MAX_MERGED_PACKAGES = 20;

interface MergedProviderSnapshot {
  readonly generatedAt: number;
  readonly feedStale: boolean;
  readonly error: string | null;
  readonly bots: readonly ProviderBotSnapshot[];
  readonly packages: readonly WorldPackage[];
  readonly usage: WorldUsage | null;
  readonly providers: readonly ProviderHealth[];
  readonly rosterLoaded: boolean;
}

function isProviderHealthy(health: ProviderHealth): boolean {
  return health.ok && !health.stale;
}

function computeMergedError(results: readonly ProviderPollResult[]): string {
  if (results.length === 0) {
    return "No enabled feed providers";
  }
  if (results.length === 1) {
    const only = results[0];
    return only?.health.error ?? "Feed provider stale";
  }
  const details: string[] = [];
  for (const result of results) {
    if (!isProviderHealthy(result.health) && result.health.error !== undefined) {
      details.push(`${result.health.label}: ${result.health.error}`);
    }
  }
  return details.length > 0 ? details.join("; ") : "All feed providers are stale";
}

function computeMergedGeneratedAt(
  results: readonly ProviderPollResult[],
  hasHealthyProvider: boolean,
  now: number,
): number {
  let latest: number | null = null;
  for (const result of results) {
    if (hasHealthyProvider && !isProviderHealthy(result.health)) {
      continue;
    }
    const candidate = result.generatedAt ?? result.health.lastUpdatedAt;
    if (candidate !== null && (latest === null || candidate > latest)) {
      latest = candidate;
    }
  }
  return latest ?? now;
}

/**
 * Merges poll results from all enabled feed providers into a single world snapshot:
 * - Preserves deterministic provider order and deduplicates bots by `bot.id`.
 * - Collects per-provider `ProviderHealth` entries.
 * - Marks top-level `feedStale` true only when zero enabled providers are healthy,
 *   so one stale or missing provider never blanks out healthy sibling providers.
 */
export function mergeProviderSnapshots(
  results: readonly ProviderPollResult[],
  now: number = Date.now(),
): MergedProviderSnapshot {
  const providers: ProviderHealth[] = [];
  const bots: ProviderBotSnapshot[] = [];
  const seenBotIds = new Set<string>();
  const packages: WorldPackage[] = [];
  const seenPackageIds = new Set<string>();
  let usage: WorldUsage | null = null;
  let rosterLoaded = false;
  let hasHealthyProvider = false;

  for (const result of results) {
    providers.push(result.health);
    if (isProviderHealthy(result.health)) {
      hasHealthyProvider = true;
    }
    if (result.rosterLoaded ?? (result.health.ok || result.bots.length > 0)) {
      rosterLoaded = true;
    }
    if (usage === null && result.usage !== undefined && result.usage !== null) {
      usage = result.usage;
    }

    for (const bot of result.bots) {
      if (seenBotIds.has(bot.id)) {
        continue;
      }
      seenBotIds.add(bot.id);
      bots.push({
        ...bot,
        provider: bot.provider ?? result.health.providerId,
        providerLabel: bot.providerLabel ?? result.health.label,
      });
    }

    if (result.packages !== undefined) {
      for (const pkg of result.packages) {
        if (seenPackageIds.has(pkg.id)) {
          continue;
        }
        seenPackageIds.add(pkg.id);
        packages.push(pkg);
      }
    }
  }

  packages.sort((a, b) => a.receivedAt - b.receivedAt || a.id.localeCompare(b.id));
  const boundedPackages =
    packages.length > MAX_MERGED_PACKAGES
      ? packages.slice(-MAX_MERGED_PACKAGES)
      : packages;

  const feedStale = !hasHealthyProvider;
  const error = feedStale ? computeMergedError(results) : null;
  const generatedAt = computeMergedGeneratedAt(results, hasHealthyProvider, now);

  return {
    generatedAt,
    feedStale,
    error,
    bots,
    packages: boundedPackages,
    usage,
    providers,
    rosterLoaded,
  };
}
