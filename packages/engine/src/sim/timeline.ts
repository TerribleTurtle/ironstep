import { cloneStateDigest } from './hash.ts';
import type { BaseSimCommand, StateDigest } from './types.ts';

export interface TimelineSnapshot {
  readonly tick: number;
  readonly branchId: number;
  readonly bytes: Uint8Array;
  readonly hashes: StateDigest;
}

export const DEFAULT_TIMELINE_MAX_TOTAL_SNAPSHOT_BYTES = 16_777_216 as const;

export interface TimelineOptions {
  readonly maxSnapshots?: number;
  /** Optional byte budget for non-floor ring snapshots (defaults to `16 MiB`; evicts oldest ring snapshots to stay within budget). */
  readonly maxTotalSnapshotBytes?: number;
  readonly initialBranchId?: number;
}

export interface RewindPlan<TCmd extends BaseSimCommand> {
  readonly branchId: number;
  readonly targetTick: number;
  readonly baseSnapshot: TimelineSnapshot | null;
  readonly replayFromTick: number;
  readonly replayToTick: number;
  readonly commands: readonly TCmd[];
}

const EMPTY_COMMANDS: readonly never[] = Object.freeze([]);

/** Canonical deterministic lockstep ordering: unsigned (tick, seq, playerId) via overflow-safe < / >. */
export function compareCommands(a: BaseSimCommand, b: BaseSimCommand): number {
  const aTick = a.tick >>> 0;
  const bTick = b.tick >>> 0;
  if (aTick !== bTick) return aTick < bTick ? -1 : 1;
  const aSeq = a.seq >>> 0;
  const bSeq = b.seq >>> 0;
  if (aSeq !== bSeq) return aSeq < bSeq ? -1 : 1;
  const aPlayer = a.playerId >>> 0;
  const bPlayer = b.playerId >>> 0;
  if (aPlayer !== bPlayer) return aPlayer < bPlayer ? -1 : 1;
  return 0;
}

/**
 * Deterministic command log, binary snapshot ring buffer, and branchId rewind manager.
 * Stores commands in canonical sorted order without Map/Set iteration.
 */
export class Timeline<TCmd extends BaseSimCommand> {
  private readonly maxSnapshots: number;
  private readonly maxTotalSnapshotBytes: number;
  private _branchId: number;
  private _minReplayableTick = 0;
  private commands: TCmd[] = [];
  private floorSnapshot: TimelineSnapshot | null = null;
  private ringSnapshots: TimelineSnapshot[] = [];
  private ringTotalBytes = 0;
  private snapshotByteEvictions = 0;

  public constructor(options: TimelineOptions = {}) {
    const maxSnapshots = options.maxSnapshots ?? 64;
    if (!Number.isInteger(maxSnapshots) || maxSnapshots < 1) {
      throw new RangeError(`Timeline maxSnapshots must be >= 1, got ${maxSnapshots}`);
    }
    const maxTotalSnapshotBytes =
      options.maxTotalSnapshotBytes ?? DEFAULT_TIMELINE_MAX_TOTAL_SNAPSHOT_BYTES;
    if (!Number.isInteger(maxTotalSnapshotBytes) || maxTotalSnapshotBytes < 1) {
      throw new RangeError(
        `Timeline maxTotalSnapshotBytes must be >= 1, got ${maxTotalSnapshotBytes}`,
      );
    }
    this.maxSnapshots = maxSnapshots;
    this.maxTotalSnapshotBytes = maxTotalSnapshotBytes;
    this._branchId = (options.initialBranchId ?? 0) >>> 0;
  }

  public get branchId(): number {
    return this._branchId;
  }

  /** Earliest tick safe to seek/branch back to (`0` on genesis boot, `snapshotTick` on late-join hydration). */
  public get minReplayableTick(): number {
    return this._minReplayableTick;
  }

  public isCurrentBranch(branchId: number): boolean {
    return (branchId >>> 0) === this._branchId;
  }

  /**
   * Accept a command only if its packet branchId matches the active branch.
   * Silently drops stale-branch packets and returns false.
   */
  public acceptCommand(packetBranchId: number, command: TCmd): boolean {
    if (!this.isCurrentBranch(packetBranchId)) {
      return false;
    }
    this.recordCommand(command);
    return true;
  }

  /** Insert a command into the active branch log maintaining canonical (tick, seq, playerId) order. */
  public recordCommand(command: TCmd): void {
    const list = this.commands;
    const len = list.length;
    if (len === 0) {
      list.push(command);
      return;
    }

    const last = list[len - 1];
    if (last !== undefined && compareCommands(last, command) <= 0) {
      list.push(command);
      return;
    }

    // Binary search upper bound to preserve stable insertion order on exact ties
    let lo = 0;
    let hi = len;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const item = list[mid];
      if (item !== undefined && compareCommands(item, command) <= 0) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    list.splice(lo, 0, command);
  }

  /** Insert multiple commands in canonical order. */
  public recordCommands(commands: readonly TCmd[]): void {
    for (let i = 0; i < commands.length; i++) {
      const cmd = commands[i];
      if (cmd !== undefined) {
        this.recordCommand(cmd);
      }
    }
  }

