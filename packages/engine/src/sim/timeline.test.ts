import { describe, expect, it } from 'vitest';
import type { BaseSimCommand, StateDigest } from './types.ts';
import { createStateDigest, fnv1aI32, FNV1A_OFFSET_BASIS } from './hash.ts';
import { Prng } from './prng.ts';
import {
  DEFAULT_TIMELINE_MAX_TOTAL_SNAPSHOT_BYTES,
  Timeline,
  compareCommands,
} from './timeline.ts';

const PBT_TIMELINE_CORPUS = [
  { seed: 701, maxSnapshots: 1, maxTick: 60, commands: 45, branches: 3 },
  { seed: 702, maxSnapshots: 3, maxTick: 120, commands: 90, branches: 4 },
  { seed: 703, maxSnapshots: 8, maxTick: 180, commands: 120, branches: 5 },
] as const;

interface TestCmd extends BaseSimCommand {
  readonly delta: number;
}

class ToyDeterministicSim {
  public value = 0;
  public tick = 0;

  public init(seed: number): void {
    this.value = seed | 0;
    this.tick = 0;
  }

  public step(tick: number, commands: readonly TestCmd[]): void {
    this.tick = tick;
    let v = (Math.imul(this.value, 1664525) + 1013904223 + tick) | 0;
    for (let i = 0; i < commands.length; i++) {
      const cmd = commands[i];
      if (cmd !== undefined) {
        v = (v + Math.imul(cmd.delta, cmd.playerId + 1) + cmd.seq) | 0;
      }
    }
    this.value = v;
  }

  public hash(): StateDigest {
    const h = fnv1aI32(fnv1aI32(FNV1A_OFFSET_BASIS, this.tick), this.value);
    return createStateDigest(h, 0, 0, 0, 0);
  }

  public serialize(): Uint8Array {
    const buf = new Uint8Array(8);
    const dv = new DataView(buf.buffer);
    dv.setInt32(0, this.tick, true);
    dv.setInt32(4, this.value, true);
    return buf;
  }

  public deserialize(bytes: Uint8Array): void {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.tick = dv.getInt32(0, true);
    this.value = dv.getInt32(4, true);
  }
}

