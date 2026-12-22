import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DatabaseSync,
  type SQLInputValue,
  type SQLOutputValue,
} from "node:sqlite";
import { isErrnoWithCode } from "./persistence.ts";

const TEMP_DIR_PREFIX = "bot-world-sqlite-";
const TEMP_DB_FILENAME = "snapshot.db";
const UNIX_MS_THRESHOLD = 1e12;
const READ_ONLY_SQL_START = /^(?:SELECT|WITH)(?:[\s(/]|--|$)/i;
const ISO_TIMESTAMP_PATTERN =
  /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/i;
const ISO_TZ_SUFFIX = /(?:Z|[+-]\d{2}:?\d{2})$/i;

/** Row shape returned by `node:sqlite` queries (`Record<string, SQLOutputValue>`). */
export type SqliteRow = Record<string, SQLOutputValue>;

/** Strictly read-only handle passed to callbacks of `withReadOnlySqlite`. */
export interface SqliteReadHandle {
  all(sql: string, params?: readonly SQLInputValue[]): SqliteRow[];
  get(sql: string, params?: readonly SQLInputValue[]): SqliteRow | undefined;
  hasTable(tableName: string): boolean;
}

/** Lightweight mtime+size cache over `withReadOnlySqlite` snapshots. */
export interface SqliteSnapshotCache<T> {
  /**
   * Returns the cached parsed snapshot when `(mtimeNs, size)` of `dbPath` and
   * `${dbPath}-wal` (if present) are unchanged; otherwise reads via
   * `withReadOnlySqlite`, updates the cache, and returns the new snapshot.
   * Returns `null` when `dbPath` does not exist.
   */
  read(dbPath: string, load: (db: SqliteReadHandle) => T): T | null;
  clear(): void;
}

function stripLeadingSqlComments(sql: string): string {
  let index = 0;
  const len = sql.length;

  while (index < len) {
    const ch = sql[index];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f") {
      index += 1;
      continue;
    }
    if (ch === "-" && sql[index + 1] === "-") {
      const newlineIndex = sql.indexOf("\n", index + 2);
      if (newlineIndex === -1) {
        return "";
      }
      index = newlineIndex + 1;
      continue;
    }
    if (ch === "/" && sql[index + 1] === "*") {
      const closeIndex = sql.indexOf("*/", index + 2);
      if (closeIndex === -1) {
        return "";
      }
      index = closeIndex + 2;
      continue;
    }
    break;
  }

  return sql.slice(index);
}

function assertReadOnlySelectSql(sql: string): void {
  const stripped = stripLeadingSqlComments(sql);
  if (!READ_ONLY_SQL_START.test(stripped)) {
    throw new Error("Read-only SQLite handle only permits SELECT or WITH queries");
  }
}

function createReadHandle(db: DatabaseSync): SqliteReadHandle {
  return {
    all(sql: string, params: readonly SQLInputValue[] = []): SqliteRow[] {
      assertReadOnlySelectSql(sql);
      return db.prepare(sql).all(...params);
    },
    get(sql: string, params: readonly SQLInputValue[] = []): SqliteRow | undefined {
      assertReadOnlySelectSql(sql);
      return db.prepare(sql).get(...params);
    },
    hasTable(tableName: string): boolean {
      const row = db
        .prepare(
          "SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1",
        )
        .get(tableName);
      return row !== undefined;
    },
  };
}

function copySiblingIfExists(sourcePath: string, targetPath: string): void {
  try {
    copyFileSync(sourcePath, targetPath);
    chmodSync(targetPath, 0o600);
  } catch (error) {
    if (!isErrnoWithCode(error, "ENOENT")) {
      throw error;
    }
  }
}

function openDirectReadOnly(dbPath: string): DatabaseSync | null {
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    // Probe schema metadata so WAL/SHM SQLITE_CANTOPEN or exclusive locks surface
    // before invoking the caller callback.
    db.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get();
    return db;
  } catch (error) {
    if (db !== null) {
      db.close();
    }
    if (!existsSync(dbPath)) {
      throw error;
    }
    return null;
  }
}