  /** Return all commands at `tick` in canonical order (returns shared empty array if none). */
  public getCommandsForTick(tick: number): readonly TCmd[] {
    const target = tick >>> 0;
    const start = this.lowerBoundTick(target);
    const list = this.commands;
    const first = list[start];
    if (first === undefined || (first.tick >>> 0) !== target) {
      return EMPTY_COMMANDS;
    }
    const end = this.upperBoundTick(target);
    return list.slice(start, end);
  }

  /** Return all commands with tick in [fromTickInclusive, toTickInclusive]. */
  public getCommandsInRange(
    fromTickInclusive: number,
    toTickInclusive: number,
  ): TCmd[] {
    const fromU32 = fromTickInclusive < 0 ? 0 : fromTickInclusive >>> 0;
    const toU32 = toTickInclusive < 0 ? -1 : toTickInclusive >>> 0;
    if (toU32 < fromU32) {
      return [];
    }
    const start = this.lowerBoundTick(fromU32);
    const end = this.upperBoundTick(toU32);
    return this.commands.slice(start, end);
  }

  /** Return a flattened copy of all active-branch commands in canonical order. */
  public getAllCommands(): TCmd[] {
    return this.commands.slice();
  }

  /**
   * Reset the timeline to a verified remote/late-join snapshot at `tick`,
   * pinning a non-evictable floor snapshot so ring eviction or seeks can never
   * fall back to an empty-command tick-0 genesis init.
   */
  public hydrateFromSnapshot(
    tick: number,
    bytes: Uint8Array,
    hashes: StateDigest,
    branchId = 0,
  ): void {
    if (!Number.isInteger(tick) || tick < 0 || tick > 0xffffffff) {
      throw new RangeError(`Timeline.hydrateFromSnapshot invalid tick: ${tick}`);
    }
    if (!Number.isInteger(branchId) || branchId < 0 || branchId > 0xffffffff) {
      throw new RangeError(`Timeline.hydrateFromSnapshot invalid branchId: ${branchId}`);
    }

    const nextBranch = branchId >>> 0;
    const floorTick = tick >>> 0;
    this.commands.length = 0;
    this.ringSnapshots.length = 0;
    this.ringTotalBytes = 0;
    this.snapshotByteEvictions = 0;
    this._branchId = nextBranch;
    this._minReplayableTick = floorTick;
    this.floorSnapshot = {
      tick: floorTick,
      branchId: nextBranch,
      bytes: bytes.slice(),
      hashes: cloneStateDigest(hashes),
    };
  }

  /**
   * Save a defensive copy of a binary snapshot at `tick`.
   * `minReplayableTick` (`0` by default) is pinned as the non-evictable floor snapshot;
   * subsequent snapshots live in a bounded ring buffer.
   */
  public saveSnapshot(
    tick: number,
    bytes: Uint8Array,
    hashes: StateDigest,
  ): void {
    if (!Number.isInteger(tick) || tick < this._minReplayableTick || tick > 0xffffffff) {
      throw new RangeError(
        `Timeline.saveSnapshot invalid tick: ${tick} (minReplayableTick=${this._minReplayableTick})`,
      );
    }

    const normalizedTick = tick >>> 0;
    const snap: TimelineSnapshot = {
      tick: normalizedTick,
      branchId: this._branchId,
      bytes: bytes.slice(),
      hashes: cloneStateDigest(hashes),
    };

    if (normalizedTick === this._minReplayableTick) {
      this.floorSnapshot = snap;
      return;
    }

    if (snap.bytes.byteLength > this.maxTotalSnapshotBytes) {
      // Never wipe valid historical ring snapshots when a single snapshot exceeds the ring byte cap
      this.snapshotByteEvictions += 1;
      return;
    }

    const ring = this.ringSnapshots;
    // Update in place if same tick exists, otherwise insert in ascending tick order
    let idx = ring.length;
    let replaced = false;
    for (let i = ring.length - 1; i >= 0; i--) {
      const existing = ring[i];
      if (existing === undefined) continue;
      if (existing.tick === normalizedTick) {
        this.ringTotalBytes =
          this.ringTotalBytes - existing.bytes.byteLength + snap.bytes.byteLength;
        ring[i] = snap;
        replaced = true;
        break;
      }
      if (existing.tick < normalizedTick) {
        idx = i + 1;
        break;
      }
      idx = i;
    }
    if (!replaced) {
      ring.splice(idx, 0, snap);
      this.ringTotalBytes += snap.bytes.byteLength;
    }

    while (ring.length > this.maxSnapshots) {
      const evicted = ring.shift();
      if (evicted !== undefined) {
        this.ringTotalBytes = Math.max(
          0,
          this.ringTotalBytes - evicted.bytes.byteLength,
        );
      }
    }
    while (ring.length > 0 && this.ringTotalBytes > this.maxTotalSnapshotBytes) {
      const evicted = ring.shift();
      if (evicted !== undefined) {
        this.ringTotalBytes = Math.max(
          0,
          this.ringTotalBytes - evicted.bytes.byteLength,
        );
        this.snapshotByteEvictions += 1;
      }
    }
  }

