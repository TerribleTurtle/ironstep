import { DurableObject } from 'cloudflare:workers';

export const DEFAULT_DAILY_BILLED_REQUEST_CAP = 80_000;
export const DEFAULT_DAILY_ROOMS_PER_IP_CAP = 20;
export const WS_MESSAGES_PER_BILLED_REQUEST = 20;

export interface QuotaEnv {
  readonly DAILY_BILLED_REQUEST_CAP?: number | undefined;
  readonly DAILY_ROOMS_PER_IP_CAP?: number | undefined;
}

export type NewRoomGateReason =
  | 'ok'
  | 'ip_daily_limit'
  | 'global_daily_budget';

export interface NewRoomGateResult {
  readonly allowed: boolean;
  readonly reason: NewRoomGateReason;
  readonly retryAfterSec: number;
  readonly utcDay: string;
  readonly billedRequests: number;
  readonly dailyBilledCap: number;
  readonly ipRoomsCreated: number;
  readonly ipDailyCap: number;
}

export interface QuotaSummary {
  readonly utcDay: string;
  readonly directRequests: number;
  readonly wsMessages: number;
  readonly billedRequests: number;
  readonly roomsCreated: number;
  readonly dailyBilledCap: number;
  readonly ipDailyCap: number;
  readonly globalBudgetExhausted: boolean;
}

type QuotaDailyRow = {
  direct_requests: number;
  ws_messages: number;
  rooms_created: number;
};

type IpDailyCreatesRow = {
  rooms_created: number;
};