describe('timeline.ts command log, snapshot ring buffer, and branchId rewind', () => {
  it('sorts commands canonically by (tick, seq, playerId)', () => {
    const timeline = new Timeline<TestCmd>({ maxSnapshots: 8 });
    const cmds: TestCmd[] = [
      { tick: 5, seq: 2, playerId: 1, kind: 1, delta: 10 },
      { tick: 5, seq: 1, playerId: 2, kind: 1, delta: 20 },
      { tick: 5, seq: 1, playerId: 1, kind: 1, delta: 30 },
      { tick: 2, seq: 0, playerId: 0, kind: 1, delta: 40 },
    ];
    timeline.recordCommands(cmds);

    expect(timeline.getCommandsForTick(5).map((c) => c.delta)).toEqual([30, 20, 10]);
    expect(timeline.getCommandsForTick(3)).toEqual([]);
    expect(timeline.getAllCommands().map((c) => c.delta)).toEqual([40, 30, 20, 10]);

    const sorted = [...cmds].sort(compareCommands);
    expect(sorted.map((c) => c.delta)).toEqual([40, 30, 20, 10]);
  });

  it('compares high-bit unsigned 32-bit tick, seq, and playerId values without signed subtraction overflow', () => {
    const cmds: TestCmd[] = [
      { tick: 0xffffffff, seq: 1, playerId: 1, kind: 1, delta: 50 },
      { tick: 0x80000000, seq: 0xffffffff, playerId: 2, kind: 1, delta: 40 },
      { tick: 0x80000000, seq: 0xffffffff, playerId: 1, kind: 1, delta: 30 },
      { tick: 0x80000000, seq: 0, playerId: 8, kind: 1, delta: 20 },
      { tick: 1, seq: 0x80000001, playerId: 1, kind: 1, delta: 10 },
      { tick: 1, seq: 2, playerId: 1, kind: 1, delta: 5 },
    ];

    const timeline = new Timeline<TestCmd>({ maxSnapshots: 4 });
    timeline.recordCommands(cmds);

    expect(timeline.getAllCommands().map((c) => c.delta)).toEqual([5, 10, 20, 30, 40, 50]);
    expect(compareCommands(cmds[5]!, cmds[4]!)).toBe(-1);
    expect(compareCommands(cmds[4]!, cmds[5]!)).toBe(1);
    expect(compareCommands(cmds[2]!, cmds[2]!)).toBe(0);
    expect(timeline.getCommandsForTick(0x80000000).map((c) => c.delta)).toEqual([20, 30, 40]);
  });

  it('hydrates from a late-join floor snapshot, pins minReplayableTick against eviction, and supports explicit nextBranchId', () => {
    const timeline = new Timeline<TestCmd>({ maxSnapshots: 2 });
    const sim = new ToyDeterministicSim();
    sim.init(4242);

    for (let t = 1; t <= 300; t++) {
      sim.step(t, t === 120 ? [{ tick: 120, seq: 0, playerId: 1, kind: 1, delta: 19 }] : []);
    }
    const snap300Bytes = sim.serialize();
    const snap300Hash = sim.hash();

    // Hydrate late-joining timeline at tick 300 on branch 4
    timeline.hydrateFromSnapshot(300, snap300Bytes, snap300Hash, 4);
    expect(timeline.minReplayableTick).toBe(300);
    expect(timeline.branchId).toBe(4);
    expect(timeline.getSnapshotCount()).toBe(1);
    expect(timeline.listSnapshotTicks()).toEqual([300]);
    expect(() => timeline.saveSnapshot(299, snap300Bytes, snap300Hash)).toThrow(RangeError);

    // Advance 301..360 saving snapshots at 320, 340, 360 -> ring evicts 320, but floor 300 stays pinned!
    expect(
      timeline.acceptCommand(4, { tick: 315, seq: 0, playerId: 2, kind: 1, delta: 33 }),
    ).toBe(true);
    expect(
      timeline.acceptCommand(4, { tick: 350, seq: 0, playerId: 1, kind: 1, delta: -11 }),
    ).toBe(true);
    for (let t = 301; t <= 360; t++) {
      sim.step(t, timeline.getCommandsForTick(t));
      if (t % 20 === 0) {
        timeline.saveSnapshot(t, sim.serialize(), sim.hash());
      }
    }
    expect(timeline.listSnapshotTicks()).toEqual([300, 340, 360]);
    expect(timeline.findNearestSnapshot(299)).toBeNull();
    expect(timeline.findNearestSnapshot(310)?.tick).toBe(300);

    // Branching below minReplayableTick must fail loudly without mutating branchId or commands
    expect(() => timeline.branchAt(299)).toThrow(RangeError);
    expect(() => timeline.branchAt(0, 7)).toThrow(RangeError);
    expect(timeline.branchId).toBe(4);
    expect(timeline.getAllCommands().map((c) => c.tick)).toEqual([315, 350]);

    // Server-authoritative branchAt(330, 9) adopts explicit branchId=9 and replays from pinned 300 floor
    const plan = timeline.branchAt(330, 9);
    expect(plan.branchId).toBe(9);
    expect(timeline.branchId).toBe(9);
    expect(plan.baseSnapshot?.tick).toBe(300);
    expect(plan.replayFromTick).toBe(301);
    expect(plan.replayToTick).toBe(330);
    expect(timeline.listSnapshotTicks()).toEqual([300]);

    sim.deserialize(plan.baseSnapshot!.bytes);
    for (let t = plan.replayFromTick; t <= plan.replayToTick; t++) {
      sim.step(t, timeline.getCommandsForTick(t));
    }

    // Verify exact hash parity against uninterrupted tick-0 oracle up to 330
    const oracle = new ToyDeterministicSim();
    oracle.init(4242);
    for (let t = 1; t <= 330; t++) {
      const cmds: TestCmd[] = [];
      if (t === 120) cmds.push({ tick: 120, seq: 0, playerId: 1, kind: 1, delta: 19 });
      if (t === 315) cmds.push({ tick: 315, seq: 0, playerId: 2, kind: 1, delta: 33 });
      oracle.step(t, cmds);
    }
    expect(sim.hash()).toEqual(oracle.hash());

    // clear() resets minReplayableTick back to 0
    timeline.clear(0);
    expect(timeline.minReplayableTick).toBe(0);
    expect(timeline.getSnapshotCount()).toBe(0);
  });

  it('evicts oldest ring snapshots while pinning tick-0 genesis snapshot', () => {
    const timeline = new Timeline<TestCmd>({ maxSnapshots: 3 });
    const dummyHashes = createStateDigest(1, 2, 3, 4, 5);

    timeline.saveSnapshot(0, new Uint8Array([0]), dummyHashes);
    timeline.saveSnapshot(100, new Uint8Array([1]), dummyHashes);
    timeline.saveSnapshot(200, new Uint8Array([2]), dummyHashes);
    timeline.saveSnapshot(300, new Uint8Array([3]), dummyHashes);
    timeline.saveSnapshot(400, new Uint8Array([4]), dummyHashes);

    // Ring holds 3 most recent (200, 300, 400) + pinned genesis (0)
    expect(timeline.listSnapshotTicks()).toEqual([0, 200, 300, 400]);
    expect(timeline.findNearestSnapshot(50)?.tick).toBe(0);
    expect(timeline.findNearestSnapshot(199)?.tick).toBe(0);
    expect(timeline.findNearestSnapshot(250)?.tick).toBe(200);
    expect(timeline.findNearestSnapshot(400)?.tick).toBe(400);
  });

  it('rewinds, increments branchId, drops stale-branch packets, and matches clean tick-0 replay', () => {
    const timeline = new Timeline<TestCmd>({ maxSnapshots: 4 });
    const sim = new ToyDeterministicSim();
    sim.init(9001);
    timeline.saveSnapshot(0, sim.serialize(), sim.hash());

    const initialCommands: TestCmd[] = [
      { tick: 15, seq: 0, playerId: 1, kind: 1, delta: 7 },
      { tick: 42, seq: 0, playerId: 2, kind: 1, delta: -3 },
      { tick: 75, seq: 0, playerId: 1, kind: 1, delta: 99 }, // should be pruned on branch at 60!
    ];
    for (const c of initialCommands) {
      expect(timeline.acceptCommand(0, c)).toBe(true);
    }

    // Run ticks 1..100, saving snapshots every 25 ticks
    for (let t = 1; t <= 100; t++) {
      sim.step(t, timeline.getCommandsForTick(t));
      if (t % 25 === 0) {
        timeline.saveSnapshot(t, sim.serialize(), sim.hash());
      }
    }

    // Rewind and branch at tick 60
    const plan = timeline.branchAt(60);
    expect(plan.branchId).toBe(1);
    expect(timeline.branchId).toBe(1);
    expect(plan.baseSnapshot?.tick).toBe(50);
    expect(plan.replayFromTick).toBe(51);
    expect(plan.replayToTick).toBe(60);

    // Stale packet from branch 0 must be dropped; branch 1 packet accepted
    expect(timeline.acceptCommand(0, { tick: 65, seq: 0, playerId: 1, kind: 1, delta: 5 })).toBe(false);
    expect(timeline.acceptCommand(1, { tick: 65, seq: 0, playerId: 1, kind: 1, delta: 12 })).toBe(true);

    // Execute rewind plan and advance to tick 100 on branch 1
    expect(plan.baseSnapshot).not.toBeNull();
    sim.deserialize(plan.baseSnapshot!.bytes);
    for (let t = plan.replayFromTick; t <= plan.replayToTick; t++) {
      sim.step(t, timeline.getCommandsForTick(t));
    }
    for (let t = 61; t <= 100; t++) {
      sim.step(t, timeline.getCommandsForTick(t));
    }

    // Compare against a clean replay from tick 0 using flattened active-branch commands
    const clean = new ToyDeterministicSim();
    clean.init(9001);
    const activeCommands = timeline.getAllCommands();
    expect(activeCommands.map((c) => c.tick)).toEqual([15, 42, 65]);

    for (let t = 1; t <= 100; t++) {
      const tickCmds = activeCommands.filter((c) => c.tick === t);
      clean.step(t, tickCmds);
    }

    expect(sim.hash()).toEqual(clean.hash());
    expect(sim.value).toBe(clean.value);
  });

  it('defensively copies snapshot bytes so caller mutation cannot corrupt stored snapshots', () => {
    const timeline = new Timeline<TestCmd>({ maxSnapshots: 4 });
    const dummyHashes = createStateDigest(0, 0, 0, 0, 0);
    const raw = new Uint8Array([10, 20, 30, 40]);
    timeline.saveSnapshot(10, raw, dummyHashes);
    raw.fill(0);

    const saved = timeline.findNearestSnapshot(10);
    expect(Array.from(saved?.bytes ?? [])).toEqual([10, 20, 30, 40]);
  });

  it('maintains O(1) getSnapshotCount across genesis, ring eviction, overwrite, branch, and clear', () => {
    const timeline = new Timeline<TestCmd>({ maxSnapshots: 2 });
    const dummyHashes = createStateDigest(0, 0, 0, 0, 0);

    expect(timeline.getSnapshotCount()).toBe(0);
    timeline.saveSnapshot(0, new Uint8Array([0]), dummyHashes);
    expect(timeline.getSnapshotCount()).toBe(1);
    timeline.saveSnapshot(10, new Uint8Array([1]), dummyHashes);
    timeline.saveSnapshot(20, new Uint8Array([2]), dummyHashes);
    expect(timeline.getSnapshotCount()).toBe(3);

    // Overwriting existing tick preserves count
    timeline.saveSnapshot(20, new Uint8Array([22]), dummyHashes);
    expect(timeline.getSnapshotCount()).toBe(3);

    // Exceeding maxSnapshots evicts oldest ring item while pinning genesis
    timeline.saveSnapshot(30, new Uint8Array([3]), dummyHashes);
    expect(timeline.getSnapshotCount()).toBe(3);
    expect(timeline.listSnapshotTicks()).toEqual([0, 20, 30]);

    // Branching prunes future snapshots accurately
    timeline.branchAt(20);
    expect(timeline.getSnapshotCount()).toBe(2);
    expect(timeline.listSnapshotTicks()).toEqual([0, 20]);

    timeline.clear(0);
    expect(timeline.getSnapshotCount()).toBe(0);
    expect(timeline.getTotalSnapshotBytes()).toBe(0);
  });

  it('enforces maxTotalSnapshotBytes budget on ring snapshots while keeping floor snapshot pinned', () => {
    const timeline = new Timeline<TestCmd>({
      maxSnapshots: 16,
      maxTotalSnapshotBytes: 250,
    });
    const dummyHashes = createStateDigest(1, 2, 3, 4, 5);

    timeline.saveSnapshot(0, new Uint8Array(100), dummyHashes);
    timeline.saveSnapshot(10, new Uint8Array(100), dummyHashes);
    timeline.saveSnapshot(20, new Uint8Array(100), dummyHashes);
    expect(timeline.listSnapshotTicks()).toEqual([0, 10, 20]);
    expect(timeline.getTotalSnapshotBytes()).toBe(300); // 100 floor + 200 ring

    // Adding a 3rd 100-byte ring snapshot exceeds 250 B ring cap -> evicts tick 10
    timeline.saveSnapshot(30, new Uint8Array(100), dummyHashes);
    expect(timeline.listSnapshotTicks()).toEqual([0, 20, 30]);
    expect(timeline.getTotalSnapshotBytes()).toBe(300);

    // Overwriting tick 30 with 200 B exceeds 250 B -> evicts tick 20
    timeline.saveSnapshot(30, new Uint8Array(200), dummyHashes);
    expect(timeline.listSnapshotTicks()).toEqual([0, 30]);
    expect(timeline.getTotalSnapshotBytes()).toBe(300);

    // Single snapshot larger than maxTotalSnapshotBytes must NOT wipe valid historical ring snapshots
    timeline.saveSnapshot(40, new Uint8Array(500), dummyHashes);
    expect(timeline.listSnapshotTicks()).toEqual([0, 30]);
    expect(timeline.getTotalSnapshotBytes()).toBe(300);

    // Branching back to tick 15 drops tick 30 and updates byte counter accurately
    timeline.branchAt(15);
    expect(timeline.listSnapshotTicks()).toEqual([0]);
    expect(timeline.getTotalSnapshotBytes()).toBe(100);
    expect(timeline.getMaxTotalSnapshotBytes()).toBe(250);
    // 3 byte-cap events: tick 10 evicted, tick 20 evicted, tick 40 oversized skipped
    expect(timeline.getSnapshotByteEvictions()).toBe(3);

    // Default Timeline enforces DEFAULT_TIMELINE_MAX_TOTAL_SNAPSHOT_BYTES (16 MiB)
    const defaultTimeline = new Timeline<TestCmd>({ maxSnapshots: 128 });
    expect(DEFAULT_TIMELINE_MAX_TOTAL_SNAPSHOT_BYTES).toBe(16 * 1024 * 1024);
    expect(defaultTimeline.getMaxTotalSnapshotBytes()).toBe(
      DEFAULT_TIMELINE_MAX_TOTAL_SNAPSHOT_BYTES,
    );
    expect(defaultTimeline.getSnapshotByteEvictions()).toBe(0);

    // Count-based maxSnapshots evictions must NOT increment snapshotByteEvictions
    const countLimited = new Timeline<TestCmd>({
      maxSnapshots: 2,
      maxTotalSnapshotBytes: 1024,
    });
    countLimited.saveSnapshot(0, new Uint8Array(10), dummyHashes);
    countLimited.saveSnapshot(1, new Uint8Array(10), dummyHashes);
    countLimited.saveSnapshot(2, new Uint8Array(10), dummyHashes);
    countLimited.saveSnapshot(3, new Uint8Array(10), dummyHashes);
    expect(countLimited.listSnapshotTicks()).toEqual([0, 2, 3]);
    expect(countLimited.getSnapshotByteEvictions()).toBe(0);

    // clear() and hydrateFromSnapshot() reset snapshotByteEvictions
    timeline.clear(0);
    expect(timeline.getSnapshotByteEvictions()).toBe(0);
  });

  it('satisfies canonical ordering, range-partition, snapshot-ring, and branch-replay properties across a deterministic PBT corpus', () => {
    const dummyHashes = createStateDigest(11, 22, 33, 44, 55);

    for (const trial of PBT_TIMELINE_CORPUS) {
      const rng = new Prng(trial.seed);
      const timeline = new Timeline<TestCmd>({ maxSnapshots: trial.maxSnapshots });
      const sim = new ToyDeterministicSim();
      sim.init(trial.seed);
      timeline.saveSnapshot(0, sim.serialize(), sim.hash());

      // Insert out-of-order commands and verify canonical sort + tick/range query partitions
      for (let i = 0; i < trial.commands; i++) {
        const cmd: TestCmd = {
          tick: rng.nextRange(1, trial.maxTick),
          seq: rng.nextRange(0, 7),
          playerId: rng.nextRange(1, 4),
          kind: 1,
          delta: rng.nextRange(-25, 25),
        };
        expect(timeline.acceptCommand(timeline.branchId, cmd)).toBe(true);
      }

      const assertTimelineInvariants = (): void => {
        const all = timeline.getAllCommands();
        for (let i = 1; i < all.length; i++) {
          const prev = all[i - 1];
          const curr = all[i];
          if (prev !== undefined && curr !== undefined) {
            expect(compareCommands(prev, curr)).toBeLessThanOrEqual(0);
          }
        }

        // Partition check: disjoint union of getCommandsForTick(t) === getAllCommands()
        const reconstructed: TestCmd[] = [];
        for (let t = 0; t <= trial.maxTick; t++) {
          const slice = timeline.getCommandsForTick(t);
          for (const c of slice) {
            expect(c.tick).toBe(t);
            reconstructed.push(c);
          }
        }
        expect(reconstructed).toEqual(all);

        // Range oracle check
        const lo = rng.nextRange(0, trial.maxTick);
        const hi = rng.nextRange(0, trial.maxTick);
        const expectedRange =
          hi < lo ? [] : all.filter((c) => c.tick >= lo && c.tick <= hi);
        expect(timeline.getCommandsInRange(lo, hi)).toEqual(expectedRange);

        // Snapshot ring invariants
        const ticks = timeline.listSnapshotTicks();
        expect(timeline.getSnapshotCount()).toBe(ticks.length);
        expect(ticks[0]).toBe(0);
        expect(ticks.length).toBeLessThanOrEqual(trial.maxSnapshots + 1);
        for (let i = 1; i < ticks.length; i++) {
          expect(ticks[i]).toBeGreaterThan(ticks[i - 1] ?? -1);
        }
        const probe = rng.nextRange(0, trial.maxTick);
        const nearest = timeline.findNearestSnapshot(probe);
        let expectedNearestTick = -1;
        for (const t of ticks) {
          if (t <= probe) expectedNearestTick = t;
        }
        expect(nearest?.tick ?? -1).toBe(expectedNearestTick);
      };

      // Simulate forward saving snapshots at varied intervals
      for (let t = 1; t <= trial.maxTick; t++) {
        sim.step(t, timeline.getCommandsForTick(t));
        if (t % 7 === 0) {
          timeline.saveSnapshot(t, sim.serialize(), sim.hash());
        }
      }
      assertTimelineInvariants();

      // Repeatedly branch to random past ticks, inject new commands, and verify parity vs clean tick-0 replay
      let horizon: number = trial.maxTick;
      for (let b = 0; b < trial.branches; b++) {
        const prevBranch = timeline.branchId;
        const cutTick = rng.nextRange(0, horizon);
        const plan = timeline.branchAt(cutTick);

        expect(plan.branchId).toBe(prevBranch + 1);
        expect(timeline.branchId).toBe(prevBranch + 1);
        expect(timeline.acceptCommand(prevBranch, {
          tick: cutTick + 1,
          seq: 0,
          playerId: 1,
          kind: 1,
          delta: 999,
        })).toBe(false);

        // No commands or snapshots > cutTick remain
        for (const c of timeline.getAllCommands()) {
          expect(c.tick).toBeLessThanOrEqual(cutTick);
        }
        for (const st of timeline.listSnapshotTicks()) {
          expect(st).toBeLessThanOrEqual(cutTick);
        }

        // Replay from baseSnapshot to cutTick, then add new future commands & advance
        expect(plan.baseSnapshot).not.toBeNull();
        if (plan.baseSnapshot !== null) {
          sim.deserialize(plan.baseSnapshot.bytes);
        }
        for (let t = plan.replayFromTick; t <= plan.replayToTick; t++) {
          sim.step(t, timeline.getCommandsForTick(t));
        }

        const nextHorizon = Math.min(trial.maxTick, cutTick + 15);
        for (let k = 0; k < 4; k++) {
          if (cutTick < nextHorizon) {
            expect(
              timeline.acceptCommand(timeline.branchId, {
                tick: rng.nextRange(cutTick + 1, nextHorizon),
                seq: k,
                playerId: (k % 2) + 1,
                kind: 1,
                delta: rng.nextRange(-10, 10),
              }),
            ).toBe(true);
          }
        }
        for (let t = cutTick + 1; t <= nextHorizon; t++) {
          sim.step(t, timeline.getCommandsForTick(t));
          if (t % 5 === 0) {
            timeline.saveSnapshot(t, sim.serialize(), dummyHashes);
          }
        }
        horizon = nextHorizon;
        assertTimelineInvariants();

        // Oracle replay from tick 0 matches branched sim bit-for-bit
        const oracle = new ToyDeterministicSim();
        oracle.init(trial.seed);
        for (let t = 1; t <= horizon; t++) {
          oracle.step(t, timeline.getCommandsForTick(t));
        }
        expect(sim.hash()).toEqual(oracle.hash());
      }
    }
  });
});
