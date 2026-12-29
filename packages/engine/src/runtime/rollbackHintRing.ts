import { commandListsEqual } from '../sim/inputPredictor.ts';
import type { CommandPayloadComparator } from '../sim/inputPredictor.ts';
import { sortCommandsIfNeeded } from '../sim/replayCodec.ts';
import type { BaseSimCommand } from '../sim/types.ts';
import type { PeerInputHintEntry } from './workerProtocol.ts';

const EMPTY_COMMANDS: readonly never[] = Object.freeze([]);
const MAX_REVISIONS_PER_TICK = 2 as const;

export interface PeerHintApplyScanResult {
  readonly acceptedCount: number;
  readonly earliestSpeculativeCandidate: number;
}

export interface PeerHintClearScanResult {
  readonly clearedCount: number;
  readonly earliestCandidate: number;
}

/**
 * Internal flat pre-allocated ring (`slots 0..maxSlots-1 x ringCapacity`) storing
 * speculative early P2P peer-input hints for `confirmedTick < t <= confirmedTick + maxRollbackFrames`.
 * Enforces per-slot ownership filtering and `<= 2` revisions per `(slot, tick)` without
 * mutating `Timeline` or advancing `confirmedTick`.
 */
export class PeerInputHintRing<TCmd extends BaseSimCommand> {
  private readonly ringCapacity: number;
  private readonly maxSlots: number;
  private readonly ticks: Int32Array;
  private readonly cmds: (readonly TCmd[])[];
  private readonly revisions: Uint8Array;

  public constructor(maxSlots: number, ringCapacity: number) {
    this.maxSlots = maxSlots;
    this.ringCapacity = ringCapacity;
    const total = maxSlots * ringCapacity;
    this.ticks = new Int32Array(total).fill(-1);
    this.cmds = new Array<readonly TCmd[]>(total).fill(EMPTY_COMMANDS);
    this.revisions = new Uint8Array(total);
  }

  public applyHints(
    senderSlot: number,
    entries: readonly PeerInputHintEntry<TCmd>[],
    confirmedTick: number,
    maxRollbackFrames: number,
    predictedTick: number,
    comparator: CommandPayloadComparator<TCmd> | undefined,
  ): PeerHintApplyScanResult {
    const minTick = (confirmedTick + 1) >>> 0;
    const maxTick = (confirmedTick + maxRollbackFrames) >>> 0;
    let acceptedCount = 0;
    let earliestSpeculativeCandidate = -1;

    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (entry === undefined) continue;
      if (!Number.isInteger(entry.tick) || entry.tick < 0 || entry.tick > 0xffffffff) {
        continue;
      }
      const uTick = entry.tick >>> 0;
      if (uTick < minTick || uTick > maxTick) {
        continue;
      }

      let normalized: readonly TCmd[];
      if (entry.commands.length === 0) {
        normalized = EMPTY_COMMANDS;
      } else {
        const filtered: TCmd[] = [];
        for (let c = 0; c < entry.commands.length; c += 1) {
          const cmd = entry.commands[c];
          if (cmd === undefined || (cmd.playerId >>> 0) !== senderSlot) {
            continue;
          }
          filtered.push(cmd.tick === uTick ? cmd : { ...cmd, tick: uTick });
        }
        normalized =
          filtered.length === 0 ? EMPTY_COMMANDS : sortCommandsIfNeeded(filtered);
      }

      const existing = this.getForTick(senderSlot, uTick);
      if (
        existing !== null &&
        commandListsEqual(existing, normalized, comparator)
      ) {
        continue;
      }

      const prevRevisions =
        existing !== null ? this.getRevisionsForTick(senderSlot, uTick) : 0;
      if (prevRevisions >= MAX_REVISIONS_PER_TICK) {
        continue;
      }

      this.store(senderSlot, uTick, normalized, prevRevisions + 1);
      acceptedCount += 1;
      if (
        uTick <= predictedTick &&
        (earliestSpeculativeCandidate === -1 || uTick < earliestSpeculativeCandidate)
      ) {
        earliestSpeculativeCandidate = uTick;
      }
    }

    return { acceptedCount, earliestSpeculativeCandidate };
  }

  public clearSlot(
    senderSlot: number,
    confirmedTick: number,
    predictedTick: number,
  ): PeerHintClearScanResult {
    if (senderSlot < 0 || senderSlot >= this.maxSlots) {
      return { clearedCount: 0, earliestCandidate: -1 };
    }
    const slotBase = senderSlot * this.ringCapacity;
    let clearedCount = 0;
    let earliestCandidate = -1;
    for (let offset = 0; offset < this.ringCapacity; offset += 1) {
      const idx = slotBase + offset;
      const storedTick = this.ticks[idx] ?? -1;
      if (storedTick !== -1) {
        const uTick = storedTick >>> 0;
        this.ticks[idx] = -1;
        this.cmds[idx] = EMPTY_COMMANDS;
        this.revisions[idx] = 0;
        clearedCount += 1;
        if (
          uTick > confirmedTick &&
          uTick <= predictedTick &&
          (earliestCandidate === -1 || uTick < earliestCandidate)
        ) {
          earliestCandidate = uTick;
        }
      }
    }
    return { clearedCount, earliestCandidate };
  }

  public getForTick(slot: number, tick: number): readonly TCmd[] | null {
    const idx = slot * this.ringCapacity + ((tick >>> 0) % this.ringCapacity);
    if (this.ticks[idx] === (tick | 0)) {
      return this.cmds[idx] ?? EMPTY_COMMANDS;
    }
    return null;
  }

  public pruneThrough(tickInclusive: number): void {
    const uLimit = tickInclusive >>> 0;
    const total = this.ticks.length;
    for (let i = 0; i < total; i += 1) {
      const stored = this.ticks[i] ?? -1;
      if (stored !== -1 && (stored >>> 0) <= uLimit) {
        this.ticks[i] = -1;
        this.cmds[i] = EMPTY_COMMANDS;
        this.revisions[i] = 0;
      }
    }
  }

  public clearAll(): void {
    this.ticks.fill(-1);
    this.cmds.fill(EMPTY_COMMANDS);
    this.revisions.fill(0);
  }

  private store(
    slot: number,
    tick: number,
    cmds: readonly TCmd[],
    revisions: number,
  ): void {
    const idx = slot * this.ringCapacity + ((tick >>> 0) % this.ringCapacity);
    this.ticks[idx] = tick | 0;
    this.cmds[idx] = cmds;
    this.revisions[idx] = revisions;
  }

  private getRevisionsForTick(slot: number, tick: number): number {
    const idx = slot * this.ringCapacity + ((tick >>> 0) % this.ringCapacity);
    if (this.ticks[idx] === (tick | 0)) {
      return this.revisions[idx] ?? 0;
    }
    return 0;
  }
}
