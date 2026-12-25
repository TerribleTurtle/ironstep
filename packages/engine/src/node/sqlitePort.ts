import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { coerceBinaryPayload, isValidRoomId } from '../protocol/index.ts';
import type { RoomSqlPort, RoomSqlRow } from '../room/sqlPort.ts';

export type SyncSqliteBinding = string | number | Uint8Array | null;

/**
 * Structural synchronous prepared-statement interface compatible with Node 22+
 * `node:sqlite` (`StatementSync`), `better-sqlite3`, and `bun:sqlite` with `0`
 * runtime dependencies.
 */
export interface SyncSqliteStatementLike {
  all(...params: readonly SyncSqliteBinding[]): unknown[];
  get(...params: readonly SyncSqliteBinding[]): unknown;
  run(...params: readonly SyncSqliteBinding[]): unknown;
}

/**
 * Structural synchronous SQLite database interface compatible with Node 22+
 * `node:sqlite` (`DatabaseSync`), `better-sqlite3`, and `bun:sqlite`.
 */
export interface SyncSqliteDatabaseLike {
  exec(sql: string): unknown;
  prepare(sql: string): SyncSqliteStatementLike;
  close?(): void;
}

export interface ManagedRoomSqlPort {
  readonly port: RoomSqlPort;
  close(): void;
  /** Optional cleanup hook invoked when a newly created room file fails initialization before schema commit. */
  removeUninitialized?: () => void;
}

export interface NodeSqliteOpenOptions {
  /** Enable `PRAGMA journal_mode = WAL` for file-backed databases (default `true`). */
  readonly walMode?: boolean;
  /** Configure `PRAGMA busy_timeout` in milliseconds (default `5000`). */
  readonly busyTimeoutMs?: number;
}

export interface DirectorySqliteRoomStorage {
  readonly roomExists: (roomId: string) => boolean;
  readonly openRoomSql: (
    roomId: string,
    context?: { readonly createIfMissing?: boolean },
  ) => Promise<ManagedRoomSqlPort | null>;
}

function normalizeSqlBindings(
  bindings: readonly unknown[],
): SyncSqliteBinding[] {
  const out: SyncSqliteBinding[] = [];
  for (let i = 0; i < bindings.length; i++) {
    const val = bindings[i];
    if (
      val === null ||
      val === undefined ||
      typeof val === 'string' ||
      typeof val === 'number'
    ) {
      out.push(val ?? null);
      continue;
    }
    const binary = coerceBinaryPayload(val);
    if (binary !== null) {
      out.push(binary);
      continue;
    }
    throw new TypeError(`Unsupported SQLite binding type: ${typeof val}`);
  }
  return out;
}

function coerceSqlRow(raw: unknown): RoomSqlRow {
  if (typeof raw !== 'object' || raw === null) {
    throw new TypeError('Expected object row from SQLite driver');
  }
  const out: RoomSqlRow = {};
  for (const [key, value] of Object.entries(raw)) {
    if (
      value === null ||
      typeof value === 'string' ||
      typeof value === 'number'
    ) {
      out[key] = value;
    } else if (typeof value === 'bigint') {
      out[key] = Number(value);
    } else {
      const binary = coerceBinaryPayload(value);
      if (binary !== null) {
        out[key] = binary;
      }
    }
  }
  return out;
}

/**
 * Wrap any synchronous SQLite database (`node:sqlite` `DatabaseSync`, `better-sqlite3`,
 * or `bun:sqlite`) as a `RoomSqlPort` with re-entrant `SAVEPOINT`-safe `transactionSync`.
 */
