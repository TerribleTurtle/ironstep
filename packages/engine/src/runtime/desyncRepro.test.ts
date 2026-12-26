import { describe, expect, it } from 'vitest';
import {
  BinaryReader,
  BinaryWriter,
  FNV1A_OFFSET_BASIS,
  createCommandStreamCodec,
  createStateDigest,
  digestsEqual,
  fnv1aI32,
  fnv1aU32,
} from '../sim/index.ts';
import type {
  BaseSimCommand,
  BaseSimConfig,
  PackedFrameMeta,
  SimModule,
  StateDigest,
} from '../sim/index.ts';
import {
  DeterminismCheckError,
  createLocalReproBundle,
  replayBugBundle,
  runDeterminismCheck,
} from './desyncRepro.ts';
import type {
  ReplayableClientDiagnosticBugBundle,
  ReplayableRoomBugBundle,
} from './desyncRepro.ts';

interface KitConfig extends BaseSimConfig {
  readonly tickHz: 20 | 30;
  readonly multiplier: number;
}

interface KitCmd extends BaseSimCommand {
  readonly dx: number;
  readonly dy: number;
}

type KitSlotLabel = 'pos' | 'energy' | 'seed' | 'branch' | 'extra';
const KIT_SLOT_LABELS = ['pos', 'energy', 'seed', 'branch', 'extra'] as const;

function encodeKitConfig(cfg: KitConfig): Uint8Array {
  const w = new BinaryWriter(5);
  w.writeByte(cfg.tickHz);
  w.writeU32LE(cfg.multiplier >>> 0);
  return w.toUint8Array();
}

function decodeKitConfig(bytes: Uint8Array): KitConfig {
  const r = new BinaryReader(bytes, 0);
  const hz = r.readByte();
  if (hz !== 20 && hz !== 30) {
    throw new RangeError(`Unsupported kit tickHz: ${hz}`);
  }
  const multiplier = r.readU32LE();
  return { tickHz: hz, multiplier };
}

const KIT_CMD_CODEC = createCommandStreamCodec<KitConfig, KitCmd>({
  validateCommand(cmd) {
    if (cmd.playerId < 1 || cmd.playerId > 8) {
      throw new RangeError(`Invalid playerId: ${cmd.playerId}`);
    }
  },
  writeCommand(w, cmd, seqDelta) {
    w.writeVarintU32(seqDelta);
    w.writeByte(cmd.playerId);
    w.writeByte(cmd.kind);
    w.writeZigZagI32(cmd.dx);
    w.writeZigZagI32(cmd.dy);
  },
  readCommand(r, tick, prevSeq, _prevPlayerId, indexInTick) {
    const seqDelta = r.readVarintU32();
    const seq = indexInTick === 0 ? seqDelta : (prevSeq + seqDelta) >>> 0;
    const playerId = r.readByte();
    const kind = r.readByte();
    const dx = r.readZigZagI32();
    const dy = r.readZigZagI32();
    return { tick, seq, playerId, kind, dx, dy };
  },
});

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.byteLength; i += 1) {
    out += (bytes[i] ?? 0).toString(16).padStart(2, '0');
  }
  return out;
}

interface KitFaultMode {
  readonly nonDeterministicReplay?: boolean;
  readonly dropEnergyOnSerialize?: boolean;
  readonly corruptSerializeIntoByte?: boolean;
  readonly underReportMaxSnapshotBytes?: boolean;
  readonly leakOnDeserializeInPlace?: boolean;
  readonly hiddenRollbackCounter?: boolean;
}

let globalReplayRunCounter = 0;

class LockstepOnlyKitSim implements SimModule<KitConfig, KitCmd, null> {
  public readonly simVersion = '1.2.3';
  private readonly faults: KitFaultMode;
  private seed = 0;
  private tick = 0;
  private branchId = 0;
  private multiplier = 1;
  private posX = 0;
  private posY = 0;
  private energy = 100;
  private hiddenCounter = 0;

  public constructor(faults: KitFaultMode = {}) {
    this.faults = faults;
  }

