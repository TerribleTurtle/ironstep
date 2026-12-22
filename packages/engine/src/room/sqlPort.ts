import { toUint8Array } from '../protocol/index.ts';

export type RoomSqlValue = ArrayBuffer | Uint8Array | string | number | null;

export type RoomSqlRow = Record<string, RoomSqlValue>;

/**
 * Host-agnostic synchronous SQLite port implemented by Cloudflare Durable Object
 * `SqlStorage` (`createCloudflareSqlPort`) and Node/Bun SQLite drivers
 * (`createSqliteRoomPort`).
 */
export interface RoomSqlPort {
  /** Execute a single parameterized SQL query and return all result rows. */
  query(sql: string, ...bindings: readonly unknown[]): RoomSqlRow[];

  /**
   * Execute a single parameterized SQL statement expected to return exactly one row
   * (for example `INSERT ... RETURNING id`). Throws if no row is returned.
   */
  queryOne(sql: string, ...bindings: readonly unknown[]): RoomSqlRow;

  /** Execute a single parameterized SQL write/DDL statement without returning rows. */
  run(sql: string, ...bindings: readonly unknown[]): void;

  /** Execute a multi-statement SQL DDL script (such as initial schema creation). */
  execScript(sql: string): void;

  /**
   * Execute `fn` synchronously inside an atomic SQLite transaction, rolling back
   * if `fn` throws. Implementations must support nested calls safely.
   */
  transactionSync<T>(fn: () => T): T;
}

export function readSqlString(row: RoomSqlRow, column: string): string {
  const val = row[column];
  if (typeof val !== 'string') {
    throw new TypeError(`Expected string column "${column}" in SQL row`);
  }
  return val;
}

export function readSqlNumber(row: RoomSqlRow, column: string): number {
  const val = row[column];
  if (typeof val !== 'number') {
    throw new TypeError(`Expected number column "${column}" in SQL row`);
  }
  return val;
}

export function readSqlNullableNumber(
  row: RoomSqlRow,
  column: string,
): number | null {
  const val = row[column];
  if (val === null || val === undefined) {
    return null;
  }
  if (typeof val !== 'number') {
    throw new TypeError(`Expected nullable number column "${column}" in SQL row`);
  }
  return val;
}

export function readSqlBlob(row: RoomSqlRow, column: string): Uint8Array {
  const val = row[column];
  if (val instanceof ArrayBuffer || val instanceof Uint8Array) {
    return toUint8Array(val);
  }
  throw new TypeError(`Expected BLOB column "${column}" in SQL row`);
}

export function readSqlNullableBlob(
  row: RoomSqlRow,
  column: string,
): Uint8Array | null {
  const val = row[column];
  if (val === null || val === undefined) {
    return null;
  }
  if (val instanceof ArrayBuffer || val instanceof Uint8Array) {
    return toUint8Array(val);
  }
  throw new TypeError(`Expected nullable BLOB column "${column}" in SQL row`);
}
