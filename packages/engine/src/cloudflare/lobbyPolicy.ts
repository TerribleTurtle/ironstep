import type { BaseSimConfig } from '../sim/types.ts';

export type LobbyPolicyEvent =
  | 'join'
  | 'ready'
  | 'config'
  | 'disconnect'
  | 'host_start';

export interface LobbyPolicyDecision {
  readonly action: 'wait' | 'countdown' | 'launch';
  readonly countdownMs?: number;
}

export interface LobbyPolicyContext<TConfig extends BaseSimConfig> {
  readonly config: TConfig;
  readonly playerCount: number;
  readonly connectedMask: number;
  readonly connectedCount: number;
  readonly readyMask: number;
  readonly readyCount: number;
  readonly allConnectedReady: boolean;
  readonly allSeatsFilledAndReady: boolean;
  readonly currentCountdownMs: number;
  readonly event: LobbyPolicyEvent;
  readonly actorSlot: number;
}

export interface LobbyConfigValidationContext<TConfig extends BaseSimConfig> {
  readonly currentConfig: TConfig;
  readonly maxClaimedSlot: number;
  readonly connectedMask: number;
}

export type LobbyLaunchPolicy<TConfig extends BaseSimConfig> =
  | {
      readonly kind: 'manual';
      readonly requireAllConnectedReady?: boolean;
    }
  | {
      readonly kind: 'all_ready_auto';
      readonly requireFullRoom?: boolean;
      readonly minPlayers?: number;
    }
  | {
      readonly kind: 'countdown';
      readonly firstReadyCountdownMs: number;
      readonly allReadyCountdownMs: number;
      readonly minPlayersForFastCountdown?: number;
      readonly allowHostInstantStart?: boolean;
    }
  | {
      readonly kind: 'custom';
      readonly evaluate: (
        ctx: LobbyPolicyContext<TConfig>,
      ) => LobbyPolicyDecision;
    };

export const DEFAULT_LOBBY_POLICY: LobbyLaunchPolicy<BaseSimConfig> = Object.freeze({
  kind: 'manual',
  requireAllConnectedReady: true,
});

export function evaluateLobbyLaunchPolicy<TConfig extends BaseSimConfig>(
  policy: LobbyLaunchPolicy<TConfig>,
  ctx: LobbyPolicyContext<TConfig>,
): LobbyPolicyDecision {
  if (ctx.connectedCount <= 0) {
    return { action: 'wait' };
  }

  switch (policy.kind) {
    case 'manual': {
      if (ctx.event !== 'host_start') {
        return { action: 'wait' };
      }
      const requireReady = policy.requireAllConnectedReady !== false;
      if (!requireReady || ctx.allConnectedReady || ctx.connectedCount <= 1) {
        return { action: 'launch' };
      }
      return { action: 'wait' };
    }

    case 'all_ready_auto': {
      const requireFull = policy.requireFullRoom === true;
      if (requireFull) {
        return ctx.allSeatsFilledAndReady
          ? { action: 'launch' }
          : { action: 'wait' };
      }
      const minPlayers = Math.max(
        1,
        Math.min(ctx.playerCount, Math.trunc(policy.minPlayers ?? 1)),
      );
      if (ctx.allConnectedReady && ctx.connectedCount >= minPlayers) {
        return { action: 'launch' };
      }
      return { action: 'wait' };
    }

    case 'countdown': {
      if (ctx.event === 'host_start') {
        return policy.allowHostInstantStart !== false
          ? { action: 'launch' }
          : ctx.currentCountdownMs > 0
            ? { action: 'countdown', countdownMs: ctx.currentCountdownMs }
            : { action: 'wait' };
      }

      if (ctx.event === 'config' || ctx.readyCount <= 0) {
        return { action: 'wait' };
      }

      const firstMs = Math.max(1, Math.trunc(policy.firstReadyCountdownMs));
      const allReadyMs = Math.max(1, Math.trunc(policy.allReadyCountdownMs));
      const fastMin = Math.max(
        1,
        Math.min(
          ctx.playerCount,
          Math.trunc(policy.minPlayersForFastCountdown ?? 2),
        ),
      );
      const qualifiesForFast =
        ctx.allConnectedReady &&
        (ctx.connectedCount >= fastMin || ctx.connectedCount >= ctx.playerCount);

      if (qualifiesForFast) {
        const clamped =
          ctx.currentCountdownMs > 0
            ? Math.min(ctx.currentCountdownMs, allReadyMs)
            : allReadyMs;
        return { action: 'countdown', countdownMs: clamped };
      }

      if (ctx.currentCountdownMs > 0) {
        // Preserve active countdown rather than resetting back up on later join/ready
        return { action: 'countdown', countdownMs: ctx.currentCountdownMs };
      }

      return { action: 'countdown', countdownMs: firstMs };
    }

    case 'custom': {
      return policy.evaluate(ctx);
    }
  }
}
