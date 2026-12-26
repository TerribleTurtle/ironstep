import { NET_TUNING } from '../protocol/index.ts';
import type {
  CatchupSnapshotCompression,
  CatchupTickEntry,
  RoomCatchupBundle,
  RoomCatchupRewindProposal,
  RoomSafeSpotRecord,
  ServerRewindProposalPayload,
} from '../protocol/index.ts';
import type { BaseSimCommand, BaseSimConfig } from '../sim/types.ts';
import type { RoomFetchFn } from './browserSocket.ts';

export interface PendingHydrationGate {
  readonly expectedSessionId: number;
  inStartCall: boolean;
  syncSettledSessionId: number | null;
  settled: boolean;
  readonly resolve: () => void;
  readonly reject: (err: Error) => void;
}

/**
 * Coordinates synchronous-vs-asynchronous simulation host session startup.
 *
 * Synchronous hosts (e.g. `DirectSimHost` or in-memory test hosts) emit their
 * initial frame or error *before* `startSessionFn()` returns `actualSessionId`.
 * Pre-arming a predicted session id before calling `startSessionFn()` lets both
 * sync and async hosts settle cleanly without losing notifications or leaking
 * unhandled rejections on cancellation.
 */
export class HydrationGate {
  private pending: PendingHydrationGate | null = null;

  public isPending(): boolean {
    return this.pending !== null && !this.pending.settled;
  }

  public run(
    getPreviousSessionId: () => number,
    startSessionFn: () => number,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const outcome: {
        state: 'pending' | 'resolved' | 'rejected';
        error: Error | null;
      } = {
        state: 'pending',
        error: null,
      };
      let gateRef: PendingHydrationGate | null = null;

      const prevSession = getPreviousSessionId();
      const predictedSession = ((prevSession + 1) >>> 0) || 1;
      const activeGate: PendingHydrationGate = {
        expectedSessionId: predictedSession,
        inStartCall: true,
        syncSettledSessionId: null,
        settled: false,
        resolve: () => {
          if (gateRef !== null) {
            resolve();
          } else {
            outcome.state = 'resolved';
          }
        },
        reject: (err) => {
          if (gateRef !== null) {
            reject(err);
          } else {
            outcome.state = 'rejected';
            outcome.error = err;
          }
        },
      };
      this.pending = activeGate;

      let actualSessionId: number;
      try {
        actualSessionId = startSessionFn();
      } catch (err: unknown) {
        activeGate.inStartCall = false;
        this.pending = null;
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      activeGate.inStartCall = false;

      if (activeGate.settled) {
        this.pending = null;
        if (outcome.state === 'resolved') {
          resolve();
        } else if (outcome.error !== null) {
          reject(outcome.error);
        }
        return;
      }
      if (activeGate.syncSettledSessionId === actualSessionId) {
        this.pending = null;
        resolve();
        return;
      }

      gateRef = {
        expectedSessionId: actualSessionId,
        inStartCall: false,
        syncSettledSessionId: null,
        settled: false,
        resolve,
        reject,
      };
      this.pending = gateRef;
    });
  }

  public settle(sessionId: number): boolean {
    if (this.pending === null || this.pending.settled) {
      return false;
    }
    if (sessionId === this.pending.expectedSessionId) {
      this.pending.settled = true;
      const gate = this.pending;
      this.pending = null;
      gate.resolve();
      return true;
    }
    if (this.pending.inStartCall) {
      this.pending.syncSettledSessionId = sessionId;
    }
    return false;
  }

  public reject(message: string): boolean {
    if (this.pending !== null && !this.pending.settled) {
      this.pending.settled = true;
      const gate = this.pending;
      this.pending = null;
      gate.reject(new Error(message));
      return true;
    }
    return false;
  }

  public cancel(rejectMessage?: string): void {
    if (this.pending !== null && !this.pending.settled) {
      this.pending.settled = true;
      const gate = this.pending;
      this.pending = null;
      if (rejectMessage !== undefined) {
        gate.reject(new Error(rejectMessage));
      }
    } else {
      this.pending = null;
    }
  }
}

