import { describe, expect, it } from 'vitest';
import { firstDivergingDigestSlot } from '@terribleturtles/ironstep/sim';
import { Prng } from '@terribleturtles/ironstep/sim';
import { Timeline, compareCommands } from '@terribleturtles/ironstep/sim';
import {
  SWARM_CONFIG_BYTE_LENGTH,
  decodeCommandPacket,
  decodeReplayCommandStream,
  decodeTickCommands,
  decodeVarintU32,
  encodeCommandPacket,
  encodeReplayCommandStream,
  encodeTickCommands,
  encodeVarintU32,
  readSwarmConfigLE,
  sortCommandsIfNeeded,
  swarmConfigsEqual,
  writeSwarmConfigLE,
  zigzagDecodeI32,
  zigzagEncodeI32,
} from './codec.ts';
import type { SwarmCommandPacket } from './codec.ts';
import {
  BUILDING_EXTRACTOR,
  BUILDING_PYLON,
  BUILDING_TURRET_ARC,
  BUILDING_TURRET_GATLING,
  BUILDING_TURRET_LASER,
  BUILDING_TURRET_MORTAR,
  BUILDING_TURRET_PULSE,
  BUILDING_WALL,
  LARGE_CONFIG,
  MAP_LAYOUT_OPEN,
  PLACEABLE_BUILDING_IDS,
  RULE_FLAG_NONE,
  STANDARD_CONFIG,
  STRESS_CONFIG,
  UNIT_KIND_BREAKER,
  UNIT_KIND_RUNNER,
  UNIT_KIND_SWARMER,
  createClearUnitsCmd,
  createCompetitiveConfig,
  createPlaceBuildingCmd,
  createRemoveBuildingCmd,
  createSpawnSwarmCmd,
} from './config.ts';
import type { SwarmCommand, SwarmSimConfig } from './config.ts';
import {
  SNAPSHOT_FIXED_PREFIX_BYTES,
  SNAPSHOT_FORMAT_VERSION,
  SNAPSHOT_MAGIC,
  SNAPSHOT_PAYLOAD_FLAG_RAW_FULL,
  inspectSnapshotHeader,
} from './snapshot.ts';
import {
  SNAPSHOT_FORMAT_VERSION as FACADE_SNAPSHOT_FORMAT_VERSION,
  SNAPSHOT_MAGIC as FACADE_SNAPSHOT_MAGIC,
  SwarmSim,
  createSwarmSim,
  inspectSnapshotHeader as facadeInspectSnapshotHeader,
} from './swarmSim.ts';

const CODEC_TEST_FIXTURES = {
  maxReplayBudgetBytes: 20 * 1024,
  budgetCommandCount: 2000,
  matchTicks: 6000,
  embeddedBufferPrefix: 17,
  embeddedBufferSuffix: 11,
  oracleTicks: 240,
  pbtSeeds: [0xc0dec01, 0xc0dec02, 0xc0dec03, 0xc0dec04] as const,
} as const;

