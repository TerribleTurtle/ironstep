import type { RoomSqlPort, RoomSqlRow } from '../room/sqlPort.ts';

/**
 * Wrap a Cloudflare Durable Object `SqlStorage` (optionally paired with
 * `DurableObjectStorage.transactionSync`) as a host-agnostic `RoomSqlPort`.
 */
export function createCloudflareSqlPort(
  sql: SqlStorage,
  transactionSyncFn?: <T>(fn: () => T) => T,
): RoomSqlPort {
  return {
    query(query: string, ...bindings: readonly unknown[]): RoomSqlRow[] {
      return sql.exec(query, ...bindings).toArray();
    },
    queryOne(query: string, ...bindings: readonly unknown[]): RoomSqlRow {
      return sql.exec(query, ...bindings).one();
    },
    run(query: string, ...bindings: readonly unknown[]): void {
      sql.exec(query, ...bindings);
    },
    execScript(script: string): void {
      sql.exec(script);
    },
    transactionSync<T>(fn: () => T): T {
      if (transactionSyncFn !== undefined) {
        return transactionSyncFn(fn);
      }
      return fn();
    },
  };
}