export function createSqliteRoomPort(db: SyncSqliteDatabaseLike): RoomSqlPort {
  let txDepth = 0;

  return {
    query(sql: string, ...bindings: readonly unknown[]): RoomSqlRow[] {
      const stmt = db.prepare(sql);
      const rows = stmt.all(...normalizeSqlBindings(bindings));
      return rows.map(coerceSqlRow);
    },
    queryOne(sql: string, ...bindings: readonly unknown[]): RoomSqlRow {
      const stmt = db.prepare(sql);
      const row = stmt.get(...normalizeSqlBindings(bindings));
      if (row === undefined) {
        throw new Error(`Expected one SQLite row for query: ${sql}`);
      }
      return coerceSqlRow(row);
    },
    run(sql: string, ...bindings: readonly unknown[]): void {
      const stmt = db.prepare(sql);
      stmt.run(...normalizeSqlBindings(bindings));
    },
    execScript(sql: string): void {
      db.exec(sql);
    },
    transactionSync<T>(fn: () => T): T {
      const depth = txDepth;
      const savepoint = `ironstep_sp_${depth}`;
      db.exec(depth === 0 ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${savepoint}`);
      txDepth = depth + 1;
      try {
        const result = fn();
        db.exec(depth === 0 ? 'COMMIT' : `RELEASE SAVEPOINT ${savepoint}`);
        return result;
      } catch (err: unknown) {
        try {
          db.exec(
            depth === 0
              ? 'ROLLBACK'
              : `ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint}`,
          );
        } catch {
          // Preserve original error if SQLite already auto-rolled back
        }
        throw err;
      } finally {
        txDepth = depth;
      }
    },
  };
}

/**
 * Lazily open a SQLite database using Node's built-in `node:sqlite` (`DatabaseSync`,
 * Node 22.13+ / 24+) with zero external npm dependencies.
 *
 * Loaded via dynamic `import('node:sqlite')` so callers using `better-sqlite3` or
 * `bun:sqlite` via `createSqliteRoomPort()` never trigger Node 22's experimental warning.
 */
export async function openNodeSqliteRoomPort(
  location: string,
  options: NodeSqliteOpenOptions = {},
): Promise<ManagedRoomSqlPort> {
  const sqliteMod = await import('node:sqlite');
  const db = new sqliteMod.DatabaseSync(location);

  try {
    const busyTimeoutMs = Math.max(
      0,
      Math.trunc(options.busyTimeoutMs ?? 5_000),
    );
    if (busyTimeoutMs > 0) {
      db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
    }
    if (location !== ':memory:' && options.walMode !== false) {
      db.exec('PRAGMA journal_mode = WAL;');
    }
  } catch (err: unknown) {
    try {
      db.close();
    } catch {
      // Preserve initial PRAGMA error
    }
    throw err;
  }

  return {
    port: createSqliteRoomPort(db),
    close: () => {
      db.close();
    },
  };
}

/**
 * Create a safe directory-backed per-room SQLite storage pair (`roomExists` + `openRoomSql`)
 * for `NodeRoomServer`. Validates `roomId` before joining paths and refuses to create
 * `.sqlite` files when `createIfMissing === false`, preventing unauthenticated 404 probes
 * from exhausting disk inodes or file descriptors.
 */
export function createDirectorySqliteRoomStorage(
  dirPath: string,
  options: NodeSqliteOpenOptions = {},
): DirectorySqliteRoomStorage {
  const resolveRoomDbPath = (roomId: string): string => {
    if (!isValidRoomId(roomId)) {
      throw new RangeError(
        `Invalid roomId (expected 3..32 [A-Za-z0-9_-] chars): ${roomId}`,
      );
    }
    // Hex-encode roomId with a fixed prefix so case-insensitive filesystems (macOS/Windows)
    // never collide (`RoomA` vs `rooma`) and Windows reserved device names (`CON`, `NUL`, etc.) are impossible.
    const safeName = `room-${Buffer.from(roomId, 'utf8').toString('hex')}.sqlite`;
    return join(dirPath, safeName);
  };

  return {
    roomExists(roomId: string): boolean {
      if (!isValidRoomId(roomId)) {
        return false;
      }
      return existsSync(resolveRoomDbPath(roomId));
    },
    async openRoomSql(
      roomId: string,
      context?: { readonly createIfMissing?: boolean },
    ): Promise<ManagedRoomSqlPort | null> {
      const dbPath = resolveRoomDbPath(roomId);
      const existedBeforeOpen = existsSync(dbPath);
      if (context?.createIfMissing === false && !existedBeforeOpen) {
        return null;
      }
      mkdirSync(dirPath, { recursive: true });
      const managed = await openNodeSqliteRoomPort(dbPath, options);
      if (existedBeforeOpen) {
        return managed;
      }
      return {
        port: managed.port,
        close: () => managed.close(),
        removeUninitialized: () => {
          try {
            managed.close();
          } finally {
            for (const suffix of ['', '-wal', '-shm']) {
              try {
                rmSync(`${dbPath}${suffix}`, { force: true });
              } catch {
                // Best-effort unlink on close failure
              }
            }
          }
        },
      };
    },
  };
}

export function isManagedRoomSqlPort(
  value: RoomSqlPort | ManagedRoomSqlPort,
): value is ManagedRoomSqlPort {
  return 'port' in value && 'close' in value && typeof value.close === 'function';
}