export function deduplicateSafeSpots(
  spots: readonly RoomSafeSpotRecord[],
): RoomSafeSpotRecord[] {
  const seen = new Set<number>();
  const out: RoomSafeSpotRecord[] = [];
  for (let i = 0; i < spots.length; i++) {
    const spot = spots[i];
    if (spot === undefined || seen.has(spot.id)) continue;
    seen.add(spot.id);
    out.push(spot);
    if (out.length >= NET_TUNING.maxSafeSpots) break;
  }
  return out;
}

export function normalizeCatchupRewindProposal(
  proposal: RoomCatchupRewindProposal | null,
): ServerRewindProposalPayload | null {
  if (proposal === null) {
    return null;
  }
  return {
    proposerSlot: proposal.proposerSlot,
    votesRequired: proposal.votesRequired,
    votedMask: proposal.votedMask,
    ...(proposal.declinedMask !== 0
      ? { declinedMask: proposal.declinedMask }
      : {}),
    ...(proposal.pause !== undefined ? { pause: proposal.pause } : {}),
    ...(proposal.reason !== undefined ? { reason: proposal.reason } : {}),
    branchId: proposal.branchId,
    targetTick: proposal.targetTick,
  };
}

export interface FetchCatchupBundleOptions<
  TConfig,
  TCmd extends BaseSimCommand,
  TMatchStatus extends number,
> {
  readonly baseOrigin: string;
  readonly fetchFn: RoomFetchFn;
  readonly decodeCatchupBundle: (
    bytes: Uint8Array,
  ) => RoomCatchupBundle<TConfig, TCmd, TMatchStatus>;
  readonly roomId: string;
  readonly ignoreSnapshots: boolean;
  readonly fromTick?: number | undefined;
  readonly snapshotCompression?: CatchupSnapshotCompression | undefined;
  readonly sessionToken?: string | null | undefined;
}

export async function fetchCatchupBundle<
  TConfig,
  TCmd extends BaseSimCommand,
  TMatchStatus extends number,
>(
  options: FetchCatchupBundleOptions<TConfig, TCmd, TMatchStatus>,
): Promise<RoomCatchupBundle<TConfig, TCmd, TMatchStatus>> {
  const url = new URL(
    `${options.baseOrigin}/api/rooms/${encodeURIComponent(options.roomId)}/catchup`,
  );
  if (options.ignoreSnapshots) {
    url.searchParams.set('ignoreSnapshots', '1');
  } else if (options.snapshotCompression === 'lz4') {
    url.searchParams.set('snapshotCompression', options.snapshotCompression);
  }
  if (options.fromTick !== undefined) {
    url.searchParams.set('fromTick', String(options.fromTick));
  }
  const hasToken =
    options.sessionToken !== undefined &&
    options.sessionToken !== null &&
    options.sessionToken.length > 0;
  const res = hasToken
    ? await options.fetchFn(url.toString(), {
        headers: { Authorization: `Bearer ${options.sessionToken}` },
      })
    : await options.fetchFn(url.toString());
  if (!res.ok) {
    throw new Error(`Failed to fetch catch-up bundle (${res.status})`);
  }
  const buf = await res.arrayBuffer();
  return options.decodeCatchupBundle(new Uint8Array(buf));
}

export interface HydrateFromTickZeroHooks<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TMatchStatus extends number,
> {
  readonly getPreviousSessionId: () => number;
  readonly initHostSession: (
    seed: number,
    config: TConfig,
    paused: boolean,
  ) => number;
  readonly pushRemoteBranch: (
    branchId: number,
    targetTick: number,
    paused: boolean,
  ) => void;
  readonly pushRemoteCatchup: (
    branchId: number,
    entries: readonly CatchupTickEntry<TCmd>[],
  ) => void;
  readonly expandCatchupTickEntries: (
    bundle: RoomCatchupBundle<TConfig, TCmd, TMatchStatus>,
    startAfterTick: number,
  ) => CatchupTickEntry<TCmd>[];
  readonly onClearConfirmedHashes: () => void;
  readonly onClearLatestHashes: () => void;
}