export function formatUtcDay(nowMs: number = Date.now()): string {
  const date = new Date(nowMs);
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function secondsUntilNextUtcDay(nowMs: number = Date.now()): number {
  const date = new Date(nowMs);
  const nextMidnightMs = Date.UTC(
    date.getUTCFullYear(),
    date.getUTCMonth(),
    date.getUTCDate() + 1,
  );
  return Math.max(1, Math.ceil((nextMidnightMs - nowMs) / 1000));
}

export function computeDailyBilledRequests(
  directRequests: number,
  wsMessages: number,
): number {
  const cleanDirect = Math.max(0, Math.trunc(directRequests));
  const cleanWs = Math.max(0, Math.trunc(wsMessages));
  return cleanDirect + Math.ceil(cleanWs / WS_MESSAGES_PER_BILLED_REQUEST);
}

function resolvePositiveCap(
  configured: number | undefined,
  fallback: number,
): number {
  if (
    typeof configured === 'number' &&
    Number.isFinite(configured) &&
    configured >= 1
  ) {
    return Math.trunc(configured);
  }
  return fallback;
}

/**
 * Hibernating SQLite Durable Object (`zero` ambient `Env`, `0` timers, `0` `setAlarm()`) tracking:
 * 1. Global daily billed-request circuit breaker (protects Cloudflare quota).
 * 2. Per-IP-hash daily new-room creation cap.
 */
export class QuotaDO<
  TEnv extends QuotaEnv = QuotaEnv,
> extends DurableObject<TEnv> {
  private lastPrunedUtcDay = '';

  public constructor(ctx: DurableObjectState, env: TEnv) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS quota_daily (
          utc_day TEXT PRIMARY KEY,
          direct_requests INTEGER NOT NULL DEFAULT 0,
          ws_messages INTEGER NOT NULL DEFAULT 0,
          rooms_created INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS ip_daily_creates (
          utc_day TEXT NOT NULL,
          ip_hash TEXT NOT NULL,
          rooms_created INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (utc_day, ip_hash)
        );
      `);
    });
  }

  private getDailyBilledCap(): number {
    return resolvePositiveCap(
      this.env.DAILY_BILLED_REQUEST_CAP,
      DEFAULT_DAILY_BILLED_REQUEST_CAP,
    );
  }

  private getIpDailyCap(): number {
    return resolvePositiveCap(
      this.env.DAILY_ROOMS_PER_IP_CAP,
      DEFAULT_DAILY_ROOMS_PER_IP_CAP,
    );
  }

  private pruneExpiredDaysSync(utcDay: string): void {
    if (this.lastPrunedUtcDay === utcDay) {
      return;
    }
    const sql = this.ctx.storage.sql;
    sql.exec('DELETE FROM quota_daily WHERE utc_day < ?', utcDay);
    sql.exec('DELETE FROM ip_daily_creates WHERE utc_day < ?', utcDay);
    this.lastPrunedUtcDay = utcDay;
  }

  private readDailyRowSync(utcDay: string): QuotaDailyRow {
    const row = this.ctx.storage.sql
      .exec<QuotaDailyRow>(
        'SELECT direct_requests, ws_messages, rooms_created FROM quota_daily WHERE utc_day = ?',
        utcDay,
      )
      .toArray()[0];
    return row ?? { direct_requests: 0, ws_messages: 0, rooms_created: 0 };
  }

  private readIpDailyCreatesSync(utcDay: string, ipHash: string): number {
    const row = this.ctx.storage.sql
      .exec<IpDailyCreatesRow>(
        'SELECT rooms_created FROM ip_daily_creates WHERE utc_day = ? AND ip_hash = ?',
        utcDay,
        ipHash,
      )
      .toArray()[0];
    return row?.rooms_created ?? 0;
  }

  public async checkNewRoomAllowed(
    ipHash: string,
    nowMs: number = Date.now(),
  ): Promise<NewRoomGateResult> {
    const utcDay = formatUtcDay(nowMs);
    const retryAfterSec = secondsUntilNextUtcDay(nowMs);
    const dailyBilledCap = this.getDailyBilledCap();
    const ipDailyCap = this.getIpDailyCap();

    const daily = this.readDailyRowSync(utcDay);
    const billedRequests = computeDailyBilledRequests(
      daily.direct_requests,
      daily.ws_messages,
    );
    const ipRoomsCreated =
      ipHash.length > 0 ? this.readIpDailyCreatesSync(utcDay, ipHash) : 0;

    if (billedRequests >= dailyBilledCap) {
      return {
        allowed: false,
        reason: 'global_daily_budget',
        retryAfterSec,
        utcDay,
        billedRequests,
        dailyBilledCap,
        ipRoomsCreated,
        ipDailyCap,
      };
    }

    if (ipHash.length > 0 && ipRoomsCreated >= ipDailyCap) {
      return {
        allowed: false,
        reason: 'ip_daily_limit',
        retryAfterSec,
        utcDay,
        billedRequests,
        dailyBilledCap,
        ipRoomsCreated,
        ipDailyCap,
      };
    }

    return {
      allowed: true,
      reason: 'ok',
      retryAfterSec: 0,
      utcDay,
      billedRequests,
      dailyBilledCap,
      ipRoomsCreated,
      ipDailyCap,
    };
  }

  public async tryConsumeNewRoom(
    ipHash: string,
    nowMs: number = Date.now(),
  ): Promise<NewRoomGateResult> {
    const utcDay = formatUtcDay(nowMs);
    const retryAfterSec = secondsUntilNextUtcDay(nowMs);
    const dailyBilledCap = this.getDailyBilledCap();
    const ipDailyCap = this.getIpDailyCap();

    return this.ctx.storage.transactionSync(() => {
      this.pruneExpiredDaysSync(utcDay);
      const daily = this.readDailyRowSync(utcDay);
      const billedRequests = computeDailyBilledRequests(
        daily.direct_requests,
        daily.ws_messages,
      );
      const ipRoomsCreated =
        ipHash.length > 0 ? this.readIpDailyCreatesSync(utcDay, ipHash) : 0;

      if (billedRequests >= dailyBilledCap) {
        return {
          allowed: false,
          reason: 'global_daily_budget',
          retryAfterSec,
          utcDay,
          billedRequests,
          dailyBilledCap,
          ipRoomsCreated,
          ipDailyCap,
        };
      }

      if (ipHash.length > 0 && ipRoomsCreated >= ipDailyCap) {
        return {
          allowed: false,
          reason: 'ip_daily_limit',
          retryAfterSec,
          utcDay,
          billedRequests,
          dailyBilledCap,
          ipRoomsCreated,
          ipDailyCap,
        };
      }

      const sql = this.ctx.storage.sql;
      sql.exec(
        `INSERT INTO quota_daily (utc_day, direct_requests, ws_messages, rooms_created)
         VALUES (?, 1, 0, 1)
         ON CONFLICT(utc_day) DO UPDATE SET
           direct_requests = direct_requests + 1,
           rooms_created = rooms_created + 1`,
        utcDay,
      );
      if (ipHash.length > 0) {
        sql.exec(
          `INSERT INTO ip_daily_creates (utc_day, ip_hash, rooms_created)
           VALUES (?, ?, 1)
           ON CONFLICT(utc_day, ip_hash) DO UPDATE SET
             rooms_created = rooms_created + 1`,
          utcDay,
          ipHash,
        );
      }

      return {
        allowed: true,
        reason: 'ok',
        retryAfterSec: 0,
        utcDay,
        billedRequests: computeDailyBilledRequests(
          daily.direct_requests + 1,
          daily.ws_messages,
        ),
        dailyBilledCap,
        ipRoomsCreated: ipHash.length > 0 ? ipRoomsCreated + 1 : 0,
        ipDailyCap,
      };
    });
  }

  public async recordRoomCreated(
    ipHash: string,
    nowMs: number = Date.now(),
  ): Promise<void> {
    const utcDay = formatUtcDay(nowMs);
    this.ctx.storage.transactionSync(() => {
      this.pruneExpiredDaysSync(utcDay);
      const sql = this.ctx.storage.sql;
      sql.exec(
        `INSERT INTO quota_daily (utc_day, direct_requests, ws_messages, rooms_created)
         VALUES (?, 1, 0, 1)
         ON CONFLICT(utc_day) DO UPDATE SET
           direct_requests = direct_requests + 1,
           rooms_created = rooms_created + 1`,
        utcDay,
      );
      if (ipHash.length > 0) {
        sql.exec(
          `INSERT INTO ip_daily_creates (utc_day, ip_hash, rooms_created)
           VALUES (?, ?, 1)
           ON CONFLICT(utc_day, ip_hash) DO UPDATE SET
             rooms_created = rooms_created + 1`,
          utcDay,
          ipHash,
        );
      }
    });
  }

  public async recordRoomUsage(
    wsMessages: number,
    directRequests = 0,
    nowMs: number = Date.now(),
  ): Promise<void> {
    const cleanWs =
      Number.isFinite(wsMessages) && wsMessages > 0
        ? Math.trunc(wsMessages)
        : 0;
    const cleanDirect =
      Number.isFinite(directRequests) && directRequests > 0
        ? Math.trunc(directRequests)
        : 0;
    if (cleanWs === 0 && cleanDirect === 0) {
      return;
    }
    const utcDay = formatUtcDay(nowMs);
    this.ctx.storage.transactionSync(() => {
      this.pruneExpiredDaysSync(utcDay);
      this.ctx.storage.sql.exec(
        `INSERT INTO quota_daily (utc_day, direct_requests, ws_messages, rooms_created)
         VALUES (?, ?, ?, 0)
         ON CONFLICT(utc_day) DO UPDATE SET
           direct_requests = direct_requests + excluded.direct_requests,
           ws_messages = ws_messages + excluded.ws_messages`,
        utcDay,
        cleanDirect,
        cleanWs,
      );
    });
  }

  public async getQuotaSummary(
    nowMs: number = Date.now(),
  ): Promise<QuotaSummary> {
    const utcDay = formatUtcDay(nowMs);
    const dailyBilledCap = this.getDailyBilledCap();
    const ipDailyCap = this.getIpDailyCap();
    const daily = this.readDailyRowSync(utcDay);
    const billedRequests = computeDailyBilledRequests(
      daily.direct_requests,
      daily.ws_messages,
    );
    return {
      utcDay,
      directRequests: daily.direct_requests,
      wsMessages: daily.ws_messages,
      billedRequests,
      roomsCreated: daily.rooms_created,
      dailyBilledCap,
      ipDailyCap,
      globalBudgetExhausted: billedRequests >= dailyBilledCap,
    };
  }
}
