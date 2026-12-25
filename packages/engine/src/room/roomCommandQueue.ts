import { MAX_COMMANDS_PER_TICK } from '../sim/replayCodec.ts';
import type { BaseSimCommand, BaseSimConfig } from '../sim/types.ts';
import {
  canonicalizeTickCommandsByPlayer,
  encodeBoundedPendingCommandsBlob,
} from './roomHelpers.ts';

const MAX_FUTURE_SCHEDULE_TICKS = 8 as const;

export interface RoomCommandQueueDeps<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
> {
  readonly encodeTickCommands: (
    commands: readonly TCmd[],
    config: TConfig,
  ) => Uint8Array;
  readonly decodeTickCommands: (
    bytes: Uint8Array,
    tick: number,
    config: TConfig,
  ) => TCmd[];
  readonly stampIngressCommand: (
    command: TCmd,
    tick: number,
    seq: number,
    playerSlot: number,
    config: TConfig,
  ) => TCmd;
  readonly mergePausedCommands?: (
    existingPending: readonly TCmd[],
    incoming: readonly TCmd[],
    config: TConfig,
  ) => { readonly nextPending: readonly TCmd[]; readonly changed: boolean };
}

export interface RoomCommandQueueEnqueueInput<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
> {
  readonly playerSlot: number;
  readonly commands: readonly TCmd[];
  readonly currentTick: number;
  readonly isPausedQueue: boolean;
  readonly config: TConfig;
  readonly requestedTick?: number | undefined;
}

export type RoomCommandQueueEnqueueResult<TCmd extends BaseSimCommand> =
  | { readonly kind: 'noop' }
  | { readonly kind: 'scheduled_future' }
  | { readonly kind: 'queued_live' }
  | {
      readonly kind: 'paused_ready';
      readonly targetTick: number;
      readonly commands: TCmd[];
      readonly pendingBlob: Uint8Array | null;
      readonly commit: () => void;
    };

/**
 * Pure per-room pending & future-scheduled authoritative command queue extracted
 * from `LockstepRoomCore` (`0` SQL/network side effects).
 */