  public init(seed: number, config: KitConfig): void {
    this.seed = seed >>> 0;
    this.tick = 0;
    this.branchId = 0;
    this.multiplier = config.multiplier >>> 0;
    this.posX = 0;
    this.posY = 0;
    this.energy = this.faults.nonDeterministicReplay
      ? 100 + ++globalReplayRunCounter
      : 100;
    this.hiddenCounter = 0;
  }

  public getTick(): number {
    return this.tick;
  }

  public setBranchId(branchId: number): void {
    this.branchId = branchId >>> 0;
  }

  public step(tick: number, commands: readonly KitCmd[]): void {
    this.tick = tick >>> 0;
    if (this.faults.hiddenRollbackCounter) {
      this.hiddenCounter = (this.hiddenCounter + 1) | 0;
    }
    for (let i = 0; i < commands.length; i += 1) {
      const cmd = commands[i];
      if (cmd === undefined) continue;
      this.posX = (this.posX + Math.imul(cmd.dx, this.multiplier)) | 0;
      this.posY = (this.posY + Math.imul(cmd.dy, this.multiplier)) | 0;
      this.energy = (this.energy + cmd.playerId) | 0;
    }
  }

  public hash(): StateDigest {
    let h0 = fnv1aU32(FNV1A_OFFSET_BASIS, this.tick);
    h0 = fnv1aI32(h0, this.posX);
    h0 = fnv1aI32(h0, this.posY);
    if (this.faults.hiddenRollbackCounter) {
      h0 = fnv1aI32(h0, this.hiddenCounter);
    }
    const h1 = fnv1aI32(FNV1A_OFFSET_BASIS, this.energy);
    const h2 = fnv1aU32(FNV1A_OFFSET_BASIS, this.seed);
    const h3 = fnv1aU32(FNV1A_OFFSET_BASIS, this.branchId);
    const h4 = fnv1aU32(FNV1A_OFFSET_BASIS, this.multiplier);
    return createStateDigest(h0, h1, h2, h3, h4);
  }

  public serialize(): Uint8Array {
    const out = new Uint8Array(28);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, this.seed, true);
    dv.setUint32(4, this.tick, true);
    dv.setUint32(8, this.branchId, true);
    dv.setUint32(12, this.multiplier, true);
    dv.setInt32(16, this.posX, true);
    dv.setInt32(20, this.posY, true);
    dv.setInt32(24, this.faults.dropEnergyOnSerialize ? 0 : this.energy, true);
    return out;
  }

  public deserialize(bytes: Uint8Array): void {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.seed = dv.getUint32(0, true);
    this.tick = dv.getUint32(4, true);
    this.branchId = dv.getUint32(8, true);
    this.multiplier = dv.getUint32(12, true);
    this.posX = dv.getInt32(16, true);
    this.posY = dv.getInt32(20, true);
    this.energy = dv.getInt32(24, true);
  }

  public getRenderBufferByteLength(): number {
    return 0;
  }

  public packRenderFrame(
    _unitBuf: ArrayBuffer,
    _lastWorldVersion: number,
  ): PackedFrameMeta<null> {
    return {
      tick: this.tick,
      branchId: this.branchId,
      activeUnits: 0,
      worldVersion: 1,
      worldDelta: null,
      hashes: this.hash(),
    };
  }
}

class RollbackCapableKitSim extends LockstepOnlyKitSim {
  private readonly rbFaults: KitFaultMode;

  public constructor(faults: KitFaultMode = {}) {
    super(faults);
    this.rbFaults = faults;
  }

  public getMaxSnapshotByteLength(): number {
    return this.rbFaults.underReportMaxSnapshotBytes ? 8 : 28;
  }

  public serializeInto(dest: Uint8Array): number {
    const bytes = this.serialize();
    dest.set(bytes, 0);
    if (this.rbFaults.corruptSerializeIntoByte) {
      dest[24] = ((dest[24] ?? 0) ^ 0xff) & 0xff;
    }
    return bytes.byteLength;
  }