function withTempSnapshotSqlite<T>(dbPath: string, fn: (db: SqliteReadHandle) => T): T {
  const tmpDir = mkdtempSync(join(tmpdir(), TEMP_DIR_PREFIX));
  try {
    const tmpDbPath = join(tmpDir, TEMP_DB_FILENAME);
    copyFileSync(dbPath, tmpDbPath);
    chmodSync(tmpDbPath, 0o600);
    copySiblingIfExists(`${dbPath}-wal`, `${tmpDbPath}-wal`);
    copySiblingIfExists(`${dbPath}-shm`, `${tmpDbPath}-shm`);

    const db = new DatabaseSync(tmpDbPath, { readOnly: false });
    try {
      db.exec("PRAGMA query_only = ON;");
      return fn(createReadHandle(db));
    } finally {
      db.close();
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Opens a SQLite database strictly read-only and invokes `fn` with a read-only
 * query handle.
 *
 * First attempts a direct `readOnly: true` open. If direct read-only access fails
 * (for example, `SQLITE_CANTOPEN` or exclusive locks on an active WAL database),
 * falls back to copying the database and any `-wal`/`-shm` siblings into an
 * ephemeral temp directory, opening the copy with `PRAGMA query_only = ON;`, and
 * removing the temp directory in `finally`.
 */
export function withReadOnlySqlite<T>(
  dbPath: string,
  fn: (db: SqliteReadHandle) => T,
): T {
  const directDb = openDirectReadOnly(dbPath);
  if (directDb !== null) {
    try {
      return fn(createReadHandle(directDb));
    } finally {
      directDb.close();
    }
  }
  return withTempSnapshotSqlite(dbPath, fn);
}

interface FileStamp {
  readonly mtimeNs: bigint;
  readonly size: bigint;
}

interface SqliteFileSignature {
  readonly db: FileStamp;
  readonly wal: FileStamp | null;
}

interface CachedSnapshot<T> {
  readonly signature: SqliteFileSignature;
  readonly value: T;
}

function statFileStamp(filePath: string): FileStamp | null {
  try {
    const info = statSync(filePath, { bigint: true });
    return { mtimeNs: info.mtimeNs, size: info.size };
  } catch (error) {
    if (isErrnoWithCode(error, "ENOENT")) {
      return null;
    }
    throw error;
  }
}

function signaturesEqual(a: SqliteFileSignature, b: SqliteFileSignature): boolean {
  if (a.db.mtimeNs !== b.db.mtimeNs || a.db.size !== b.db.size) {
    return false;
  }
  if (a.wal === null && b.wal === null) {
    return true;
  }
  if (a.wal === null || b.wal === null) {
    return false;
  }
  return a.wal.mtimeNs === b.wal.mtimeNs && a.wal.size === b.wal.size;
}

/**
 * Creates a lightweight mtime+size cache over `dbPath` and `${dbPath}-wal` so
 * repeated poll cycles skip opening SQLite when neither file changed.
 */
export function createSqliteSnapshotCache<T>(): SqliteSnapshotCache<T> {
  const entries = new Map<string, CachedSnapshot<T>>();

  return {
    read(dbPath: string, load: (db: SqliteReadHandle) => T): T | null {
      const dbStamp = statFileStamp(dbPath);
      if (dbStamp === null) {
        entries.delete(dbPath);
        return null;
      }
      const walStamp = statFileStamp(`${dbPath}-wal`);
      const signature: SqliteFileSignature = { db: dbStamp, wal: walStamp };
      const cached = entries.get(dbPath);
      if (cached !== undefined && signaturesEqual(cached.signature, signature)) {
        return cached.value;
      }

      try {
        const value = withReadOnlySqlite(dbPath, load);
        entries.set(dbPath, { signature, value });
        return value;
      } catch (error) {
        entries.delete(dbPath);
        if (!existsSync(dbPath)) {
          return null;
        }
        throw error;
      }
    },
    clear(): void {
      entries.clear();
    },
  };
}

/**
 * Normalizes provider SQLite timestamp values into Unix milliseconds:
 * - Unix milliseconds (`number >= 1e12`)
 * - Unix seconds as int or float (`0 < number < 1e12`, multiplied by 1000)
 * - ISO-8601 date/datetime strings (including SQLite UTC `YYYY-MM-DD HH:MM:SS`)
 * Returns `null` for null, undefined, NaN, non-positive, or invalid values.
 */
export function readTimestampMs(value: unknown): number | null {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) {
      return null;
    }
    return value >= UNIX_MS_THRESHOLD ? Math.round(value) : Math.round(value * 1000);
  }
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || !ISO_TIMESTAMP_PATTERN.test(trimmed)) {
    return null;
  }
  let normalized = trimmed;
  const hasTimePart =
    trimmed.includes("T") || trimmed.includes("t") || trimmed.includes(" ");
  if (hasTimePart) {
    normalized = normalized.replace(" ", "T");
    if (!ISO_TZ_SUFFIX.test(normalized)) {
      normalized = `${normalized}Z`;
    }
  }
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Builds a SQLite expression that normalizes mixed timestamp values
 * (Unix ms >= 1e12, Unix seconds > 0, or ISO-8601 / SQLite UTC strings)
 * into Unix milliseconds (`REAL`) or `NULL` for missing/invalid values.
 */
export function sqlTimestampMsExpr(columnExpr: string): string {
  return `(CASE WHEN typeof(${columnExpr}) IN ('integer', 'real') AND ${columnExpr} > 0 THEN CASE WHEN ${columnExpr} >= ${UNIX_MS_THRESHOLD} THEN CAST(${columnExpr} AS REAL) ELSE CAST(${columnExpr} AS REAL) * 1000.0 END WHEN typeof(${columnExpr}) = 'text' AND TRIM(${columnExpr}) GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*' THEN unixepoch(UPPER(TRIM(${columnExpr})), 'subsec') * 1000.0 ELSE NULL END)`;
}

/**
 * Builds a SQLite expression returning the maximum non-null value among
 * normalized millisecond timestamp expressions, or `NULL` when all are `NULL`.
 */
export function sqlMaxTimestampExpr(msExprs: readonly string[]): string {
  if (msExprs.length === 0) {
    return "NULL";
  }
  if (msExprs.length === 1) {
    return msExprs[0] ?? "NULL";
  }
  return `(CASE WHEN COALESCE(${msExprs.join(", ")}) IS NULL THEN NULL ELSE MAX(${msExprs.map((expr) => `COALESCE(${expr}, -1e30)`).join(", ")}) END)`;
}

/**
 * Reads a finite millisecond timestamp already normalized by `sqlTimestampMsExpr`
 * (rounding to integer milliseconds without re-scaling small values as seconds).
 */
export function readNormalizedSqlTimestampMs(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return null;
  }
  return Math.round(value);
}

/** Builds a comma-separated list of `?` SQLite bind placeholders. */
export function sqlPlaceholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}