describe('codec.ts 100-byte SwarmSimConfig block & bounded LEB128/ZigZag varint codecs', () => {
  it('round-trips all 25 SwarmSimConfig fields in 100-byte little-endian layout and detects every single-field mutation', () => {
    expect(SWARM_CONFIG_BYTE_LENGTH).toBe(100);

    const configs: readonly SwarmSimConfig[] = [
      STANDARD_CONFIG,
      LARGE_CONFIG,
      STRESS_CONFIG,
      createCompetitiveConfig(STANDARD_CONFIG, 4),
      createCompetitiveConfig(LARGE_CONFIG, {
        playerCount: 8,
        mapLayoutId: MAP_LAYOUT_OPEN,
      }),
    ];

    for (const cfg of configs) {
      const bytes = writeSwarmConfigLE(cfg);
      expect(bytes.byteLength).toBe(SWARM_CONFIG_BYTE_LENGTH);
      const decoded = readSwarmConfigLE(bytes);
      expect(decoded).toEqual(cfg);
      expect(swarmConfigsEqual(cfg, decoded)).toBe(true);
      // Canonical idempotence: re-encoding decoded config produces identical 100 bytes
      expect(writeSwarmConfigLE(decoded)).toEqual(bytes);
    }

    // Embedded slice write & read with non-zero byteOffset
    const totalLen =
      CODEC_TEST_FIXTURES.embeddedBufferPrefix +
      SWARM_CONFIG_BYTE_LENGTH +
      CODEC_TEST_FIXTURES.embeddedBufferSuffix;
    const hostBuf = new Uint8Array(totalLen);
    hostBuf.fill(0xa5);
    const compCfg = createCompetitiveConfig(STANDARD_CONFIG, 6);
    writeSwarmConfigLE(compCfg, hostBuf, CODEC_TEST_FIXTURES.embeddedBufferPrefix);
    expect(hostBuf[0]).toBe(0xa5);
    expect(hostBuf[totalLen - 1]).toBe(0xa5);
    expect(
      readSwarmConfigLE(hostBuf, CODEC_TEST_FIXTURES.embeddedBufferPrefix),
    ).toEqual(compCfg);

    // Every single one of the 25 fields must affect swarmConfigsEqual
    const singleFieldMutations: readonly SwarmSimConfig[] = [
      { ...STANDARD_CONFIG, width: 84 },
      { ...STANDARD_CONFIG, height: 84 },
      { ...STANDARD_CONFIG, maxUnits: 4096 },
      { ...STANDARD_CONFIG, presetId: 9 },
      { ...STANDARD_CONFIG, coreHalfExtent: 2 },
      { ...STANDARD_CONFIG, startingCredits: 600 },
      { ...STANDARD_CONFIG, wallBuildCost: 12 },
      { ...STANDARD_CONFIG, wallRefundCredits: 5 },
      { ...STANDARD_CONFIG, wallMaxHp: 140 },
      { ...STANDARD_CONFIG, coreMaxHp: 6000 },
      { ...STANDARD_CONFIG, passiveIncomePerSec: 8 },
      { ...STANDARD_CONFIG, unitSpeedQ10: 160 },
      { ...STANDARD_CONFIG, unitMaxHp: 45 },
      { ...STANDARD_CONFIG, unitAttackDamage: 15 },
      { ...STANDARD_CONFIG, unitAttackCooldownTicks: 12 },
      { ...STANDARD_CONFIG, steeringKeepQ10: 700 },
      { ...STANDARD_CONFIG, separationRadiusQ10: 700 },
      { ...STANDARD_CONFIG, separationWeightQ10: 400 },
      { ...STANDARD_CONFIG, separationMaxNeighbors: 5 },
      { ...STANDARD_CONFIG, unitCollisionRadiusQ10: 200 },
      { ...STANDARD_CONFIG, initialSwarmCount: 10 },
      { ...STANDARD_CONFIG, waveDirectorEnabled: false },
      { ...STANDARD_CONFIG, mapLayoutId: MAP_LAYOUT_OPEN },
      { ...STANDARD_CONFIG, rulesFlags: RULE_FLAG_NONE },
      { ...STANDARD_CONFIG, playerCount: 3 },
    ];
    expect(singleFieldMutations.length).toBe(25);
    for (const mutated of singleFieldMutations) {
      expect(swarmConfigsEqual(STANDARD_CONFIG, mutated)).toBe(false);
    }

    // Reject truncated buffers and non-canonical / out-of-range binary words
    expect(() => readSwarmConfigLE(new Uint8Array(99))).toThrow(RangeError);

    const badBool = writeSwarmConfigLE(STANDARD_CONFIG);
    new DataView(badBool.buffer).setUint32(21 * 4, 2, true);
    expect(() => readSwarmConfigLE(badBool)).toThrow(RangeError);

    const badFlags = writeSwarmConfigLE(STANDARD_CONFIG);
    new DataView(badFlags.buffer).setUint32(23 * 4, 0x02, true);
    expect(() => readSwarmConfigLE(badFlags)).toThrow(RangeError);

    const badPlayers = writeSwarmConfigLE(STANDARD_CONFIG);
    new DataView(badPlayers.buffer).setInt32(24 * 4, 9, true);
    expect(() => readSwarmConfigLE(badPlayers)).toThrow(RangeError);
  });

  it('bijectively round-trips u32 LEB128 and i32 ZigZag boundary values and rejects 5-byte u32 overflows', () => {
    const u32Boundaries = [
      0,
      1,
      127,
      128,
      255,
      16383,
      16384,
      0x1fffff,
      0x200000,
      0x0fffffff,
      0x10000000,
      0x7fffffff,
      0x80000000,
      0xfffffffe,
      0xffffffff,
    ];
    for (const val of u32Boundaries) {
      const encoded = encodeVarintU32(val);
      expect(encoded.byteLength).toBeGreaterThanOrEqual(1);
      expect(encoded.byteLength).toBeLessThanOrEqual(5);
      const decoded = decodeVarintU32(encoded, 0);
      expect(decoded.value).toBe(val);
      expect(decoded.nextOffset).toBe(encoded.byteLength);
    }

    const i32Boundaries = [
      0,
      -1,
      1,
      -2,
      2,
      -64,
      63,
      -65,
      64,
      -8192,
      8191,
      -0x7fffffff,
      0x7fffffff,
      -0x80000000,
    ];
    expect(zigzagEncodeI32(-1)).toBe(1);
    expect(encodeVarintU32(zigzagEncodeI32(-1)).byteLength).toBe(1);
    for (const val of i32Boundaries) {
      const zz = zigzagEncodeI32(val);
      expect(zigzagDecodeI32(zz)).toBe(val);
      const bytes = encodeVarintU32(zz);
      expect(zigzagDecodeI32(decodeVarintU32(bytes, 0).value)).toBe(val);
    }

    // Max valid u32 (0xffffffff) in 5 bytes: [0xff, 0xff, 0xff, 0xff, 0x0f]
    const maxValid = new Uint8Array([0xff, 0xff, 0xff, 0xff, 0x0f]);
    expect(decodeVarintU32(maxValid, 0).value).toBe(0xffffffff);

    // 5-byte overflow (2^32 = [0x80, 0x80, 0x80, 0x80, 0x10]) MUST NOT wrap to 0!
    expect(() =>
      decodeVarintU32(new Uint8Array([0x80, 0x80, 0x80, 0x80, 0x10]), 0),
    ).toThrow(RangeError);
    expect(() =>
      decodeVarintU32(new Uint8Array([0xff, 0xff, 0xff, 0xff, 0x7f]), 0),
    ).toThrow(RangeError);

    // >5-byte continuation overflow
    expect(() =>
      decodeVarintU32(new Uint8Array([0x80, 0x80, 0x80, 0x80, 0x80, 0x01]), 0),
    ).toThrow(RangeError);

    // Truncated varints
    expect(() => decodeVarintU32(new Uint8Array([]), 0)).toThrow(RangeError);
    expect(() => decodeVarintU32(new Uint8Array([0x80]), 0)).toThrow(RangeError);
    expect(() =>
      decodeVarintU32(new Uint8Array([0xff, 0xff, 0xff, 0x80]), 0),
    ).toThrow(RangeError);
  });

  it('enforces isCommandAllowedInConfig in competitive mode and rejects malformed command packets and OOM counts', () => {
    const compCfg = createCompetitiveConfig(STANDARD_CONFIG, 4);
    const placeCmd = createPlaceBuildingCmd(25, 0, 2, 18, 22, BUILDING_PYLON);
    const spawnCmd = createSpawnSwarmCmd(25, 1, 2, 100, -1, -1, UNIT_KIND_SWARMER);
    const clearCmd = createClearUnitsCmd(25, 2, 1);

    // Valid build packet succeeds under competitive config
    const validPacket: SwarmCommandPacket = {
      branchId: 3,
      tick: 25,
      commands: [placeCmd],
    };
    const packetBytes = encodeCommandPacket(validPacket, compCfg);
    expect(decodeCommandPacket(packetBytes, compCfg)).toEqual(validPacket);

    // Debug opcodes succeed under sandbox STANDARD_CONFIG
    const sandboxTickBytes = encodeTickCommands([placeCmd, spawnCmd, clearCmd], STANDARD_CONFIG);
    expect(decodeTickCommands(sandboxTickBytes, 25, STANDARD_CONFIG)).toEqual([
      placeCmd,
      spawnCmd,
      clearCmd,
    ]);

    // Competitive config blocks debug opcodes on BOTH encode and decode (ingress/verifier gate!)
    expect(() =>
      encodeCommandPacket({ branchId: 0, tick: 25, commands: [spawnCmd] }, compCfg),
    ).toThrow(RangeError);
    expect(() => encodeTickCommands([clearCmd], compCfg)).toThrow(RangeError);
    expect(() => encodeReplayCommandStream([spawnCmd], compCfg)).toThrow(RangeError);
    expect(() => decodeTickCommands(sandboxTickBytes, 25, compCfg)).toThrow(RangeError);

    const sandboxReplayBytes = encodeReplayCommandStream(
      [placeCmd, spawnCmd],
      STANDARD_CONFIG,
    );
    expect(() => decodeReplayCommandStream(sandboxReplayBytes, compCfg)).toThrow(
      RangeError,
    );

    // Trailing garbage bytes are rejected
    const withTrailing = new Uint8Array(packetBytes.byteLength + 1);
    withTrailing.set(packetBytes, 0);
    withTrailing[packetBytes.byteLength] = 0;
    expect(() => decodeCommandPacket(withTrailing, compCfg)).toThrow(RangeError);

    // Malicious huge count varint (0xffffffff) rejected immediately without OOM allocation
    const oomPayload = new Uint8Array([0xff, 0xff, 0xff, 0xff, 0x0f]);
    expect(() => decodeTickCommands(oomPayload, 1, compCfg)).toThrow(RangeError);
    expect(() => decodeReplayCommandStream(oomPayload, compCfg)).toThrow(RangeError);
  });

  it('encodes a realistic 2,000-command 5-minute co-op replay stream well under the 20 KB budget', () => {
    const compCfg = createCompetitiveConfig(STANDARD_CONFIG, 4);
    const rng = new Prng(0x2000b0d9);
    const commands: SwarmCommand[] = [];
    const buildableIds = [
      BUILDING_WALL,
      BUILDING_PYLON,
      BUILDING_EXTRACTOR,
      BUILDING_TURRET_PULSE,
      BUILDING_TURRET_GATLING,
      BUILDING_TURRET_MORTAR,
      BUILDING_TURRET_LASER,
      BUILDING_TURRET_ARC,
    ] as const;

    // Generate 2,000 co-op commands across ~650 active ticks over 0..6000 (including wall drag bursts)
    let tick = 5;
    let seq = 0;
    while (commands.length < CODEC_TEST_FIXTURES.budgetCommandCount) {
      const burstLen = Math.min(
        rng.nextRange(1, 5),
        CODEC_TEST_FIXTURES.budgetCommandCount - commands.length,
      );
      const playerId = rng.nextRange(1, 4);
      for (let b = 0; b < burstLen; b++) {
        const tx = rng.nextRange(3, compCfg.width - 4);
        const ty = rng.nextRange(3, compCfg.height - 4);
        if (rng.nextInt(10) === 0) {
          commands.push(createRemoveBuildingCmd(tick, seq++, playerId, tx, ty));
        } else {
          const bId = buildableIds[rng.nextInt(buildableIds.length)] ?? BUILDING_WALL;
          commands.push(createPlaceBuildingCmd(tick, seq++, playerId, tx, ty, bId));
        }
      }
      tick = Math.min(CODEC_TEST_FIXTURES.matchTicks, tick + rng.nextRange(1, 16));
      if (tick === CODEC_TEST_FIXTURES.matchTicks && commands.length < CODEC_TEST_FIXTURES.budgetCommandCount) {
        // Keep adding final-tick commands if needed
      }
    }

    expect(commands.length).toBe(CODEC_TEST_FIXTURES.budgetCommandCount);
    const streamBytes = encodeReplayCommandStream(commands, compCfg);
    expect(streamBytes.byteLength).toBeLessThan(CODEC_TEST_FIXTURES.maxReplayBudgetBytes);

    const decoded = decodeReplayCommandStream(streamBytes, compCfg);
    const expectedSorted = [...commands].sort(compareCommands);
    expect(decoded).toEqual(expectedSorted);
  });

  it('satisfies roundtrip, canonical-sort idempotence, and SwarmSim lockstep execution equivalence across a deterministic PBT corpus', () => {
    for (const seed of CODEC_TEST_FIXTURES.pbtSeeds) {
      const rng = new Prng(seed);
      const unsorted: SwarmCommand[] = [];
      const count = rng.nextRange(40, 90);

      for (let i = 0; i < count; i++) {
        const tick = rng.nextRange(1, CODEC_TEST_FIXTURES.oracleTicks);
        const seq = rng.nextInt(8) === 0 ? rng.nextRange(0, 3) : i;
        const playerId = rng.nextRange(1, 4);
        const roll = rng.nextInt(10);

        if (roll < 6) {
          const bId =
            PLACEABLE_BUILDING_IDS[rng.nextInt(PLACEABLE_BUILDING_IDS.length)] ??
            BUILDING_WALL;
          unsorted.push(
            createPlaceBuildingCmd(
              tick,
              seq,
              playerId,
              rng.nextRange(4, STANDARD_CONFIG.width - 5),
              rng.nextRange(4, STANDARD_CONFIG.height - 5),
              bId,
            ),
          );
        } else if (roll < 8) {
          unsorted.push(
            createRemoveBuildingCmd(
              tick,
              seq,
              playerId,
              rng.nextRange(4, STANDARD_CONFIG.width - 5),
              rng.nextRange(4, STANDARD_CONFIG.height - 5),
            ),
          );
        } else if (roll === 8) {
          const unitKinds = [UNIT_KIND_SWARMER, UNIT_KIND_BREAKER, UNIT_KIND_RUNNER];
          const uk = unitKinds[rng.nextInt(unitKinds.length)] ?? UNIT_KIND_SWARMER;
          const perim = rng.nextInt(2) === 0;
          unsorted.push(
            createSpawnSwarmCmd(
              tick,
              seq,
              playerId,
              rng.nextRange(4, 24),
              perim ? -1 : rng.nextRange(5, STANDARD_CONFIG.width - 6),
              perim ? -1 : rng.nextRange(5, STANDARD_CONFIG.height - 6),
              uk,
            ),
          );
        } else {
          unsorted.push(createClearUnitsCmd(tick, seq, playerId));
        }
      }

      const canonical = [...unsorted].sort(compareCommands);

      // 1. Replay stream roundtrip + canonical-sort normalization + re-encode idempotence
      const replayBytes = encodeReplayCommandStream(unsorted, STANDARD_CONFIG);
      const replayDecoded = decodeReplayCommandStream(replayBytes, STANDARD_CONFIG);
      expect(replayDecoded).toEqual(canonical);
      expect(encodeReplayCommandStream(replayDecoded, STANDARD_CONFIG)).toEqual(
        replayBytes,
      );

      // 2. Per-tick & command-packet roundtrips match disjoint tick partitions
      const rawTimeline = new Timeline<SwarmCommand>();
      rawTimeline.recordCommands(unsorted);
      for (let t = 1; t <= CODEC_TEST_FIXTURES.oracleTicks; t++) {
        const tickSlice = rawTimeline.getCommandsForTick(t);
        const tickBytes = encodeTickCommands(tickSlice, STANDARD_CONFIG);
        expect(decodeTickCommands(tickBytes, t, STANDARD_CONFIG)).toEqual(tickSlice);

        const pkt: SwarmCommandPacket = {
          branchId: (seed + t) >>> 0,
          tick: t,
          commands: tickSlice,
        };
        const pktBytes = encodeCommandPacket(pkt, STANDARD_CONFIG);
        expect(decodeCommandPacket(pktBytes, STANDARD_CONFIG)).toEqual(pkt);
      }

      // 3. End-to-end SwarmSim lockstep execution parity: raw timeline vs decoded wire stream
      const decodedTimeline = new Timeline<SwarmCommand>();
      decodedTimeline.recordCommands(replayDecoded);

      const simDirect = createSwarmSim();
      simDirect.init(seed, STANDARD_CONFIG);
      const simFromWire = createSwarmSim();
      simFromWire.init(seed, STANDARD_CONFIG);

      for (let t = 1; t <= CODEC_TEST_FIXTURES.oracleTicks; t++) {
        simDirect.step(t, rawTimeline.getCommandsForTick(t));
        simFromWire.step(t, decodedTimeline.getCommandsForTick(t));
      }

      expect(firstDivergingDigestSlot(simDirect.hash(), simFromWire.hash())).toBeNull();
      expect(simFromWire.hash()).toEqual(simDirect.hash());
    }
  });

  it('exports sortCommandsIfNeeded with zero-copy fast path on canonical inputs and non-mutating sort on unsorted inputs', () => {
    const empty: readonly SwarmCommand[] = [];
    expect(sortCommandsIfNeeded(empty)).toBe(empty);

    const single: readonly SwarmCommand[] = [
      createPlaceBuildingCmd(4, 0, 1, 12, 14, BUILDING_WALL),
    ];
    expect(sortCommandsIfNeeded(single)).toBe(single);

    const c1 = createPlaceBuildingCmd(4, 0, 1, 12, 14, BUILDING_WALL);
    const c2 = createPlaceBuildingCmd(4, 0, 2, 13, 14, BUILDING_WALL);
    const c3 = createPlaceBuildingCmd(4, 1, 1, 14, 14, BUILDING_WALL);
    const c4 = createPlaceBuildingCmd(5, 0, 1, 15, 14, BUILDING_WALL);
    const canonical: readonly SwarmCommand[] = [c1, c2, c3, c4];
    expect(sortCommandsIfNeeded(canonical)).toBe(canonical);

    const unsorted = [c3, c4, c2, c1];
    const unsortedSnapshot = [...unsorted];
    const sorted = sortCommandsIfNeeded(unsorted);
    expect(sorted).not.toBe(unsorted);
    expect(sorted).toEqual(canonical);
    expect(unsorted).toEqual(unsortedSnapshot);
  });

  it('unifies Snapshot v7 244-byte header with canonical 100-byte SwarmSimConfig LE block, validates payloadFlags/reserved === 0, and places static tiles + portals before mutable world/unit state', () => {
    expect(SNAPSHOT_FORMAT_VERSION).toBe(7);
    expect(FACADE_SNAPSHOT_FORMAT_VERSION).toBe(SNAPSHOT_FORMAT_VERSION);
    expect(FACADE_SNAPSHOT_MAGIC).toBe(SNAPSHOT_MAGIC);
    expect(facadeInspectSnapshotHeader).toBe(inspectSnapshotHeader);
    expect(SNAPSHOT_PAYLOAD_FLAG_RAW_FULL).toBe(0);
    expect(SNAPSHOT_FIXED_PREFIX_BYTES).toBe(12);

    const compCfg = createCompetitiveConfig(STANDARD_CONFIG, {
      playerCount: 3,
      mapLayoutId: MAP_LAYOUT_OPEN,
    });
    const sim = createSwarmSim();
    sim.init(0x7070c0de, compCfg);
    sim.step(1, [
      createPlaceBuildingCmd(1, 0, 1, 44, 40, BUILDING_PYLON),
      createPlaceBuildingCmd(1, 1, 2, 45, 40, BUILDING_TURRET_PULSE),
    ]);
    for (let t = 2; t <= 605; t++) {
      sim.step(t, []);
    }

    const state = sim.getState();
    expect(state.activeUnits).toBeGreaterThan(0);
    const snapBytes = sim.serialize();
    const view = new DataView(snapBytes.buffer, snapBytes.byteOffset, snapBytes.byteLength);

    // Fixed 12-byte prefix + 8-byte aligned '0.3.0' + 224-byte scalars = 244-byte header
    expect(view.getUint32(0, true)).toBe(SNAPSHOT_MAGIC);
    expect(view.getUint16(4, true)).toBe(7);
    const versionLen = view.getUint16(6, true);
    expect(view.getUint16(8, true)).toBe(SNAPSHOT_PAYLOAD_FLAG_RAW_FULL);
    expect(view.getUint16(10, true)).toBe(0);

    const header = inspectSnapshotHeader(snapBytes);
    expect(header.formatVersion).toBe(7);
    expect(header.payloadFlags).toBe(0);
    expect(header.headerByteLength).toBe(244);
    expect(header.expectedByteLength).toBe(snapBytes.byteLength);
    expect(header.config).toEqual(compCfg);

    // Canonical 100-byte SwarmSimConfig block is embedded contiguously at scalarBase + 8
    const versionPaddedLen = (versionLen + 3) & ~3;
    const scalarBase = SNAPSHOT_FIXED_PREFIX_BYTES + versionPaddedLen;
    const configOffset = scalarBase + 8;
    expect(readSwarmConfigLE(snapBytes, configOffset)).toEqual(compCfg);
    expect(
      snapBytes.subarray(configOffset, configOffset + SWARM_CONFIG_BYTE_LENGTH),
    ).toEqual(writeSwarmConfigLE(compCfg));

    // Static map section starts immediately at offset 244 with `tiles`, followed by portals
    const mapSize = compCfg.width * compCfg.height;
    expect(snapBytes.subarray(header.headerByteLength, header.headerByteLength + mapSize)).toEqual(
      state.tiles,
    );
    const portalsOffset = header.headerByteLength + mapSize;
    const buildingsOffset = portalsOffset + state.portalCount * 9;
    expect(snapBytes.subarray(buildingsOffset, buildingsOffset + mapSize)).toEqual(
      state.buildings,
    );

    // Full round-trip preserves all 5 subsystem hashes bit-for-bit
    const restored = new SwarmSim();
    restored.deserialize(snapBytes);
    expect(firstDivergingDigestSlot(sim.hash(), restored.hash())).toBeNull();

    // Non-zero payloadFlags, non-zero reserved word, and invalid embedded config words fail closed without mutating target state
    const existingSim = createSwarmSim();
    existingSim.init(0x11223344, STANDARD_CONFIG);
    existingSim.step(1, []);
    const hashBefore = existingSim.hash();

    for (const badFlag of [1, 0x00ff, 0x8000]) {
      const mutated = snapBytes.slice();
      new DataView(mutated.buffer).setUint16(8, badFlag, true);
      expect(() => inspectSnapshotHeader(mutated)).toThrow(/payloadFlags/i);
      expect(() => existingSim.deserialize(mutated)).toThrow(/payloadFlags/i);
      expect(existingSim.hash()).toEqual(hashBefore);
    }

    for (const badReserved of [1, 0x0100, 0xffff]) {
      const mutated = snapBytes.slice();
      new DataView(mutated.buffer).setUint16(10, badReserved, true);
      expect(() => inspectSnapshotHeader(mutated)).toThrow(/reserved/i);
      expect(() => existingSim.deserialize(mutated)).toThrow(/reserved/i);
      expect(existingSim.hash()).toEqual(hashBefore);
    }

    // Invalid embedded config words (waveDirectorEnabled = 2, mapLayoutId = 99) rejected via readSwarmConfigLE
    const badWaveFlag = snapBytes.slice();
    new DataView(badWaveFlag.buffer).setUint32(configOffset + 21 * 4, 2, true);
    expect(() => inspectSnapshotHeader(badWaveFlag)).toThrow(RangeError);
    expect(() => existingSim.deserialize(badWaveFlag)).toThrow(RangeError);
    expect(existingSim.hash()).toEqual(hashBefore);

    const badLayout = snapBytes.slice();
    new DataView(badLayout.buffer).setInt32(configOffset + 22 * 4, 99, true);
    expect(() => inspectSnapshotHeader(badLayout)).toThrow(RangeError);
    expect(() => existingSim.deserialize(badLayout)).toThrow(RangeError);
    expect(existingSim.hash()).toEqual(hashBefore);
  });
});