export class RoomCommandQueue<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
> {
  private readonly deps: RoomCommandQueueDeps<TConfig, TCmd>;
  private pendingCommands: TCmd[] = [];
  private nextPendingSeq = 0;
  private pendingPausedMergedCount = 0;
  private readonly scheduledFutureCommands = new Map<number, TCmd[]>();

  public constructor(deps: RoomCommandQueueDeps<TConfig, TCmd>) {
    this.deps = deps;
  }

  public get pendingCount(): number {
    return this.pendingCommands.length;
  }

  public get hasScheduledFuture(): boolean {
    return this.scheduledFutureCommands.size > 0;
  }

  public clear(): void {
    this.pendingCommands = [];
    this.nextPendingSeq = 0;
    this.pendingPausedMergedCount = 0;
    this.scheduledFutureCommands.clear();
  }

  public restoreFromBlob(
    pendingCommandsBlob: Uint8Array | null,
    nextTick: number,
    paused: boolean,
    config: TConfig,
  ): void {
    if (pendingCommandsBlob !== null) {
      const restored = this.deps.decodeTickCommands(
        pendingCommandsBlob,
        nextTick,
        config,
      );
      this.pendingCommands = restored;
      this.nextPendingSeq = restored.length >>> 0;
      this.pendingPausedMergedCount =
        paused && this.deps.mergePausedCommands !== undefined
          ? restored.length
          : 0;
    } else {
      this.pendingCommands = [];
      this.nextPendingSeq = 0;
      this.pendingPausedMergedCount = 0;
    }
    this.scheduledFutureCommands.clear();
  }

  public getCanonicalPending(targetTick: number): TCmd[] {
    return canonicalizeTickCommandsByPlayer(
      this.pendingCommands,
      targetTick,
      this.pendingPausedMergedCount,
    );
  }

  public encodePendingBlob(
    targetTick: number,
    config: TConfig,
  ): Uint8Array | null {
    if (this.pendingCommands.length === 0) {
      return null;
    }
    return encodeBoundedPendingCommandsBlob(
      this.getCanonicalPending(targetTick),
      config,
      (cmds, cfg) => this.deps.encodeTickCommands(cmds, cfg),
    );
  }

  public drainFutureIntoPending(targetTick: number, config: TConfig): void {
    if (this.scheduledFutureCommands.size === 0) {
      return;
    }
    const futureTicks = Array.from(this.scheduledFutureCommands.keys()).sort(
      (a, b) => a - b,
    );
    const allDrained: TCmd[] = [...this.pendingCommands];
    for (let i = 0; i < futureTicks.length; i++) {
      const tick = futureTicks[i];
      if (tick === undefined) continue;
      const bucket = this.scheduledFutureCommands.get(tick);
      if (bucket === undefined) continue;
      for (let j = 0; j < bucket.length; j++) {
        const cmd = bucket[j];
        if (cmd !== undefined) {
          allDrained.push(cmd);
        }
      }
    }

    // Fast path: encode all drained commands in a single O(N) check
    if (allDrained.length <= MAX_COMMANDS_PER_TICK) {
      const canonicalAll = canonicalizeTickCommandsByPlayer(
        allDrained,
        targetTick,
        this.pendingPausedMergedCount,
      );
      try {
        encodeBoundedPendingCommandsBlob(canonicalAll, config, (cmds, cfg) =>
          this.deps.encodeTickCommands(cmds, cfg),
        );
        this.scheduledFutureCommands.clear();
        this.pendingCommands = canonicalAll;
        this.nextPendingSeq = canonicalAll.length >>> 0;
        return;
      } catch {
        // Fall through to chronological prefix truncation below
      }
    }

    // Slow path: retain the longest chronological prefix that fits within tick & byte caps
    const merged: TCmd[] = [...this.pendingCommands];
    outer: for (let i = 0; i < futureTicks.length; i++) {
      const tick = futureTicks[i];
      if (tick === undefined) continue;
      const bucket = this.scheduledFutureCommands.get(tick);
      if (bucket === undefined) continue;
      for (let j = 0; j < bucket.length; j++) {
        if (merged.length >= MAX_COMMANDS_PER_TICK) {
          break outer;
        }
        const cmd = bucket[j];
        if (cmd === undefined) continue;
        const nextCandidate = canonicalizeTickCommandsByPlayer(
          [...merged, cmd],
          targetTick,
          this.pendingPausedMergedCount,
        );
        try {
          encodeBoundedPendingCommandsBlob(nextCandidate, config, (cmds, cfg) =>
            this.deps.encodeTickCommands(cmds, cfg),
          );
          merged.push(cmd);
        } catch {
          // Stop at first overflow so later ticks cannot jump ahead of dropped commands
          break outer;
        }
      }
    }
    this.scheduledFutureCommands.clear();
    this.pendingCommands = canonicalizeTickCommandsByPlayer(
      merged,
      targetTick,
      this.pendingPausedMergedCount,
    );
    this.nextPendingSeq = this.pendingCommands.length >>> 0;
  }

  public enqueue(
    input: RoomCommandQueueEnqueueInput<TConfig, TCmd>,
  ): RoomCommandQueueEnqueueResult<TCmd> {
    const {
      playerSlot,
      commands,
      currentTick,
      isPausedQueue,
      config,
      requestedTick,
    } = input;
    if (commands.length === 0) {
      return { kind: 'noop' };
    }
    const nextTick = (currentTick + 1) >>> 0;
    const targetTick =
      !isPausedQueue && requestedTick !== undefined && requestedTick > nextTick
        ? (Math.min(
            requestedTick >>> 0,
            (nextTick + MAX_FUTURE_SCHEDULE_TICKS) >>> 0,
          ) >>> 0)
        : nextTick;

    if (targetTick > nextTick) {
      const existingFuture = this.scheduledFutureCommands.get(targetTick) ?? [];
      const incomingFuture: TCmd[] = [];
      let futureSeq = existingFuture.length >>> 0;
      for (let i = 0; i < commands.length; i++) {
        const cmd = commands[i];
        if (cmd === undefined) continue;
        const stamped = this.deps.stampIngressCommand(
          cmd,
          targetTick,
          futureSeq,
          playerSlot,
          config,
        );
        futureSeq = (futureSeq + 1) >>> 0;
        incomingFuture.push(stamped);
      }
      if (incomingFuture.length === 0) {
        return { kind: 'noop' };
      }
      if (existingFuture.length + incomingFuture.length > MAX_COMMANDS_PER_TICK) {
        throw new RangeError(
          `Pending tick command count exceeds MAX_COMMANDS_PER_TICK (${MAX_COMMANDS_PER_TICK})`,
        );
      }
      const canonicalFuture = canonicalizeTickCommandsByPlayer(
        [...existingFuture, ...incomingFuture],
        targetTick,
      );
      encodeBoundedPendingCommandsBlob(canonicalFuture, config, (cmds, cfg) =>
        this.deps.encodeTickCommands(cmds, cfg),
      );
      this.scheduledFutureCommands.set(targetTick, canonicalFuture);
      return { kind: 'scheduled_future' };
    }

    const incomingStamped: TCmd[] = [];
    let candidateSeq = this.nextPendingSeq;
    for (let i = 0; i < commands.length; i++) {
      const cmd = commands[i];
      if (cmd === undefined) continue;
      const seq = candidateSeq;
      candidateSeq = (candidateSeq + 1) >>> 0;
      const stamped = this.deps.stampIngressCommand(
        cmd,
        targetTick,
        seq,
        playerSlot,
        config,
      );
      incomingStamped.push(stamped);
    }

    if (incomingStamped.length === 0) {
      return { kind: 'noop' };
    }

    let candidatePending: readonly TCmd[];
    let nextPausedMergedCount = this.pendingPausedMergedCount;
    if (isPausedQueue && this.deps.mergePausedCommands !== undefined) {
      const merged = this.deps.mergePausedCommands(
        this.pendingCommands,
        incomingStamped,
        config,
      );
      if (merged.nextPending.length > MAX_COMMANDS_PER_TICK) {
        throw new RangeError(
          `Pending tick command count exceeds MAX_COMMANDS_PER_TICK (${MAX_COMMANDS_PER_TICK})`,
        );
      }
      if (!merged.changed) {
        return { kind: 'noop' };
      }
      candidatePending = merged.nextPending;
      nextPausedMergedCount = merged.nextPending.length;
    } else {
      if (
        this.pendingCommands.length + incomingStamped.length >
        MAX_COMMANDS_PER_TICK
      ) {
        throw new RangeError(
          `Pending tick command count exceeds MAX_COMMANDS_PER_TICK (${MAX_COMMANDS_PER_TICK})`,
        );
      }
      candidatePending = [...this.pendingCommands, ...incomingStamped];
    }

    const canonicalNext = canonicalizeTickCommandsByPlayer(
      candidatePending,
      targetTick,
      nextPausedMergedCount,
    );
    const pendingBlob =
      canonicalNext.length === 0
        ? null
        : encodeBoundedPendingCommandsBlob(canonicalNext, config, (cmds, cfg) =>
            this.deps.encodeTickCommands(cmds, cfg),
          );

    if (isPausedQueue) {
      return {
        kind: 'paused_ready',
        targetTick,
        commands: canonicalNext,
        pendingBlob,
        commit: () => {
          this.pendingCommands = canonicalNext;
          this.nextPendingSeq = canonicalNext.length >>> 0;
          this.pendingPausedMergedCount = nextPausedMergedCount;
        },
      };
    }

    this.pendingCommands = canonicalNext;
    this.nextPendingSeq = canonicalNext.length >>> 0;
    this.pendingPausedMergedCount = nextPausedMergedCount;
    return { kind: 'queued_live' };
  }

  public peekClosedTickCommands(closedTick: number): TCmd[] {
    if (this.pendingCommands.length === 0) {
      return [];
    }
    return canonicalizeTickCommandsByPlayer(
      this.pendingCommands,
      closedTick,
      this.pendingPausedMergedCount,
    );
  }

  public advanceAfterTickClosed(closedTick: number): void {
    this.pendingPausedMergedCount = 0;
    const nextQueuedTick = (closedTick + 1) >>> 0;
    const promoted = this.scheduledFutureCommands.get(nextQueuedTick);
    if (promoted !== undefined) {
      this.scheduledFutureCommands.delete(nextQueuedTick);
      this.pendingCommands = promoted;
      this.nextPendingSeq = promoted.length >>> 0;
    } else {
      this.pendingCommands = [];
      this.nextPendingSeq = 0;
    }
  }
}
