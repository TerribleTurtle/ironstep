import {
  DEFAULT_DAILY_BILLED_REQUEST_CAP,
  DEFAULT_DAILY_ROOMS_PER_IP_CAP,
  QuotaDO as EngineQuotaDO,
  WS_MESSAGES_PER_BILLED_REQUEST,
  computeDailyBilledRequests,
  formatUtcDay,
  secondsUntilNextUtcDay,
} from '@terribleturtles/ironstep/cloudflare';
import type {
  NewRoomGateReason,
  NewRoomGateResult,
  QuotaEnv,
  QuotaSummary,
} from '@terribleturtles/ironstep/cloudflare';

export {
  DEFAULT_DAILY_BILLED_REQUEST_CAP,
  DEFAULT_DAILY_ROOMS_PER_IP_CAP,
  WS_MESSAGES_PER_BILLED_REQUEST,
  computeDailyBilledRequests,
  formatUtcDay,
  secondsUntilNextUtcDay,
};
export type {
  NewRoomGateReason,
  NewRoomGateResult,
  QuotaEnv,
  QuotaSummary,
};

export class QuotaDO extends EngineQuotaDO<Env> {}