export interface HydrateCatchupBundleHooks<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TMatchStatus extends number,
> extends HydrateFromTickZeroHooks<TConfig, TCmd, TMatchStatus> {
  readonly initHostFromSnapshotSession: (
    seed: number,
    config: TConfig,
    options: {
      readonly snapshotTick: number;
      readonly snapshot: Uint8Array;
      readonly expectedRootHash: number;
      readonly branchId: number;
      readonly catchupTicks: readonly CatchupTickEntry<TCmd>[];
      readonly paused: boolean;
    },
  ) => number;
  readonly isEpochCurrent: () => boolean;
  readonly hasActiveSocket: () => boolean;
  readonly onSnapshotFallback: () => void;
  readonly fetchFallbackBundle: () => Promise<
    RoomCatchupBundle<TConfig, TCmd, TMatchStatus>
  >;
}

export type BundleHydrationResult<TCmd extends BaseSimCommand> =
  | { readonly status: 'aborted' }
  | {
      readonly status: 'hydrated';
      readonly hydratedSnapshotTick: number | null;
      readonly appliedTick: number;
      readonly pausedPendingCommands: readonly TCmd[] | null;
    };

export async function hydrateFromTickZero<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TMatchStatus extends number,
>(
  gate: HydrationGate,
  bundle: RoomCatchupBundle<TConfig, TCmd, TMatchStatus>,
  hooks: HydrateFromTickZeroHooks<TConfig, TCmd, TMatchStatus>,
): Promise<void> {
  hooks.onClearConfirmedHashes();
  await gate.run(hooks.getPreviousSessionId, () =>
    hooks.initHostSession(bundle.seed, bundle.config, bundle.paused),
  );
  if (bundle.branchId > 0) {
    hooks.onClearLatestHashes();
    hooks.pushRemoteBranch(bundle.branchId, 0, bundle.paused);
  }
  if (bundle.currentTick > 0) {
    hooks.onClearLatestHashes();
    const entries = hooks.expandCatchupTickEntries(bundle, 0);
    hooks.pushRemoteCatchup(bundle.branchId, entries);
  }
}

function extractPausedPendingCommands<
  TConfig,
  TCmd extends BaseSimCommand,
  TMatchStatus extends number,
>(
  bundle: RoomCatchupBundle<TConfig, TCmd, TMatchStatus>,
): readonly TCmd[] | null {
  if (
    bundle.paused &&
    bundle.pendingCommands !== undefined &&
    bundle.pendingCommands.length > 0
  ) {
    return bundle.pendingCommands;
  }
  return null;
}

export async function hydrateCatchupBundle<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TMatchStatus extends number,
>(
  gate: HydrationGate,
  bundle: RoomCatchupBundle<TConfig, TCmd, TMatchStatus>,
  hooks: HydrateCatchupBundleHooks<TConfig, TCmd, TMatchStatus>,
): Promise<BundleHydrationResult<TCmd>> {
  if (bundle.snapshot !== null) {
    const snap = bundle.snapshot;
    const catchupTicks = hooks.expandCatchupTickEntries(bundle, snap.tick);
    try {
      await gate.run(hooks.getPreviousSessionId, () =>
        hooks.initHostFromSnapshotSession(bundle.seed, bundle.config, {
          snapshotTick: snap.tick,
          snapshot: snap.stateBlob,
          expectedRootHash: snap.rootHash,
          branchId: bundle.branchId,
          catchupTicks,
          paused: bundle.paused,
        }),
      );
      return {
        status: 'hydrated',
        hydratedSnapshotTick: snap.tick,
        appliedTick: bundle.currentTick,
        pausedPendingCommands: extractPausedPendingCommands(bundle),
      };
    } catch (snapErr: unknown) {
      if (!hooks.isEpochCurrent()) {
        return { status: 'aborted' };
      }
      if (!hooks.hasActiveSocket()) {
        throw snapErr;
      }
      hooks.onSnapshotFallback();
      const fallbackBundle = await hooks.fetchFallbackBundle();
      if (!hooks.isEpochCurrent() || !hooks.hasActiveSocket()) {
        return { status: 'aborted' };
      }
      await hydrateFromTickZero(gate, fallbackBundle, hooks);
      return {
        status: 'hydrated',
        hydratedSnapshotTick: null,
        appliedTick: fallbackBundle.currentTick,
        pausedPendingCommands: extractPausedPendingCommands(fallbackBundle),
      };
    }
  }

  await hydrateFromTickZero(gate, bundle, hooks);
  return {
    status: 'hydrated',
    hydratedSnapshotTick: null,
    appliedTick: bundle.currentTick,
    pausedPendingCommands: extractPausedPendingCommands(bundle),
  };
}
