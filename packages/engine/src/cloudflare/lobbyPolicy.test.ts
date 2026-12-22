import { describe, expect, it } from 'vitest';
import type { BaseSimConfig } from '../sim/types.ts';
import {
  DEFAULT_LOBBY_POLICY,
  evaluateLobbyLaunchPolicy,
} from './lobbyPolicy.ts';
import type { LobbyLaunchPolicy, LobbyPolicyContext } from './lobbyPolicy.ts';

function makeCtx(
  overrides: Partial<LobbyPolicyContext<BaseSimConfig>> = {},
): LobbyPolicyContext<BaseSimConfig> {
  return {
    config: { tickHz: 20 },
    playerCount: 4,
    connectedMask: 0b0011,
    connectedCount: 2,
    readyMask: 0,
    readyCount: 0,
    allConnectedReady: false,
    allSeatsFilledAndReady: false,
    currentCountdownMs: 0,
    event: 'ready',
    actorSlot: 1,
    ...overrides,
  };
}

describe('@terribleturtles/ironstep/cloudflare lobby launch policies', () => {
  it('supports manual host launch with optional requireAllConnectedReady', () => {
    expect(
      evaluateLobbyLaunchPolicy(
        DEFAULT_LOBBY_POLICY,
        makeCtx({ event: 'ready', readyMask: 0b11, readyCount: 2, allConnectedReady: true }),
      ),
    ).toEqual({ action: 'wait' });

    expect(
      evaluateLobbyLaunchPolicy(
        DEFAULT_LOBBY_POLICY,
        makeCtx({ event: 'host_start', readyMask: 0b01, readyCount: 1, allConnectedReady: false }),
      ),
    ).toEqual({ action: 'wait' });

    expect(
      evaluateLobbyLaunchPolicy(
        DEFAULT_LOBBY_POLICY,
        makeCtx({ event: 'host_start', readyMask: 0b11, readyCount: 2, allConnectedReady: true }),
      ),
    ).toEqual({ action: 'launch' });

    const permissiveManual: LobbyLaunchPolicy<BaseSimConfig> = {
      kind: 'manual',
      requireAllConnectedReady: false,
    };
    expect(
      evaluateLobbyLaunchPolicy(
        permissiveManual,
        makeCtx({ event: 'host_start', readyMask: 0, readyCount: 0, allConnectedReady: false }),
      ),
    ).toEqual({ action: 'launch' });
  });

  it('supports all_ready_auto with connected or full-room thresholds', () => {
    const connectedPolicy: LobbyLaunchPolicy<BaseSimConfig> = {
      kind: 'all_ready_auto',
      minPlayers: 2,
    };
    expect(
      evaluateLobbyLaunchPolicy(
        connectedPolicy,
        makeCtx({
          connectedMask: 0b0001,
          connectedCount: 1,
          readyMask: 0b0001,
          readyCount: 1,
          allConnectedReady: true,
        }),
      ),
    ).toEqual({ action: 'wait' });
    expect(
      evaluateLobbyLaunchPolicy(
        connectedPolicy,
        makeCtx({
          connectedMask: 0b0011,
          connectedCount: 2,
          readyMask: 0b0011,
          readyCount: 2,
          allConnectedReady: true,
        }),
      ),
    ).toEqual({ action: 'launch' });

    const fullRoomPolicy: LobbyLaunchPolicy<BaseSimConfig> = {
      kind: 'all_ready_auto',
      requireFullRoom: true,
    };
    expect(
      evaluateLobbyLaunchPolicy(
        fullRoomPolicy,
        makeCtx({
          connectedCount: 2,
          readyCount: 2,
          allConnectedReady: true,
          allSeatsFilledAndReady: false,
        }),
      ),
    ).toEqual({ action: 'wait' });
    expect(
      evaluateLobbyLaunchPolicy(
        fullRoomPolicy,
        makeCtx({
          connectedMask: 0b1111,
          connectedCount: 4,
          readyMask: 0b1111,
          readyCount: 4,
          allConnectedReady: true,
          allSeatsFilledAndReady: true,
        }),
      ),
    ).toEqual({ action: 'launch' });
  });

  it('runs 60s first-ready -> 5s all-ready countdown without upward resets and cancels when idle/edited', () => {
    const countdownPolicy: LobbyLaunchPolicy<BaseSimConfig> = {
      kind: 'countdown',
      firstReadyCountdownMs: 60_000,
      allReadyCountdownMs: 5_000,
      minPlayersForFastCountdown: 2,
      allowHostInstantStart: true,
    };

    // Solo host readying in a 4P room starts 60s timer (does not prematurely jump to 5s)
    expect(
      evaluateLobbyLaunchPolicy(
        countdownPolicy,
        makeCtx({
          connectedMask: 0b0001,
          connectedCount: 1,
          readyMask: 0b0001,
          readyCount: 1,
          allConnectedReady: true,
        }),
      ),
    ).toEqual({ action: 'countdown', countdownMs: 60_000 });

    // First ready in 2P room starts 60s timer
    expect(
      evaluateLobbyLaunchPolicy(
        countdownPolicy,
        makeCtx({
          connectedMask: 0b0011,
          connectedCount: 2,
          readyMask: 0b0010,
          readyCount: 1,
          allConnectedReady: false,
        }),
      ),
    ).toEqual({ action: 'countdown', countdownMs: 60_000 });

    // 2nd player in 3P room readies up while 41s remain -> keeps 41s (never resets back to 60s)
    expect(
      evaluateLobbyLaunchPolicy(
        countdownPolicy,
        makeCtx({
          connectedMask: 0b0111,
          connectedCount: 3,
          readyMask: 0b0011,
          readyCount: 2,
          allConnectedReady: false,
          currentCountdownMs: 41_000,
        }),
      ),
    ).toEqual({ action: 'countdown', countdownMs: 41_000 });

    // All connected (>=2) ready snaps 41s -> 5s
    expect(
      evaluateLobbyLaunchPolicy(
        countdownPolicy,
        makeCtx({
          connectedMask: 0b0111,
          connectedCount: 3,
          readyMask: 0b0111,
          readyCount: 3,
          allConnectedReady: true,
          currentCountdownMs: 41_000,
        }),
      ),
    ).toEqual({ action: 'countdown', countdownMs: 5_000 });

    // Already under 5s (e.g. 2.5s remaining) never jumps back up to 5s
    expect(
      evaluateLobbyLaunchPolicy(
        countdownPolicy,
        makeCtx({
          connectedMask: 0b0011,
          connectedCount: 2,
          readyMask: 0b0011,
          readyCount: 2,
          allConnectedReady: true,
          currentCountdownMs: 2_500,
        }),
      ),
    ).toEqual({ action: 'countdown', countdownMs: 2_500 });

    // All unready or config edit returns to wait (hibernation-safe)
    expect(
      evaluateLobbyLaunchPolicy(
        countdownPolicy,
        makeCtx({
          readyMask: 0,
          readyCount: 0,
          currentCountdownMs: 25_000,
        }),
      ),
    ).toEqual({ action: 'wait' });

    expect(
      evaluateLobbyLaunchPolicy(
        countdownPolicy,
        makeCtx({
          event: 'config',
          readyMask: 0,
          readyCount: 0,
          currentCountdownMs: 5_000,
        }),
      ),
    ).toEqual({ action: 'wait' });

    // Host instant start launches immediately when enabled
    expect(
      evaluateLobbyLaunchPolicy(
        countdownPolicy,
        makeCtx({ event: 'host_start', readyMask: 0, readyCount: 0 }),
      ),
    ).toEqual({ action: 'launch' });

    // Empty room always returns to wait
    expect(
      evaluateLobbyLaunchPolicy(
        countdownPolicy,
        makeCtx({ connectedMask: 0, connectedCount: 0, readyMask: 0, readyCount: 0 }),
      ),
    ).toEqual({ action: 'wait' });
  });

  it('delegates to custom game policy callbacks', () => {
    const customPolicy: LobbyLaunchPolicy<BaseSimConfig> = {
      kind: 'custom',
      evaluate: (ctx) =>
        ctx.readyCount >= 1
          ? { action: 'countdown', countdownMs: 12_345 }
          : { action: 'wait' },
    };
    expect(
      evaluateLobbyLaunchPolicy(
        customPolicy,
        makeCtx({ readyMask: 0b0001, readyCount: 1 }),
      ),
    ).toEqual({ action: 'countdown', countdownMs: 12_345 });
  });
});
