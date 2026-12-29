/* eslint-disable @typescript-eslint/no-empty-object-type */
import type { StarterEnv } from './env.ts';
import type * as mainEntry from './index.ts';

declare global {
  namespace Cloudflare {
    interface GlobalProps {
      mainModule: typeof mainEntry;
      durableNamespaces: 'RoomDO' | 'QuotaDO';
    }
    interface Env extends StarterEnv {}
  }
}