  public deserializeInPlace(src: Uint8Array): void {
    this.deserialize(src);
    if (this.rbFaults.leakOnDeserializeInPlace) {
      // Simulate forgetting to reset a hot field on in-place restore
      this.step(this.getTick(), [{ tick: this.getTick(), seq: 0, playerId: 1, kind: 1, dx: 99, dy: 0 }]);
    }
  }
}

const SAMPLE_CFG: KitConfig = { tickHz: 20, multiplier: 3 };
const SAMPLE_CMDS: readonly KitCmd[] = [
  { tick: 2, seq: 1, playerId: 1, kind: 1, dx: 4, dy: -2 },
  { tick: 5, seq: 1, playerId: 2, kind: 1, dx: -1, dy: 7 },
  { tick: 10, seq: 2, playerId: 1, kind: 1, dx: 2, dy: 3 },
  { tick: 10, seq: 1, playerId: 2, kind: 1, dx: 1, dy: -4 },
  { tick: 18, seq: 1, playerId: 1, kind: 1, dx: -5, dy: 2 },
];

function runReferenceDigestAt(
  seed: number,
  cfg: KitConfig,
  cmds: readonly KitCmd[],
  targetTick: number,
  branchId = 0,
): StateDigest {
  const sim = new LockstepOnlyKitSim();
  sim.init(seed, cfg);
  if (branchId > 0) {
    sim.setBranchId(branchId);
  }
  for (let t = 1; t <= targetTick; t += 1) {
    const tickCmds = cmds.filter((c) => c.tick === t).sort((a, b) => a.seq - b.seq);
    sim.step(t, tickCmds);
  }
  return sim.hash();
}

