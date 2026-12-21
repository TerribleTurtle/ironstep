import { TickJitterBuffer as EngineTickJitterBuffer } from '../../engine/net/jitterBuffer.ts';
import type {
  TickJitterBufferCallbacks as EngineTickJitterBufferCallbacks,
  TickJitterBufferOptions,
} from '../../engine/net/jitterBuffer.ts';
import type { BaseSimCommand } from '../../engine/sim/types.ts';
import { SIM_TICK_HZ } from '../sim/config.ts';
import type { SwarmCommand } from '../sim/config.ts';

export type { TickJitterBufferOptions };

export type TickJitterBufferCallbacks<
  TCmd extends BaseSimCommand = SwarmCommand,
> = EngineTickJitterBufferCallbacks<TCmd>;

export class TickJitterBuffer<
  TCmd extends BaseSimCommand = SwarmCommand,
> extends EngineTickJitterBuffer<TCmd> {
  public constructor(
    jitterBufferTicks: number,
    callbacks: TickJitterBufferCallbacks<TCmd>,
    options: TickJitterBufferOptions = {},
  ) {
    super(jitterBufferTicks, callbacks, {
      ...options,
      tickHz: options.tickHz ?? SIM_TICK_HZ,
    });
  }
}
