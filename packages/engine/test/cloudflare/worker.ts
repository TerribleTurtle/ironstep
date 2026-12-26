import { DurableObject } from 'cloudflare:workers';
import { QuotaDO } from '../../src/cloudflare/quotaDO.ts';

export { QuotaDO };

export class RoomDO extends DurableObject {
  public constructor(ctx: DurableObjectState, env: Record<string, never>) {
    super(ctx, env);
  }
}

export default {
  fetch(): Response {
    return new Response('Not Found', { status: 404 });
  },
};