describe('Automated Desync Repro & Determinism Test Kit (replayBugBundle & runDeterminismCheck)', () => {
  it('replays a RoomBugBundle via DirectSimHost and identifies which peer and subsystem drifted', () => {
    const seed = 0x12345678;
    const branchId = 2;
    const desyncTick = 12;
    const refAt12 = runReferenceDigestAt(seed, SAMPLE_CFG, SAMPLE_CMDS, desyncTick, branchId);
    const driftedB: StateDigest = {
      root: (refAt12.root ^ 0x00ff00ff) >>> 0,
      slots: [
        refAt12.slots[0],
        (refAt12.slots[1] ^ 0x00ff00ff) >>> 0,
        refAt12.slots[2],
        refAt12.slots[3],
        refAt12.slots[4],
      ],
    };

    const roomBundle: ReplayableRoomBugBundle<KitSlotLabel> = {
      roomId: 'room-desync-b',
      simVersion: '1.2.3',
      seed,
      configHex: bytesToHex(encodeKitConfig(SAMPLE_CFG)),
      branchId,
      currentTick: 18,
      replayStreamHex: bytesToHex(
        KIT_CMD_CODEC.encodeReplayCommandStream(SAMPLE_CMDS, SAMPLE_CFG),
      ),
      desync: {
        branchId,
        tick: desyncTick,
        slotA: 1,
        slotB: 2,
        subsystem: 'energy',
        hashesA: refAt12,
        hashesB: driftedB,
      },
    };

    const resB = replayBugBundle({
      bundle: roomBundle,
      createSim: () => new LockstepOnlyKitSim(),
      decodeConfig: decodeKitConfig,
      decodeReplayCommandStream: KIT_CMD_CODEC.decodeReplayCommandStream,
      digestSlotLabels: KIT_SLOT_LABELS,
    });

    expect(resB.verdict).toBe('slotB_drifted');
    expect(resB.hasDrift).toBe(true);
    expect(resB.driftedSlots).toEqual([2]);
    expect(resB.driftedSubsystem).toBe('energy');
    expect(resB.commandCount).toBe(SAMPLE_CMDS.length);
    expect(resB.replayedTick).toBe(18);
    expect(resB.desyncComparison?.slotAMatches).toBe(true);
    expect(resB.desyncComparison?.slotBMatches).toBe(false);
    expect(resB.desyncComparison?.slotBDivergingSlot).toBe(1);
    expect(resB.desyncComparison?.slotBDivergingSubsystem).toBe('energy');
    expect(resB.summary).toContain('slot #2 drifted at tick 12');
    expect(resB.summary).toContain('energy');

    // Flip so slotA drifted and slotB matched
    const resA = replayBugBundle({
      bundle: {
        ...roomBundle,
        desync: {
          branchId,
          tick: desyncTick,
          slotA: 1,
          slotB: 2,
          subsystem: 'energy',
          hashesA: driftedB,
          hashesB: refAt12,
        },
      },
      createSim: () => new LockstepOnlyKitSim(),
      decodeConfig: decodeKitConfig,
      decodeReplayCommandStream: KIT_CMD_CODEC.decodeReplayCommandStream,
      digestSlotLabels: KIT_SLOT_LABELS,
    });
    expect(resA.verdict).toBe('slotA_drifted');
    expect(resA.driftedSlots).toEqual([1]);

    // Both drifted from canonical replay
    const driftedA: StateDigest = {
      root: (refAt12.root ^ 0x11111111) >>> 0,
      slots: [
        (refAt12.slots[0] ^ 0x11111111) >>> 0,
        refAt12.slots[1],
        refAt12.slots[2],
        refAt12.slots[3],
        refAt12.slots[4],
      ],
    };
    const resBoth = replayBugBundle({
      bundle: {
        ...roomBundle,
        desync: {
          branchId,
          tick: desyncTick,
          slotA: 1,
          slotB: 2,
          subsystem: 'pos',
          hashesA: driftedA,
          hashesB: driftedB,
        },
      },
      createSim: () => new LockstepOnlyKitSim(),
      decodeConfig: decodeKitConfig,
      decodeReplayCommandStream: KIT_CMD_CODEC.decodeReplayCommandStream,
      digestSlotLabels: KIT_SLOT_LABELS,
    });
    expect(resBoth.verdict).toBe('both_drifted');
    expect(resBoth.driftedSlots).toEqual([1, 2]);
  });

  it('replays a ClientDiagnosticBugBundle and compares clientHashes at clientTick separately from desyncTick', () => {
    const seed = 0xfeedface;
    const refAt18 = runReferenceDigestAt(seed, SAMPLE_CFG, SAMPLE_CMDS, 18, 0);
    const badClientAt18: StateDigest = {
      root: (refAt18.root ^ 0x0000beef) >>> 0,
      slots: [
        (refAt18.slots[0] ^ 0x0000beef) >>> 0,
        refAt18.slots[1],
        refAt18.slots[2],
        refAt18.slots[3],
        refAt18.slots[4],
      ],
    };

    const clientBundle: ReplayableClientDiagnosticBugBundle<KitSlotLabel> = {
      exportedAtIso: '2026-12-22T00:00:00.000Z',
      clientSlot: 2,
      clientTick: 18,
      clientBranchId: 0,
      clientHashes: badClientAt18,
      desyncSubsystem: null,
      serverBundle: {
        roomId: 'room-client-drift',
        simVersion: '1.2.3',
        seed,
        configHex: bytesToHex(encodeKitConfig(SAMPLE_CFG)),
        branchId: 0,
        currentTick: 18,
        replayStreamHex: bytesToHex(
          KIT_CMD_CODEC.encodeReplayCommandStream(SAMPLE_CMDS, SAMPLE_CFG),
        ),
        desync: null,
      },
    };

    const res = replayBugBundle({
      bundle: clientBundle,
      createSim: () => new LockstepOnlyKitSim(),
      decodeConfig: decodeKitConfig,
      decodeReplayCommandStream: KIT_CMD_CODEC.decodeReplayCommandStream,
      digestSlotLabels: KIT_SLOT_LABELS,
    });

    expect(res.verdict).toBe('client_drifted');
    expect(res.hasDrift).toBe(true);
    expect(res.driftedSlots).toEqual([2]);
    expect(res.driftedSubsystem).toBe('pos');
    expect(res.clientComparison?.matches).toBe(false);
    expect(res.clientComparison?.divergingSubsystem).toBe('pos');
    expect(digestsEqual(res.finalHashes, refAt18)).toBe(true);

    // Clean client bundle reports clean verdict
    const cleanRes = replayBugBundle({
      bundle: {
        ...clientBundle,
        clientHashes: refAt18,
      },
      createSim: () => new LockstepOnlyKitSim(),
      decodeConfig: decodeKitConfig,
      decodeReplayCommandStream: KIT_CMD_CODEC.decodeReplayCommandStream,
      digestSlotLabels: KIT_SLOT_LABELS,
    });
    expect(cleanRes.verdict).toBe('clean');
    expect(cleanRes.hasDrift).toBe(false);
  });

  it('builds a local repro bundle via createLocalReproBundle() that replays bit-identically via replayBugBundle()', () => {
    const seed = 4242;
    const refHashes = runReferenceDigestAt(seed, SAMPLE_CFG, SAMPLE_CMDS, 18);
    const localBundle = createLocalReproBundle({
      simVersion: '1.2.3',
      seed,
      config: SAMPLE_CFG,
      currentTick: 18,
      commands: SAMPLE_CMDS,
      hashes: refHashes,
      encodeConfig: encodeKitConfig,
      encodeReplayCommandStream: KIT_CMD_CODEC.encodeReplayCommandStream,
      label: 'bot-sweep-unit-test',
      metadata: { stage: 2, passed: true },
    });

    expect(localBundle.kind).toBe('ironstep.localRepro');
    expect(localBundle.version).toBe(1);
    const replayed = replayBugBundle({
      bundle: localBundle,
      createSim: () => new LockstepOnlyKitSim(),
      decodeConfig: decodeKitConfig,
      decodeReplayCommandStream: KIT_CMD_CODEC.decodeReplayCommandStream,
      digestSlotLabels: KIT_SLOT_LABELS,
    });
    expect(replayed.verdict).toBe('no_reference_hashes');
    expect(digestsEqual(replayed.finalHashes, localBundle.hashes)).toBe(true);
  });

  it('passes runDeterminismCheck() for both lockstep-only and rollback-capable sims (including serializeInto/deserializeInPlace & Chaos Sync-Test)', () => {
    const lockstepRes = runDeterminismCheck({
      createSim: () => new LockstepOnlyKitSim(),
      seed: 1337,
      config: SAMPLE_CFG,
      totalTicks: 24,
      commands: SAMPLE_CMDS,
      snapshotTicks: [6, 15],
      digestSlotLabels: KIT_SLOT_LABELS,
    });
    expect(lockstepRes.ok).toBe(true);
    expect(lockstepRes.checkedInPlaceRoundTrip).toBe(false);
    expect(lockstepRes.syncTestChecks).toBe(0);
    expect(lockstepRes.snapshotTicksChecked).toEqual([6, 15]);
    expect(lockstepRes.failures).toEqual([]);

    const rollbackRes = runDeterminismCheck({
      createSim: () => new RollbackCapableKitSim(),
      seed: 9001,
      config: { tickHz: 30, multiplier: 2 },
      totalTicks: 30,
      commands: SAMPLE_CMDS,
      snapshotTicks: [10, 20],
      syncTest: { chaos: true, maxChaosFrames: 6, seed: 0x5a17c0de },
      encodeConfig: encodeKitConfig,
      encodeReplayCommandStream: KIT_CMD_CODEC.encodeReplayCommandStream,
      digestSlotLabels: KIT_SLOT_LABELS,
    });
    expect(rollbackRes.ok).toBe(true);
    expect(rollbackRes.checkedInPlaceRoundTrip).toBe(true);
    expect(rollbackRes.syncTestChecks).toBeGreaterThanOrEqual(28);
    expect(rollbackRes.syncTestReproBundle).toBeNull();
  });

  it('catches replay-twice, snapshot, serializeInto, deserializeInPlace, and Sync-Test faults with diagnostic payloads', () => {
    // 1. Non-deterministic replay-twice
    expect(() =>
      runDeterminismCheck({
        createSim: () => new LockstepOnlyKitSim({ nonDeterministicReplay: true }),
        seed: 7,
        config: SAMPLE_CFG,
        totalTicks: 10,
        digestSlotLabels: KIT_SLOT_LABELS,
      }),
    ).toThrow(DeterminismCheckError);

    // 2. Broken serialize/deserialize
    const snapFail = runDeterminismCheck({
      createSim: () => new LockstepOnlyKitSim({ dropEnergyOnSerialize: true }),
      seed: 7,
      config: SAMPLE_CFG,
      totalTicks: 12,
      commands: SAMPLE_CMDS,
      snapshotTicks: [6],
      digestSlotLabels: KIT_SLOT_LABELS,
      throwOnFailure: false,
    });
    expect(snapFail.ok).toBe(false);
    expect(snapFail.failures.some((f) => f.phase === 'snapshot_restore')).toBe(true);
    expect(snapFail.failures[0]?.divergingSubsystem).toBe('energy');

    // 3. Broken serializeInto byte parity
    const intoFail = runDeterminismCheck({
      createSim: () => new RollbackCapableKitSim({ corruptSerializeIntoByte: true }),
      seed: 7,
      config: SAMPLE_CFG,
      totalTicks: 12,
      commands: SAMPLE_CMDS,
      snapshotTicks: [6],
      throwOnFailure: false,
    });
    expect(intoFail.ok).toBe(false);
    expect(intoFail.failures.some((f) => f.phase === 'serialize_into_parity')).toBe(true);

    // 3b. Under-reported getMaxSnapshotByteLength() must be flagged instead of silently padded
    const underMaxFail = runDeterminismCheck({
      createSim: () => new RollbackCapableKitSim({ underReportMaxSnapshotBytes: true }),
      seed: 7,
      config: SAMPLE_CFG,
      totalTicks: 12,
      commands: SAMPLE_CMDS,
      snapshotTicks: [6],
      throwOnFailure: false,
    });
    expect(underMaxFail.ok).toBe(false);
    expect(
      underMaxFail.failures.some(
        (f) =>
          f.phase === 'serialize_into_parity' &&
          f.message.includes('getMaxSnapshotByteLength() under-reported'),
      ),
    ).toBe(true);

    // 4. Broken deserializeInPlace
    const inPlaceFail = runDeterminismCheck({
      createSim: () => new RollbackCapableKitSim({ leakOnDeserializeInPlace: true }),
      seed: 7,
      config: SAMPLE_CFG,
      totalTicks: 12,
      commands: SAMPLE_CMDS,
      snapshotTicks: [6],
      throwOnFailure: false,
    });
    expect(inPlaceFail.ok).toBe(false);
    expect(inPlaceFail.failures.some((f) => f.phase === 'deserialize_in_place_restore')).toBe(
      true,
    );

    // 5. Hidden rollback state caught by Sync-Test with full SyncTestReproBundle attached
    const syncFail = runDeterminismCheck({
      createSim: () => new RollbackCapableKitSim({ hiddenRollbackCounter: true }),
      seed: 0xabc123,
      config: SAMPLE_CFG,
      totalTicks: 12,
      commands: SAMPLE_CMDS,
      syncTest: { fixedFrames: 2 },
      encodeConfig: encodeKitConfig,
      encodeReplayCommandStream: KIT_CMD_CODEC.encodeReplayCommandStream,
      digestSlotLabels: KIT_SLOT_LABELS,
      throwOnFailure: false,
    });
    expect(syncFail.ok).toBe(false);
    expect(syncFail.failures.some((f) => f.phase === 'sync_test')).toBe(true);
    expect(syncFail.syncTestReproBundle).not.toBeNull();
    expect(syncFail.syncTestReproBundle?.seed).toBe(0xabc123);
    expect(syncFail.syncTestReproBundle?.configHex).toBe(
      bytesToHex(encodeKitConfig(SAMPLE_CFG)),
    );
    expect(syncFail.syncTestReproBundle?.rollbackDepth).toBe(2);
    expect(syncFail.syncTestReproBundle?.divergingSlot).toBe(0);
    expect(syncFail.syncTestReproBundle?.confirmedCommands.length).toBeGreaterThan(0);
    expect(syncFail.syncTestReproBundle?.replayStreamHex.length).toBeGreaterThan(0);
    expect(syncFail.snapshotBytes).toEqual({ min: 28, max: 28, final: 28 });
  });

  it('reports raw snapshotBytes (min, max, final) across fixed, empty, growing, and shrinking snapshot schedules', () => {
    // 1. Fixed-size snapshot sim with explicit snapshotTicks and with empty snapshotTicks: []
    const fixedRes = runDeterminismCheck({
      createSim: () => new LockstepOnlyKitSim(),
      seed: 1337,
      config: SAMPLE_CFG,
      totalTicks: 24,
      commands: SAMPLE_CMDS,
      snapshotTicks: [6, 15],
    });
    expect(fixedRes.snapshotBytes).toEqual({ min: 28, max: 28, final: 28 });

    const emptyTicksRes = runDeterminismCheck({
      createSim: () => new LockstepOnlyKitSim(),
      seed: 1337,
      config: SAMPLE_CFG,
      totalTicks: 24,
      commands: SAMPLE_CMDS,
      snapshotTicks: [],
    });
    expect(emptyTicksRes.snapshotTicksChecked).toEqual([]);
    expect(emptyTicksRes.snapshotBytes).toEqual({ min: 28, max: 28, final: 28 });

    // 2. Variable-size snapshot sim whose serialized payload size varies deterministically by tick
    class VariableSnapshotKitSim extends LockstepOnlyKitSim {
      private readonly sizeForTick: (tick: number) => number;

      public constructor(sizeForTick: (tick: number) => number) {
        super();
        this.sizeForTick = sizeForTick;
      }

      public override serialize(): Uint8Array {
        const base = super.serialize();
        const targetBytes = Math.max(base.byteLength, this.sizeForTick(this.getTick()));
        const out = new Uint8Array(targetBytes);
        out.set(base, 0);
        for (let i = base.byteLength; i < targetBytes; i += 1) {
          out[i] = (this.getTick() + i) & 0xff;
        }
        return out;
      }

      public override deserialize(bytes: Uint8Array): void {
        super.deserialize(bytes.subarray(0, 28));
      }
    }

    // Peak in the middle (tick 12 = 128 B), smaller at tick 5 (64 B), smallest at final tick 20 (32 B)
    const peakThenShrinkSize = (tick: number): number => {
      if (tick <= 5) return 64;
      if (tick <= 12) return 128;
      return 32;
    };

    const shrinkRes = runDeterminismCheck({
      createSim: () => new VariableSnapshotKitSim(peakThenShrinkSize),
      seed: 42,
      config: SAMPLE_CFG,
      totalTicks: 20,
      commands: SAMPLE_CMDS,
      snapshotTicks: [5, 12],
    });
    expect(shrinkRes.ok).toBe(true);
    expect(shrinkRes.snapshotBytes).toEqual({ min: 32, max: 128, final: 32 });

    // When totalTicks is included in snapshotTicks and peak tick 12 is not sampled, max reflects sampled ticks only
    const finalIncludedRes = runDeterminismCheck({
      createSim: () => new VariableSnapshotKitSim(peakThenShrinkSize),
      seed: 42,
      config: SAMPLE_CFG,
      totalTicks: 20,
      commands: SAMPLE_CMDS,
      snapshotTicks: [5, 20],
    });
    expect(finalIncludedRes.ok).toBe(true);
    expect(finalIncludedRes.snapshotBytes).toEqual({ min: 32, max: 64, final: 32 });

    // Monotonically growing sim where final tick is strictly larger than all intermediate snapshotTicks
    const growingRes = runDeterminismCheck({
      createSim: () => new VariableSnapshotKitSim((tick) => 28 + tick * 8),
      seed: 42,
      config: SAMPLE_CFG,
      totalTicks: 16,
      commands: SAMPLE_CMDS,
      snapshotTicks: [4, 10],
    });
    expect(growingRes.ok).toBe(true);
    expect(growingRes.snapshotBytes).toEqual({
      min: 28 + 4 * 8,
      max: 28 + 16 * 8,
      final: 28 + 16 * 8,
    });
  });
});