  /** Find the latest stored snapshot with tick <= targetTick, or null if none exists. */
  public findNearestSnapshot(targetTick: number): TimelineSnapshot | null {
    if (targetTick < this._minReplayableTick) {
      return null;
    }
    const ring = this.ringSnapshots;
    for (let i = ring.length - 1; i >= 0; i--) {
      const snap = ring[i];
      if (snap !== undefined && snap.tick <= targetTick) {
        return snap;
      }
    }
    if (this.floorSnapshot !== null && this.floorSnapshot.tick <= targetTick) {
      return this.floorSnapshot;
    }
    return null;
  }

  /** Return the total number of stored snapshots (pinned floor + ring buffer) in O(1). */
  public getSnapshotCount(): number {
    return this.ringSnapshots.length + (this.floorSnapshot !== null ? 1 : 0);
  }

  /** Return total byte length of all stored snapshots (pinned floor + ring buffer) in O(1). */
  public getTotalSnapshotBytes(): number {
    return this.ringTotalBytes + (this.floorSnapshot?.bytes.byteLength ?? 0);
  }

  /** Return configured non-floor snapshot ring byte budget cap in O(1). */
  public getMaxTotalSnapshotBytes(): number {
    return this.maxTotalSnapshotBytes;
  }

  /** Return cumulative count of ring snapshots evicted or skipped due to `maxTotalSnapshotBytes` in O(1). */
  public getSnapshotByteEvictions(): number {
    return this.snapshotByteEvictions;
  }

  /** List all available snapshot ticks in strictly ascending order. */
  public listSnapshotTicks(): number[] {
    const ticks: number[] = [];
    if (this.floorSnapshot !== null) {
      ticks.push(this.floorSnapshot.tick);
    }
    for (let i = 0; i < this.ringSnapshots.length; i++) {
      const snap = this.ringSnapshots[i];
      if (snap !== undefined) {
        ticks.push(snap.tick);
      }
    }
    return ticks;
  }

  /**
   * Rewind the active timeline to `targetTick`, prune future commands & snapshots (> targetTick),
   * adopt `nextBranchId` (or increment `branchId` when omitted), and return the deterministic
   * replay plan from the nearest base snapshot.
   */
  public branchAt(targetTick: number, nextBranchId?: number): RewindPlan<TCmd> {
    if (
      !Number.isInteger(targetTick) ||
      targetTick < this._minReplayableTick ||
      targetTick > 0xffffffff
    ) {
      throw new RangeError(
        `Timeline.branchAt invalid targetTick: ${targetTick} (minReplayableTick=${this._minReplayableTick})`,
      );
    }
    if (
      nextBranchId !== undefined &&
      (!Number.isInteger(nextBranchId) || nextBranchId < 0 || nextBranchId > 0xffffffff)
    ) {
      throw new RangeError(`Timeline.branchAt invalid nextBranchId: ${nextBranchId}`);
    }

    const normalizedTarget = targetTick >>> 0;
    this._branchId =
      nextBranchId !== undefined ? nextBranchId >>> 0 : (this._branchId + 1) >>> 0;

    // Truncate commands with tick > targetTick
    const cutIdx = this.upperBoundTick(normalizedTarget);
    this.commands.length = cutIdx;

    // Truncate ring snapshots with tick > targetTick (pinned floorSnapshot <= targetTick stays intact)
    while (this.ringSnapshots.length > 0) {
      const last = this.ringSnapshots[this.ringSnapshots.length - 1];
      if (last !== undefined && last.tick > normalizedTarget) {
        this.ringSnapshots.pop();
        this.ringTotalBytes = Math.max(
          0,
          this.ringTotalBytes - last.bytes.byteLength,
        );
      } else {
        break;
      }
    }

    const baseSnapshot = this.findNearestSnapshot(normalizedTarget);
    const replayFromTick =
      baseSnapshot !== null ? baseSnapshot.tick + 1 : this._minReplayableTick + 1;
    const commands = this.getCommandsInRange(replayFromTick, normalizedTarget);

    return {
      branchId: this._branchId,
      targetTick: normalizedTarget,
      baseSnapshot,
      replayFromTick,
      replayToTick: normalizedTarget,
      commands,
    };
  }

  /** Clear all commands and snapshots, reset minReplayableTick to 0, and optionally set branchId. */
  public clear(branchId = 0): void {
    this.commands.length = 0;
    this.ringSnapshots.length = 0;
    this.ringTotalBytes = 0;
    this.snapshotByteEvictions = 0;
    this.floorSnapshot = null;
    this._minReplayableTick = 0;
    this._branchId = branchId >>> 0;
  }

  private lowerBoundTick(tick: number): number {
    const target = tick >>> 0;
    const list = this.commands;
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const item = list[mid];
      if (item !== undefined && (item.tick >>> 0) < target) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    return lo;
  }

  private upperBoundTick(tick: number): number {
    const target = tick >>> 0;
    const list = this.commands;
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const item = list[mid];
      if (item !== undefined && (item.tick >>> 0) <= target) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    return lo;
  }
}
