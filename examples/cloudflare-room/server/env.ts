import type {
  EdgeRateLimiterLike,
  LockstepRoomEnv,
  QuotaEnv,
} from '@terribleturtles/ironstep/cloudflare';
import type { QuotaDO } from './quotaDO.ts';
import type { RoomDO } from './roomDO.ts';

export interface StarterEnv extends LockstepRoomEnv, QuotaEnv {
  readonly ROOM_DO: DurableObjectNamespace<RoomDO>;
  readonly QUOTA_DO: DurableObjectNamespace<QuotaDO>;
  readonly JOIN_RATE_LIMITER?: EdgeRateLimiterLike | undefined;
  readonly ROOM_API_RATE_LIMITER?: EdgeRateLimiterLike | undefined;
  readonly DAILY_BILLED_REQUEST_CAP?: number | undefined;
  readonly DAILY_ROOMS_PER_IP_CAP?: number | undefined;
}
