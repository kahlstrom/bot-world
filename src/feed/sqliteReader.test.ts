import {
  chmodSync,
  copyFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { createTempDirTracker } from "../../test/support/feedFixtures.ts";
import {
  createSqliteSnapshotCache,
  readNormalizedSqlTimestampMs,
  readTimestampMs,
  sqlMaxTimestampExpr,
  sqlTimestampMsExpr,
  withReadOnlySqlite,
  type SqliteReadHandle,
  type SqliteRow,
  type SqliteSnapshotCache,
} from "./sqliteReader.ts";

const { makeTempDir, cleanup: cleanupTempDirs } = createTempDirTracker(
  "bot-world-sqlite-test-",
);

const openWriters: DatabaseSync[] = [];
const lockedDirs: string[] = [];

function trackWriter(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  openWriters.push(db);
  return db;
}

function listSqliteSnapshotDirs(): Set<string> {
  return new Set(
    readdirSync(tmpdir()).filter((entry) => entry.startsWith("bot-world-sqlite-")),
  );
}

function expectNoNewSqliteSnapshotDirs(before: ReadonlySet<string>): void {
  for (const entry of listSqliteSnapshotDirs()) {
    expect(before.has(entry)).toBe(true);
  }
}

afterEach(async () => {
  while (openWriters.length > 0) {
    const db = openWriters.pop();
    if (db !== undefined && db.isOpen) {
      db.close();
    }
  }
  while (lockedDirs.length > 0) {
    const dir = lockedDirs.pop();
    if (dir !== undefined && existsSync(dir)) {
      chmodSync(dir, 0o755);
    }
  }
  await cleanupTempDirs();
});

describe("withReadOnlySqlite", () => {
  it("runs basic SELECT, WITH, bound params, get, and hasTable on a normal SQLite DB", async () => {
    const dir = await makeTempDir();
    const dbPath = join(dir, "normal.db");

    const writer = trackWriter(dbPath);
    writer.exec(`
      CREATE TABLE bots (id TEXT PRIMARY KEY, name TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE INDEX idx_bots_name ON bots(name);
      INSERT INTO bots (id, name, updated_at) VALUES ('b1', 'Alpha', 1700000000);
      INSERT INTO bots (id, name, updated_at) VALUES ('b2', 'Beta', 1700000050);
    `);
    writer.close();

    const result = withReadOnlySqlite(dbPath, (db: SqliteReadHandle) => {
      const hasBots = db.hasTable("bots");
      const hasMissing = db.hasTable("missing_table");
      const hasIndex = db.hasTable("idx_bots_name");
      const allRows: SqliteRow[] = db.all(
        "SELECT id, name, updated_at FROM bots ORDER BY id",
      );
      const filtered = db.all(
        "SELECT id, name, updated_at FROM bots WHERE updated_at >= ?",
        [1700000025],
      );
      const one = db.get("SELECT id, name, updated_at FROM bots WHERE id = ?", ["b1"]);
      const none = db.get("SELECT id, name, updated_at FROM bots WHERE id = ?", ["nope"]);
      const cte = db.all(
        "  -- lead comment\n  /* block comment */  WITH latest AS (SELECT id FROM bots WHERE id = ?) SELECT id FROM latest",
        ["b2"],
      );
      return { hasBots, hasMissing, hasIndex, allRows, filtered, one, none, cte };
    });

    expect(result.hasBots).toBe(true);
    expect(result.hasMissing).toBe(false);
    expect(result.hasIndex).toBe(false);
    expect(result.allRows).toEqual([
      { id: "b1", name: "Alpha", updated_at: 1700000000 },
      { id: "b2", name: "Beta", updated_at: 1700000050 },
    ]);
    expect(result.filtered).toEqual([
      { id: "b2", name: "Beta", updated_at: 1700000050 },
    ]);
    expect(result.one).toEqual({ id: "b1", name: "Alpha", updated_at: 1700000000 });
    expect(result.none).toBeUndefined();
    expect(result.cte).toEqual([{ id: "b2" }]);
  });

  it("reads uncommitted WAL frames without modifying source db, -wal, or -shm files", async () => {
    const dir = await makeTempDir();
    const dbPath = join(dir, "active-wal.db");

    const writer = trackWriter(dbPath);
    writer.exec("PRAGMA journal_mode = WAL;");
    writer.exec("CREATE TABLE bots (id TEXT PRIMARY KEY, name TEXT NOT NULL);");
    writer.exec("INSERT INTO bots VALUES ('b1', 'Checkpointed');");
    writer.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    // Uncommitted checkpoint frame living in the active -wal file while writer stays open.
    writer.exec("INSERT INTO bots VALUES ('b2', 'LiveWalFrame');");

    const walPath = `${dbPath}-wal`;
    const shmPath = `${dbPath}-shm`;
    expect(existsSync(walPath)).toBe(true);
    expect(existsSync(shmPath)).toBe(true);

    const beforeDbStat = statSync(dbPath, { bigint: true });
    const beforeWalStat = statSync(walPath, { bigint: true });
    const beforeShmStat = statSync(shmPath, { bigint: true });
    const beforeDbBytes = readFileSync(dbPath);
    const beforeWalBytes = readFileSync(walPath);

    await new Promise((resolve) => setTimeout(resolve, 25));

    const rows = withReadOnlySqlite(dbPath, (db) =>
      db.all("SELECT id, name FROM bots ORDER BY id"),
    );

    expect(rows).toEqual([
      { id: "b1", name: "Checkpointed" },
      { id: "b2", name: "LiveWalFrame" },
    ]);

    const afterDbStat = statSync(dbPath, { bigint: true });
    const afterWalStat = statSync(walPath, { bigint: true });
    const afterShmStat = statSync(shmPath, { bigint: true });
    expect(afterDbStat.mtimeNs).toBe(beforeDbStat.mtimeNs);
    expect(afterDbStat.size).toBe(beforeDbStat.size);
    expect(readFileSync(dbPath).equals(beforeDbBytes)).toBe(true);
    expect(afterWalStat.mtimeNs).toBe(beforeWalStat.mtimeNs);
    expect(afterWalStat.size).toBe(beforeWalStat.size);
    expect(readFileSync(walPath).equals(beforeWalBytes)).toBe(true);
    expect(afterShmStat.mtimeNs).toBe(beforeShmStat.mtimeNs);
    expect(afterShmStat.size).toBe(beforeShmStat.size);
  });

  it("falls back to an ephemeral temp-copy snapshot when direct read-only WAL open fails and cleans up afterwards", async () => {
    const sourceDir = await makeTempDir();
    const sourceDbPath = join(sourceDir, "source.db");

    const writer = trackWriter(sourceDbPath);
    writer.exec("PRAGMA journal_mode = WAL;");
    writer.exec("CREATE TABLE bots (id TEXT PRIMARY KEY, name TEXT NOT NULL);");
    writer.exec("INSERT INTO bots VALUES ('b1', 'BaseRow');");
    writer.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    writer.exec("INSERT INTO bots VALUES ('b2', 'WalOnlyRow');");

    // Copy db + -wal (without -shm) into a read-only directory so direct readOnly: true
    // genuinely fails with SQLITE_CANTOPEN ("unable to open database file").
    const roDir = await makeTempDir();
    const roDbPath = join(roDir, "orchestration.db");
    copyFileSync(sourceDbPath, roDbPath);
    copyFileSync(`${sourceDbPath}-wal`, `${roDbPath}-wal`);
    writer.close();

    chmodSync(roDbPath, 0o444);
    chmodSync(`${roDbPath}-wal`, 0o444);
    chmodSync(roDir, 0o555);
    lockedDirs.push(roDir);

    // Confirm direct readOnly access genuinely throws on this fixture.
    expect(() => {
      const direct = new DatabaseSync(roDbPath, { readOnly: true });
      try {
        direct.prepare("SELECT * FROM bots").all();
      } finally {
        direct.close();
      }
    }).toThrow(/unable to open database file/i);

    const beforeTmpDirs = listSqliteSnapshotDirs();
    let activeTmpDirsDuringCallback = 0;

    const rows = withReadOnlySqlite(roDbPath, (db) => {
      const currentTmpDirs = listSqliteSnapshotDirs();
      for (const entry of currentTmpDirs) {
        if (!beforeTmpDirs.has(entry)) {
          activeTmpDirsDuringCallback += 1;
        }
      }
      return db.all("SELECT id, name FROM bots ORDER BY id");
    });

    expect(activeTmpDirsDuringCallback).toBe(1);
    expect(rows).toEqual([
      { id: "b1", name: "BaseRow" },
      { id: "b2", name: "WalOnlyRow" },
    ]);

    expectNoNewSqliteSnapshotDirs(beforeTmpDirs);

    // Also verify temp dir is cleaned up even if the callback throws during fallback.
    expect(() =>
      withReadOnlySqlite(roDbPath, () => {
        throw new Error("callback boom");
      }),
    ).toThrow("callback boom");

    expectNoNewSqliteSnapshotDirs(beforeTmpDirs);
  });

  it("falls back to temp-copy snapshot when an active writer holds an exclusive WAL lock", async () => {
    const dir = await makeTempDir();
    const dbPath = join(dir, "exclusive.db");

    const writer = trackWriter(dbPath);
    writer.exec("PRAGMA locking_mode = EXCLUSIVE;");
    writer.exec("PRAGMA journal_mode = WAL;");
    writer.exec("CREATE TABLE bots (id TEXT PRIMARY KEY, name TEXT NOT NULL);");
    writer.exec("INSERT INTO bots VALUES ('b1', 'LockedBot');");

    const beforeTmpDirs = listSqliteSnapshotDirs();

    const rows = withReadOnlySqlite(dbPath, (db) =>
      db.all("SELECT id, name FROM bots"),
    );

    expect(rows).toEqual([{ id: "b1", name: "LockedBot" }]);
    expectNoNewSqliteSnapshotDirs(beforeTmpDirs);
  });

  it("throws without creating temp dirs when the database file does not exist", async () => {
    const dir = await makeTempDir();
    const missingPath = join(dir, "does-not-exist.db");
    const beforeTmpDirs = listSqliteSnapshotDirs();

    expect(() =>
      withReadOnlySqlite(missingPath, (db) => db.all("SELECT 1")),
    ).toThrow();

    expectNoNewSqliteSnapshotDirs(beforeTmpDirs);
  });

  it("rejects non-SELECT/WITH statements on all and get without mutating the DB", async () => {
    const dir = await makeTempDir();
    const dbPath = join(dir, "guarded.db");

    const writer = trackWriter(dbPath);
    writer.exec("CREATE TABLE bots (id TEXT PRIMARY KEY, name TEXT NOT NULL);");
    writer.exec("INSERT INTO bots VALUES ('b1', 'Original');");
    writer.close();

    const disallowed = [
      "INSERT INTO bots VALUES ('b2', 'Injected')",
      "UPDATE bots SET name = 'Mutated' WHERE id = 'b1'",
      "DELETE FROM bots",
      "DROP TABLE bots",
      "PRAGMA journal_mode = WAL",
      "/* sneaking */ DELETE FROM bots",
      "-- line comment\nUPDATE bots SET name = 'No'",
      "   ",
      "-- only a comment",
      "/* unclosed comment SELECT 1",
      "SELECTED * FROM bots",
      "WITHDRAW FROM bots",
    ];

    withReadOnlySqlite(dbPath, (db) => {
      for (const sql of disallowed) {
        expect(() => db.all(sql), `expected all() to reject: ${sql}`).toThrow(
          /only permits SELECT or WITH/i,
        );
        expect(() => db.get(sql), `expected get() to reject: ${sql}`).toThrow(
          /only permits SELECT or WITH/i,
        );
      }
    });

    const rows = withReadOnlySqlite(dbPath, (db) =>
      db.all("SELECT id, name FROM bots"),
    );
    expect(rows).toEqual([{ id: "b1", name: "Original" }]);
  });
});

describe("createSqliteSnapshotCache", () => {
  it("caches when db and -wal signatures are unchanged and refreshes when either changes", async () => {
    const dir = await makeTempDir();
    const dbPath = join(dir, "cached-wal.db");

    const writer = trackWriter(dbPath);
    writer.exec("PRAGMA journal_mode = WAL;");
    writer.exec("CREATE TABLE bots (id TEXT PRIMARY KEY, name TEXT NOT NULL);");
    writer.exec("INSERT INTO bots VALUES ('b1', 'One');");

    const cache: SqliteSnapshotCache<readonly string[]> = createSqliteSnapshotCache();
    let loadCount = 0;
    const loader = (db: SqliteReadHandle): readonly string[] => {
      loadCount += 1;
      return db
        .all("SELECT name FROM bots ORDER BY id")
        .map((row) => String(row.name));
    };

    const first = cache.read(dbPath, loader);
    const second = cache.read(dbPath, loader);
    expect(first).toEqual(["One"]);
    expect(second).toBe(first);
    expect(loadCount).toBe(1);

    // Mutate only the -wal file while writer stays open; cache must detect and refresh.
    await new Promise((resolve) => setTimeout(resolve, 25));
    writer.exec("INSERT INTO bots VALUES ('b2', 'Two');");

    const third = cache.read(dbPath, loader);
    expect(third).toEqual(["One", "Two"]);
    expect(loadCount).toBe(2);

    // Subsequent poll with unchanged -wal hits cache again.
    const fourth = cache.read(dbPath, loader);
    expect(fourth).toBe(third);
    expect(loadCount).toBe(2);

    // clear() forces a fresh load even with identical file signatures.
    cache.clear();
    const fifth = cache.read(dbPath, loader);
    expect(fifth).toEqual(["One", "Two"]);
    expect(loadCount).toBe(3);

    // Checkpoint and close writer (changes main db file and removes -wal); cache refreshes.
    await new Promise((resolve) => setTimeout(resolve, 25));
    writer.exec("INSERT INTO bots VALUES ('b3', 'Three');");
    writer.close();

    const sixth = cache.read(dbPath, loader);
    expect(sixth).toEqual(["One", "Two", "Three"]);
    expect(loadCount).toBe(4);
  });

  it("handles missing and subsequently deleted databases gracefully without invoking loader", async () => {
    const dir = await makeTempDir();
    const dbPath = join(dir, "ephemeral.db");

    const cache = createSqliteSnapshotCache<number>();
    let loadCount = 0;

    expect(
      cache.read(dbPath, (db) => {
        loadCount += 1;
        return db.all("SELECT 1").length;
      }),
    ).toBeNull();
    expect(loadCount).toBe(0);

    const writer = trackWriter(dbPath);
    writer.exec("CREATE TABLE bots (id TEXT PRIMARY KEY);");
    writer.exec("INSERT INTO bots VALUES ('b1');");
    writer.close();

    expect(
      cache.read(dbPath, (db) => {
        loadCount += 1;
        return db.all("SELECT id FROM bots").length;
      }),
    ).toBe(1);
    expect(loadCount).toBe(1);

    // Remove the database; cache clears its stale entry and returns null.
    unlinkSync(dbPath);
    expect(
      cache.read(dbPath, (db) => {
        loadCount += 1;
        return db.all("SELECT id FROM bots").length;
      }),
    ).toBeNull();
    expect(loadCount).toBe(1);
  });

  it("propagates loader errors and does not cache failed reads", async () => {
    const dir = await makeTempDir();
    const dbPath = join(dir, "errors.db");

    const writer = trackWriter(dbPath);
    writer.exec("CREATE TABLE bots (id TEXT PRIMARY KEY);");
    writer.close();

    const cache = createSqliteSnapshotCache<number>();
    let shouldFail = true;

    expect(() =>
      cache.read(dbPath, (db) => {
        if (shouldFail) {
          throw new Error("transient parse error");
        }
        return db.all("SELECT id FROM bots").length;
      }),
    ).toThrow("transient parse error");

    shouldFail = false;
    expect(cache.read(dbPath, (db) => db.all("SELECT id FROM bots").length)).toBe(0);
  });
});

describe("readTimestampMs", () => {
  it("keeps Unix millisecond numbers (>= 1e12)", () => {
    expect(readTimestampMs(1797879600000)).toBe(1797879600000);
    expect(readTimestampMs(1e12)).toBe(1e12);
    expect(readTimestampMs(1797879600123.6)).toBe(1797879600124);
  });

  it("converts positive Unix seconds (int and float) to milliseconds", () => {
    expect(readTimestampMs(1797879600)).toBe(1797879600000);
    expect(readTimestampMs(1797879600.5)).toBe(1797879600500);
    expect(readTimestampMs(1700000000.123)).toBe(1700000000123);
    expect(readTimestampMs(0.25)).toBe(250);
  });

  it("parses ISO-8601 UTC, offset, date-only, and SQLite UTC datetime strings", () => {
    expect(readTimestampMs("2026-12-21T19:00:00.000Z")).toBe(1797879600000);
    expect(readTimestampMs("2026-12-21T19:00:00Z")).toBe(1797879600000);
    expect(readTimestampMs("  2026-12-21T19:00:00.123456Z  ")).toBe(1797879600123);
    expect(readTimestampMs("2026-12-21T12:00:00-07:00")).toBe(1797879600000);
    expect(readTimestampMs("2026-12-21 19:00:00")).toBe(1797879600000);
    expect(readTimestampMs("2026-12-21")).toBe(1797811200000);
  });

  it("returns null for null, undefined, NaN, non-positive numbers, and invalid inputs", () => {
    const invalid: unknown[] = [
      null,
      undefined,
      NaN,
      Infinity,
      -Infinity,
      0,
      -1,
      -1797879600000,
      "",
      "   ",
      "not-a-date",
      "hello 1",
      "12345",
      "2026-13-01T00:00:00Z",
      true,
      false,
      {},
      [],
    ];

    for (const value of invalid) {
      expect(readTimestampMs(value), `expected null for ${String(value)}`).toBeNull();
    }
  });
});

describe("sqlTimestampMsExpr and sqlMaxTimestampExpr", () => {
  it("normalizes and sorts mixed Unix ms, Unix seconds, and ISO-8601 strings accurately in SQLite", async () => {
    const dir = await makeTempDir();
    const dbPath = join(dir, "mixed-ts.db");

    const writer = trackWriter(dbPath);
    writer.exec(`
      CREATE TABLE events (id TEXT PRIMARY KEY, ts_a, ts_b);
      INSERT INTO events (id, ts_a, ts_b) VALUES
        ('unix-sec-older', 1797879000, NULL),
        ('iso-middle', '2026-12-21T18:55:00.000Z', NULL),
        ('unix-ms-newest', 1797879600000, '2026-12-21 18:00:00'),
        ('sqlite-utc', NULL, '2026-12-21 18:58:00'),
        ('invalid-num-str', '12345', 'not-a-date'),
        ('non-positive', 0, -5);
    `);
    writer.close();

    const rows = withReadOnlySqlite(dbPath, (db) => {
      const aExpr = sqlTimestampMsExpr("ts_a");
      const bExpr = sqlTimestampMsExpr("ts_b");
      const maxExpr = sqlMaxTimestampExpr(["a_ms", "b_ms"]);
      return db.all(`
        WITH norm AS (
          SELECT id, ${aExpr} AS a_ms, ${bExpr} AS b_ms FROM events
        )
        SELECT id, ${maxExpr} AS latest_ms
        FROM norm
        ORDER BY latest_ms DESC, id ASC
      `);
    });

    expect(
      rows.map((row) => ({
        id: row.id,
        latestMs: readNormalizedSqlTimestampMs(row.latest_ms),
      })),
    ).toEqual([
      { id: "unix-ms-newest", latestMs: 1797879600000 },
      { id: "sqlite-utc", latestMs: Date.parse("2026-12-21T18:58:00.000Z") },
      { id: "iso-middle", latestMs: Date.parse("2026-12-21T18:55:00.000Z") },
      { id: "unix-sec-older", latestMs: 1797879000000 },
      { id: "invalid-num-str", latestMs: null },
      { id: "non-positive", latestMs: null },
    ]);

    expect(sqlMaxTimestampExpr([])).toBe("NULL");
    expect(sqlMaxTimestampExpr(["only_col"])).toBe("only_col");
    expect(readNormalizedSqlTimestampMs(250)).toBe(250);
    expect(readNormalizedSqlTimestampMs(null)).toBeNull();
    expect(readNormalizedSqlTimestampMs(NaN)).toBeNull();
  });
});
