import type { BaseSimCommand, SubsystemHashes } from './types.ts';

export interface TimelineSnapshot {
  readonly tick: number;
  readonly branchId: number;
  readonly bytes: Uint8Array;
  readonly hashes: SubsystemHashes;
}

export interface TimelineOptions {
  readonly maxSnapshots?: number;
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

/** Canonical deterministic lockstep ordering: (tick, seq, playerId). */
export function compareCommands(a: BaseSimCommand, b: BaseSimCommand): number {
  if (a.tick !== b.tick) return a.tick - b.tick;
  if (a.seq !== b.seq) return a.seq - b.seq;
  return a.playerId - b.playerId;
}

/**
 * Deterministic command log, binary snapshot ring buffer, and branchId rewind manager.
 * Stores commands in canonical sorted order without Map/Set iteration.
 */
export class Timeline<TCmd extends BaseSimCommand> {
  private readonly maxSnapshots: number;
  private _branchId: number;
  private commands: TCmd[] = [];
  private genesisSnapshot: TimelineSnapshot | null = null;
  private ringSnapshots: TimelineSnapshot[] = [];

  public constructor(options: TimelineOptions = {}) {
    const maxSnapshots = options.maxSnapshots ?? 64;
    if (!Number.isInteger(maxSnapshots) || maxSnapshots < 1) {
      throw new RangeError(`Timeline maxSnapshots must be >= 1, got ${maxSnapshots}`);
    }
    this.maxSnapshots = maxSnapshots;
    this._branchId = (options.initialBranchId ?? 0) >>> 0;
  }

  public get branchId(): number {
    return this._branchId;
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
    const start = this.lowerBoundTick(tick);
    const list = this.commands;
    if (start >= list.length || list[start]?.tick !== tick) {
      return EMPTY_COMMANDS;
    }
    const end = this.upperBoundTick(tick);
    return list.slice(start, end);
  }

  /** Return all commands with tick in [fromTickInclusive, toTickInclusive]. */
  public getCommandsInRange(
    fromTickInclusive: number,
    toTickInclusive: number,
  ): TCmd[] {
    if (toTickInclusive < fromTickInclusive) {
      return [];
    }
    const start = this.lowerBoundTick(fromTickInclusive);
    const end = this.upperBoundTick(toTickInclusive);
    return this.commands.slice(start, end);
  }

  /** Return a flattened copy of all active-branch commands in canonical order. */
  public getAllCommands(): TCmd[] {
    return this.commands.slice();
  }

  /**
   * Save a defensive copy of a binary snapshot at `tick`.
   * Tick 0 is pinned as the genesis snapshot; subsequent snapshots live in a bounded ring buffer.
   */
  public saveSnapshot(
    tick: number,
    bytes: Uint8Array,
    hashes: SubsystemHashes,
  ): void {
    if (!Number.isInteger(tick) || tick < 0) {
      throw new RangeError(`Timeline.saveSnapshot invalid tick: ${tick}`);
    }

    const snap: TimelineSnapshot = {
      tick,
      branchId: this._branchId,
      bytes: bytes.slice(),
      hashes: { ...hashes },
    };

    if (tick === 0) {
      this.genesisSnapshot = snap;
      return;
    }

    const ring = this.ringSnapshots;
    // Update in place if same tick exists, otherwise insert in ascending tick order
    let idx = ring.length;
    for (let i = ring.length - 1; i >= 0; i--) {
      const existing = ring[i];
      if (existing === undefined) continue;
      if (existing.tick === tick) {
        ring[i] = snap;
        return;
      }
      if (existing.tick < tick) {
        idx = i + 1;
        break;
      }
      idx = i;
    }
    ring.splice(idx, 0, snap);

    while (ring.length > this.maxSnapshots) {
      ring.shift();
    }
  }

  /** Find the latest stored snapshot with tick <= targetTick, or null if none exists. */
  public findNearestSnapshot(targetTick: number): TimelineSnapshot | null {
    const ring = this.ringSnapshots;
    for (let i = ring.length - 1; i >= 0; i--) {
      const snap = ring[i];
      if (snap !== undefined && snap.tick <= targetTick) {
        return snap;
      }
    }
    if (this.genesisSnapshot !== null && this.genesisSnapshot.tick <= targetTick) {
      return this.genesisSnapshot;
    }
    return null;
  }

  /** Return the total number of stored snapshots (pinned genesis + ring buffer) in O(1). */
  public getSnapshotCount(): number {
    return this.ringSnapshots.length + (this.genesisSnapshot !== null ? 1 : 0);
  }

  /** List all available snapshot ticks in strictly ascending order. */
  public listSnapshotTicks(): number[] {
    const ticks: number[] = [];
    if (this.genesisSnapshot !== null) {
      ticks.push(this.genesisSnapshot.tick);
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
   * increment `branchId`, and return the deterministic replay plan from the nearest base snapshot.
   */
  public branchAt(targetTick: number): RewindPlan<TCmd> {
    if (!Number.isInteger(targetTick) || targetTick < 0) {
      throw new RangeError(`Timeline.branchAt invalid targetTick: ${targetTick}`);
    }

    this._branchId = (this._branchId + 1) >>> 0;

    // Truncate commands with tick > targetTick
    const cutIdx = this.upperBoundTick(targetTick);
    this.commands.length = cutIdx;

    // Truncate ring snapshots with tick > targetTick
    while (this.ringSnapshots.length > 0) {
      const last = this.ringSnapshots[this.ringSnapshots.length - 1];
      if (last !== undefined && last.tick > targetTick) {
        this.ringSnapshots.pop();
      } else {
        break;
      }
    }

    const baseSnapshot = this.findNearestSnapshot(targetTick);
    const replayFromTick = baseSnapshot !== null ? baseSnapshot.tick + 1 : 1;
    const commands = this.getCommandsInRange(replayFromTick, targetTick);

    return {
      branchId: this._branchId,
      targetTick,
      baseSnapshot,
      replayFromTick,
      replayToTick: targetTick,
      commands,
    };
  }

  /** Clear all commands and snapshots and optionally reset branchId. */
  public clear(branchId = 0): void {
    this.commands.length = 0;
    this.ringSnapshots.length = 0;
    this.genesisSnapshot = null;
    this._branchId = branchId >>> 0;
  }

  private lowerBoundTick(tick: number): number {
    const list = this.commands;
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const item = list[mid];
      if (item !== undefined && item.tick < tick) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    return lo;
  }

  private upperBoundTick(tick: number): number {
    const list = this.commands;
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const item = list[mid];
      if (item !== undefined && item.tick <= tick) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    return lo;
  }
}
