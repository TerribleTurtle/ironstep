export const WS_MESSAGES_PER_BILLED_REQUEST = 20;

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
