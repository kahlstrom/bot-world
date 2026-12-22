import { DatabaseSync } from "node:sqlite";
import { expect } from "vitest";
import type { ProviderPollResult } from "../../src/feed/provider.ts";
import { createTempDirTracker } from "./feedFixtures.ts";

export interface SqliteProviderTestEnv {
  readonly makeTempDir: () => Promise<string>;
  readonly openDb: (dbPath: string) => DatabaseSync;
  readonly cleanup: () => Promise<void>;
}

/** Creates tracked temp directories and SQLite writers that close cleanly on teardown. */
export function createSqliteProviderTestEnv(prefix: string): SqliteProviderTestEnv {
  const { makeTempDir, cleanup: cleanupTempDirs } = createTempDirTracker(prefix);
  const openDbs: DatabaseSync[] = [];

  return {
    makeTempDir,
    openDb(dbPath: string): DatabaseSync {
      const db = new DatabaseSync(dbPath);
      openDbs.push(db);
      return db;
    },
    async cleanup(): Promise<void> {
      while (openDbs.length > 0) {
        const db = openDbs.pop();
        if (db !== undefined && db.isOpen) {
          db.close();
        }
      }
      await cleanupTempDirs();
    },
  };
}

/** Asserts that a provider poll result is healthy, not stale, and reports the expected bot count. */
export function expectHealthyPoll(
  result: ProviderPollResult,
  expectedBotCount: number,
): void {
  expect(result.health.ok).toBe(true);
  expect(result.health.stale).toBe(false);
  expect(result.health.botCount).toBe(expectedBotCount);
}
