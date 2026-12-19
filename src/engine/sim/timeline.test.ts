import { describe, expect, it } from 'vitest';
import type { BaseSimCommand, SubsystemHashes } from './types.ts';
import { combineSubsystemHashes, fnv1aI32, FNV1A_OFFSET_BASIS } from './hash.ts';
import { Timeline, compareCommands } from './timeline.ts';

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

  public hash(): SubsystemHashes {
    const h = fnv1aI32(fnv1aI32(FNV1A_OFFSET_BASIS, this.tick), this.value);
    return combineSubsystemHashes({
      units: h,
      buildings: 0,
      economy: 0,
      rng: 0,
      flow: 0,
    });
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

  it('evicts oldest ring snapshots while pinning tick-0 genesis snapshot', () => {
    const timeline = new Timeline<TestCmd>({ maxSnapshots: 3 });
    const dummyHashes = combineSubsystemHashes({
      units: 1,
      buildings: 2,
      economy: 3,
      rng: 4,
      flow: 5,
    });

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
    const dummyHashes = combineSubsystemHashes({
      units: 0,
      buildings: 0,
      economy: 0,
      rng: 0,
      flow: 0,
    });
    const raw = new Uint8Array([10, 20, 30, 40]);
    timeline.saveSnapshot(10, raw, dummyHashes);
    raw.fill(0);

    const saved = timeline.findNearestSnapshot(10);
    expect(Array.from(saved?.bytes ?? [])).toEqual([10, 20, 30, 40]);
  });
});
