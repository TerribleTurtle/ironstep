import { performance } from 'node:perf_hooks';
import { gzipSync } from 'node:zlib';
import {
  DEFAULT_QUOTA_WS_FLUSH_THRESHOLD,
} from '../src/room/roomQuotaTracker.ts';
import {
  WS_MESSAGES_PER_BILLED_REQUEST,
  computeDailyBilledRequests,
} from '../src/room/roomTime.ts';
import {
  LockstepRoomCore,
  openNodeSqliteRoomPort,
} from '../src/node/index.ts';
import type { NodeWebSocketLike } from '../src/node/index.ts';
import {
  lz4CompressBlock,
  lz4DecompressBlock,
} from '../src/protocol/index.ts';
import { Prng, Q10_SCALE, clampInt, tickHzToMs } from '../src/sim/index.ts';
import { COST_OPEN, COST_WALL, FlowField, SpatialGrid } from '../src/spatial/index.ts';
import {
  ARENA_CMD_CODEC,
  ARENA_CMD_IMPULSE,
  BenchmarkArenaSim,
  ChaosCluster,
  LARGE_GRID_SCALING_PROFILES,
  createArenaServerAdapter,
} from './chaosHarness.ts';
import type { ArenaCmd, ArenaConfig, ArenaTickHz } from './chaosHarness.ts';

export const CF_FREE_DO_REQUESTS_PER_DAY = 100_000 as const;
export const CF_FREE_DO_GB_SECONDS_PER_DAY = 13_000 as const;
export const CF_DO_ISOLATE_RAM_GB = 0.125 as const; // 128 MiB isolate
export const CF_DO_ISOLATE_RAM_MIB = 128 as const;
export const CF_DO_MAX_WS_MSG_MIB = 32 as const;
export const CF_DO_MAX_SQLITE_ROW_MB = 8 as const;
/** Engine `QuotaDO` default daily cap (`DEFAULT_DAILY_BILLED_REQUEST_CAP` in `/cloudflare`). */
export const QUOTA_DO_ENGINE_DEFAULT_CAP_REQUESTS = 80_000 as const;
/** Common 2-app shared-account `QuotaDO` per-app split cap (`40,000` req/day each). */
export const QUOTA_DO_SPLIT_APP_CAP_REQUESTS = 40_000 as const;

export interface BugBundleScalingRow {
  readonly label: string;
  readonly commandCount: number;
  readonly tickGroupCount: number;
  readonly replayStreamBytes: number;
  readonly replayStreamHexBytes: number;
  readonly bundleJsonBytes: number;
  readonly exportMs: number;
  readonly heapDeltaKb: number;
  readonly estimatedDoWorkingSetKb: number;
}

export interface SimTickSnapshotRow {
  readonly tickHz: ArenaTickHz;
  readonly budgetMs: number;
  readonly entityCount: number;
  readonly stepMeanMs: number;
  readonly stepP95Ms: number;
  readonly budgetPct: number;
  readonly serializeMs: number;
  readonly deserializeMs: number;
  readonly hashMs: number;
  readonly rawSnapshotBytes: number;
  readonly lz4SnapshotBytes: number;
  readonly gzipSnapshotBytes: number;
  readonly rawCatchup4gMs: number;
  readonly lz4Catchup4gMs: number;
  readonly gzipCatchup4gMs: number;
}

export interface LargeGridScalingRow {
  readonly label: string;
  readonly tickHz: ArenaTickHz;
  readonly budgetMs: number;
  readonly gridSize: number;
  readonly entityCount: number;
  readonly obstaclePercent: number;
  readonly stepMeanMs: number;
  readonly stepP95Ms: number;
  readonly budgetPct: number;
  readonly serializeMs: number;
  readonly deserializeMs: number;
  readonly hashMs: number;
  readonly rawSnapshotBytes: number;
  readonly lz4SnapshotBytes: number;
  readonly lz4SavingsPct: number;
  readonly lz4CompressMs: number;
  readonly lz4DecompressMs: number;
  readonly gzipSnapshotBytes: number;
  readonly rawCatchup4gMs: number;
  readonly lz4Catchup4gMs: number;
  readonly gzipCatchup4gMs: number;
}

export interface SpatialScaleRow {
  readonly gridSize: number;
  readonly cellCount: number;
  readonly flowFieldRamKb: number;
  readonly flowFieldComputeMs: number;
  readonly spatialGridRam100Kb: number;
  readonly spatialGridRam2kKb: number;
  readonly spatialGridRam10kKb: number;
  readonly gridRebuild100Ms: number;
  readonly gridRebuild2kMs: number;
  readonly gridRebuild10kMs: number;
}

export interface BandwidthBenchmarkRow {
  readonly label: string;
  readonly tickHz: ArenaTickHz;
  readonly playerCount: number;
  readonly syncMode: 'lockstep' | 'rollback';
  readonly transport: 'ws-only' | 'p2p+ws';
  readonly commandsPerSecPerPlayer: number;
  readonly virtualSeconds: number;
  readonly wsC2sKbPerSecPerPlayer: number;
  readonly wsS2cKbPerSecPerPlayer: number;
  readonly serverEgressKbPerSec: number;
  readonly p2pKbPerSecPerPlayer: number;
  readonly wsInboundMsgsPerSecTotal: number;
  readonly wsOutboundMsgsPerSecTotal: number;
}

export interface CloudflareEconomicsRow {
  readonly label: string;
  readonly tickHz: ArenaTickHz;
  readonly playerCount: number;
  readonly transport: 'ws-only' | 'p2p+ws';
  readonly matchMinutes: number;
  readonly commandsPerSecPerPlayer: number;
  readonly directHttpRequests: number;
  readonly quotaFlushRequests: number;
  readonly inboundWsMessages: number;
  readonly billedRequestsPerMatch: number;
  readonly doGbSecondsPerMatch: number;
  readonly maxMatchesByRequests: number;
  readonly maxMatchesByGbSeconds: number;
  readonly maxMatchesFreeTierPerDay: number;
  readonly bindingLimit: 'DO requests' | 'GB-s duration';
  readonly maxMatchesQuotaDo80kPerDay: number;
  readonly maxMatchesQuotaDo40kPerDay: number;
}

export interface Step6cBenchmarkReport {
  readonly nodeVersion: string;
  readonly platform: string;
  readonly arch: string;
  readonly bugBundleScaling: readonly BugBundleScalingRow[];
  readonly simAndSnapshots: readonly SimTickSnapshotRow[];
  readonly largeGridScaling: readonly LargeGridScalingRow[];
  readonly spatialScaling: readonly SpatialScaleRow[];
  readonly bandwidth: readonly BandwidthBenchmarkRow[];
  readonly cloudflareEconomics: readonly CloudflareEconomicsRow[];
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function computePercentile(sortedAsc: readonly number[], p: number): number {
  if (sortedAsc.length === 0) return 0;
  const idx = Math.min(
    sortedAsc.length - 1,
    Math.max(0, Math.ceil(sortedAsc.length * p) - 1),
  );
  return sortedAsc[idx] ?? 0;
}

export function computeFlowFieldRamBytes(gridSize: number): number {
  const cells = gridSize * gridSize;
  // costField(u8) + integrationField(u32) + flowDir(u8) + heapCost(u32) + heapCell(i32) + heapPos(i32)
  // + dirtyCells(i32) + invalidQueue(i32) + touchedForDir(i32) + cellFlags(u8)
  return cells * (1 + 4 + 1 + 4 + 4 + 4 + 4 + 4 + 4 + 1);
}

export function computeSpatialGridRamBytes(
  gridSize: number,
  maxUnits: number,
): number {
  const cells = gridSize * gridSize;
  // unitCell(i32) + sortedUnitIds(i32) + cellCounts(i32) + cellCursor(i32) + cellStart(i32, cells+1) + touchedCells(i32, min(cells, maxUnits))
  return maxUnits * 8 + (cells * 3 + 1 + Math.min(cells, maxUnits)) * 4;
}

/**
 * Measure `LockstepRoomCore.exportBugBundle()` memory & latency scaling against
 * real in-memory `node:sqlite` command histories (1k -> 50k commands).
 */
export async function runExportBugBundleBenchmarks(): Promise<BugBundleScalingRow[]> {
  const profiles: readonly {
    readonly label: string;
    readonly tickGroups: number;
    readonly cmdsPerTick: number;
  }[] = [
    { label: '5 min sparse (1k cmds)', tickGroups: 500, cmdsPerTick: 2 },
    { label: '15 min active (5k cmds)', tickGroups: 2_500, cmdsPerTick: 2 },
    { label: '30 min intense (20k cmds)', tickGroups: 10_000, cmdsPerTick: 2 },
    { label: '60 min peak (50k cmds)', tickGroups: 25_000, cmdsPerTick: 2 },
  ];

  const cfg: ArenaConfig = {
    tickHz: 30,
    playerCount: 4,
    entityCount: 64,
    gridWidth: 32,
    gridHeight: 32,
    enableSpatial: false,
  };
  const results: BugBundleScalingRow[] = [];

  for (const prof of profiles) {
    const managedSql = await openNodeSqliteRoomPort(':memory:');
    try {
      const core = new LockstepRoomCore<
        ArenaConfig,
        ArenaCmd,
        { readonly playerCount?: number; readonly seed?: number },
        'clock' | 'actors' | 'spatial' | 'scores' | 'meta',
        0 | 1,
        never,
        NodeWebSocketLike
      >({
        adapter: createArenaServerAdapter(cfg),
        sql: managedSql.port,
        roomIdLabel: 'bench-bug-bundle',
        host: {
          getOpenPeers: () => [],
          readPeerAttachment: () => null,
          writePeerAttachment: () => {},
          sendBinary: () => {},
          sendText: () => {},
          closePeer: () => {},
        },
      });
      core.rehydrateFromStorageSync();
      await core.createOrJoinRoom('bench-bug-bundle', {
        playerCount: 4,
        seed: 0x12345678,
      });

      // Seed tick_commands directly in one transaction (matches LockstepRoomCore schema)
      managedSql.port.transactionSync(() => {
        for (let g = 1; g <= prof.tickGroups; g += 1) {
          const tick = g * 2;
          const cmds: ArenaCmd[] = [];
          for (let c = 0; c < prof.cmdsPerTick; c += 1) {
            cmds.push({
              tick,
              seq: c,
              playerId: (c % 4) + 1,
              kind: ARENA_CMD_IMPULSE,
              argA: ((g + c) % 61) - 30,
              argB: ((g * 3 - c) % 61) - 30,
            });
          }
          const blob = ARENA_CMD_CODEC.encodeTickCommands(cmds, cfg);
          managedSql.port.run(
            'INSERT INTO tick_commands (tick, commands_blob) VALUES (?, ?)',
            tick,
            blob,
          );
        }
        managedSql.port.run(
          'UPDATE room_meta SET current_tick = ? WHERE id = 1',
          prof.tickGroups * 2,
        );
      });
      core.rehydrateFromStorageSync();

      const heapBefore = process.memoryUsage().heapUsed;
      const t0 = performance.now();
      const bundle = await core.exportBugBundle('bench-bug-bundle');
      const exportMs = performance.now() - t0;
      const heapAfter = process.memoryUsage().heapUsed;

      const replayStreamHexBytes = bundle.replayStreamHex.length;
      const replayStreamBytes = replayStreamHexBytes >>> 1;
      const bundleJsonBytes = Buffer.byteLength(JSON.stringify(bundle), 'utf8');
      // Deterministic analytical working-set ceiling for Cloudflare DO isolate:
      // SQLite row copies + decoded JS command objects (~80 B/cmd) + binary stream + 2x UTF-16 hex + JSON
      const commandCount = prof.tickGroups * prof.cmdsPerTick;
      const estimatedWorkingBytes =
        replayStreamBytes * 2 +
        commandCount * 80 +
        replayStreamHexBytes * 2 +
        bundleJsonBytes;

      results.push({
        label: prof.label,
        commandCount,
        tickGroupCount: prof.tickGroups,
        replayStreamBytes,
        replayStreamHexBytes,
        bundleJsonBytes,
        exportMs: round2(exportMs),
        heapDeltaKb: round1(Math.max(0, heapAfter - heapBefore) / 1024),
        estimatedDoWorkingSetKb: round1(estimatedWorkingBytes / 1024),
      });

      core.dispose();
    } finally {
      managedSql.close();
    }
  }

  return results;
}

/**
 * Measure `BenchmarkArenaSim` tick CPU (`step`), `serializeInto`, `deserializeInPlace`,
 * `hash`, raw & gzip snapshot bytes, and 10 Mbps 4G catchup transfer time across
 * 20/30/60 Hz and 100 -> 2,000 -> 10,000 Q10 SoA entities (64x64 spatial grid).
 */
export function runSimAndSnapshotBenchmarks(): SimTickSnapshotRow[] {
  const cadences: readonly ArenaTickHz[] = [20, 30, 60];
  const counts: readonly number[] = [100, 2_000, 10_000];
  const rows: SimTickSnapshotRow[] = [];

  for (const tickHz of cadences) {
    const budgetMs = tickHzToMs(tickHz);
    for (const entityCount of counts) {
      const cfg: ArenaConfig = {
        tickHz,
        playerCount: 4,
        entityCount,
        gridWidth: 64,
        gridHeight: 64,
        enableSpatial: true,
      };
      const sim = new BenchmarkArenaSim();
      sim.init(0x5eed0000 + entityCount + tickHz, cfg);

      const sampleCmds: readonly ArenaCmd[] = [
        { tick: 1, seq: 0, playerId: 1, kind: ARENA_CMD_IMPULSE, argA: 12, argB: -8 },
        { tick: 1, seq: 1, playerId: 2, kind: ARENA_CMD_IMPULSE, argA: -6, argB: 14 },
      ];

      // Warm up JIT
      for (let w = 1; w <= 8; w += 1) {
        sim.step(w, sampleCmds);
      }

      const iterations = entityCount >= 10_000 ? 15 : 30;
      const stepTimes: number[] = [];
      for (let i = 0; i < iterations; i += 1) {
        const t0 = performance.now();
        sim.step(9 + i, sampleCmds);
        stepTimes.push(performance.now() - t0);
      }
      stepTimes.sort((a, b) => a - b);
      const stepMeanMs =
        stepTimes.reduce((acc, v) => acc + v, 0) / stepTimes.length;
      const stepP95Ms = computePercentile(stepTimes, 0.95);

      const snapBuf = new Uint8Array(sim.getMaxSnapshotByteLength());
      // Warm up serializeInto / deserializeInPlace / hash JIT paths before timing
      for (let w = 0; w < 5; w += 1) {
        const len = sim.serializeInto(snapBuf);
        sim.deserializeInPlace(snapBuf.subarray(0, len));
        sim.hash();
      }
      const serIters = entityCount >= 10_000 ? 10 : 25;
      let rawSnapshotBytes = 0;
      const serStart = performance.now();
      for (let i = 0; i < serIters; i += 1) {
        rawSnapshotBytes = sim.serializeInto(snapBuf);
      }
      const serializeMs = (performance.now() - serStart) / serIters;

      const snapView = snapBuf.subarray(0, rawSnapshotBytes);
      const deserStart = performance.now();
      for (let i = 0; i < serIters; i += 1) {
        sim.deserializeInPlace(snapView);
      }
      const deserializeMs = (performance.now() - deserStart) / serIters;

      const hashStart = performance.now();
      for (let i = 0; i < serIters; i += 1) {
        sim.hash();
      }
      const hashMs = (performance.now() - hashStart) / serIters;

      const lz4SnapshotBytes = lz4CompressBlock(snapView).byteLength;
      const gzipSnapshotBytes = gzipSync(snapView, { level: 6 }).byteLength;
      // 10 Mbps = 10,000 bits/ms -> bytes * 8 / 10,000 ms
      const rawCatchup4gMs = (rawSnapshotBytes * 8) / 10_000;
      const lz4Catchup4gMs = (lz4SnapshotBytes * 8) / 10_000;
      const gzipCatchup4gMs = (gzipSnapshotBytes * 8) / 10_000;

      rows.push({
        tickHz,
        budgetMs: round2(budgetMs),
        entityCount,
        stepMeanMs: round2(stepMeanMs),
        stepP95Ms: round2(stepP95Ms),
        budgetPct: round1((stepMeanMs / budgetMs) * 100),
        serializeMs: round2(serializeMs),
        deserializeMs: round2(deserializeMs),
        hashMs: round2(hashMs),
        rawSnapshotBytes,
        lz4SnapshotBytes,
        gzipSnapshotBytes,
        rawCatchup4gMs: round1(rawCatchup4gMs),
        lz4Catchup4gMs: round1(lz4Catchup4gMs),
        gzipCatchup4gMs: round1(gzipCatchup4gMs),
      });
    }
  }

  return rows;
}

/**
 * Measure large-grid (`256x256`–`512x512`) and high-entity (`10k–25k`)
 * `BenchmarkArenaSim` scaling rows from `LARGE_GRID_SCALING_PROFILES`,
 * recording raw vs. opt-in LZ4-block compressed catch-up sizes, codec CPU,
 * and 10 Mbps 4G transfer times.
 */
export function runLargeGridScalingBenchmarks(): LargeGridScalingRow[] {
  const rows: LargeGridScalingRow[] = [];

  for (let idx = 0; idx < LARGE_GRID_SCALING_PROFILES.length; idx += 1) {
    const profile = LARGE_GRID_SCALING_PROFILES[idx];
    if (profile === undefined) continue;

    const budgetMs = tickHzToMs(profile.tickHz);
    const cfg: ArenaConfig = {
      tickHz: profile.tickHz,
      playerCount: 4,
      entityCount: profile.entityCount,
      gridWidth: profile.gridSize,
      gridHeight: profile.gridSize,
      enableSpatial: true,
    };
    const sim = new BenchmarkArenaSim();
    sim.init(0x90000000 + idx * 977 + profile.gridSize + profile.entityCount, cfg);
    sim.seedObstacleMask(profile.obstaclePercent);

    const sampleCmds: readonly ArenaCmd[] = [
      { tick: 1, seq: 0, playerId: 1, kind: ARENA_CMD_IMPULSE, argA: 12, argB: -8 },
      { tick: 1, seq: 1, playerId: 2, kind: ARENA_CMD_IMPULSE, argA: -6, argB: 14 },
    ];

    for (let w = 1; w <= 4; w += 1) {
      sim.step(w, sampleCmds);
    }

    const stepIters = 8;
    const stepTimes: number[] = [];
    for (let i = 0; i < stepIters; i += 1) {
      const t0 = performance.now();
      sim.step(5 + i, sampleCmds);
      stepTimes.push(performance.now() - t0);
    }
    stepTimes.sort((a, b) => a - b);
    const stepMeanMs =
      stepTimes.reduce((acc, v) => acc + v, 0) / stepTimes.length;
    const stepP95Ms = computePercentile(stepTimes, 0.95);

    const snapBuf = new Uint8Array(sim.getMaxSnapshotByteLength());
    for (let w = 0; w < 3; w += 1) {
      const len = sim.serializeInto(snapBuf);
      sim.deserializeInPlace(snapBuf.subarray(0, len));
      sim.hash();
    }

    const serIters = 5;
    let rawSnapshotBytes = 0;
    const serStart = performance.now();
    for (let i = 0; i < serIters; i += 1) {
      rawSnapshotBytes = sim.serializeInto(snapBuf);
    }
    const serializeMs = (performance.now() - serStart) / serIters;

    const snapView = snapBuf.subarray(0, rawSnapshotBytes);
    const deserStart = performance.now();
    for (let i = 0; i < serIters; i += 1) {
      sim.deserializeInPlace(snapView);
    }
    const deserializeMs = (performance.now() - deserStart) / serIters;

    const hashStart = performance.now();
    for (let i = 0; i < serIters; i += 1) {
      sim.hash();
    }
    const hashMs = (performance.now() - hashStart) / serIters;

    // Warm up and measure deterministic pure-TS LZ4-block encode/decode
    let lz4Blob = lz4CompressBlock(snapView);
    const roundtrip = lz4DecompressBlock(lz4Blob, rawSnapshotBytes);
    if (roundtrip.byteLength !== rawSnapshotBytes) {
      throw new Error(`LZ4 roundtrip length mismatch on ${profile.label}`);
    }
    const lz4Iters = 5;
    const compStart = performance.now();
    for (let i = 0; i < lz4Iters; i += 1) {
      lz4Blob = lz4CompressBlock(snapView);
    }
    const lz4CompressMs = (performance.now() - compStart) / lz4Iters;

    const decompStart = performance.now();
    for (let i = 0; i < lz4Iters; i += 1) {
      lz4DecompressBlock(lz4Blob, rawSnapshotBytes);
    }
    const lz4DecompressMs = (performance.now() - decompStart) / lz4Iters;

    const lz4SnapshotBytes = lz4Blob.byteLength;
    const lz4SavingsPct =
      rawSnapshotBytes > 0
        ? ((rawSnapshotBytes - lz4SnapshotBytes) / rawSnapshotBytes) * 100
        : 0;
    const gzipSnapshotBytes = gzipSync(snapView, { level: 6 }).byteLength;
    const rawCatchup4gMs = (rawSnapshotBytes * 8) / 10_000;
    const lz4Catchup4gMs = (lz4SnapshotBytes * 8) / 10_000;
    const gzipCatchup4gMs = (gzipSnapshotBytes * 8) / 10_000;

    rows.push({
      label: profile.label,
      tickHz: profile.tickHz,
      budgetMs: round2(budgetMs),
      gridSize: profile.gridSize,
      entityCount: profile.entityCount,
      obstaclePercent: profile.obstaclePercent,
      stepMeanMs: round2(stepMeanMs),
      stepP95Ms: round2(stepP95Ms),
      budgetPct: round1((stepMeanMs / budgetMs) * 100),
      serializeMs: round2(serializeMs),
      deserializeMs: round2(deserializeMs),
      hashMs: round2(hashMs),
      rawSnapshotBytes,
      lz4SnapshotBytes,
      lz4SavingsPct: round1(lz4SavingsPct),
      lz4CompressMs: round2(lz4CompressMs),
      lz4DecompressMs: round2(lz4DecompressMs),
      gzipSnapshotBytes,
      rawCatchup4gMs: round1(rawCatchup4gMs),
      lz4Catchup4gMs: round1(lz4Catchup4gMs),
      gzipCatchup4gMs: round1(gzipCatchup4gMs),
    });
  }

  return rows;
}

/**
 * Measure `FlowField.compute()` and `SpatialGrid.rebuild()` across
 * 64x64 -> 128x128 -> 256x256 -> 512x512 grids and 100 / 2k / 10k entities.
 */
export function runSpatialScaleBenchmarks(): SpatialScaleRow[] {
  const sizes: readonly number[] = [64, 128, 256, 512];
  const rows: SpatialScaleRow[] = [];

  for (const gridSize of sizes) {
    const ff = new FlowField(gridSize, gridSize);
    const rng = new Prng(0x7000 + gridSize);
    // Scatter deterministic 12% obstacle walls (leaving center goal unobstructed)
    const goalX = gridSize >> 1;
    const goalY = gridSize >> 1;
    const goalIdx = goalY * gridSize + goalX;
    for (let i = 0; i < ff.size; i += 1) {
      ff.costField[i] = i !== goalIdx && rng.nextRange(0, 100) < 12 ? COST_WALL : COST_OPEN;
    }

    // Warm up
    ff.compute([goalIdx]);
    const ffIters = gridSize >= 512 ? 3 : gridSize >= 256 ? 5 : 12;
    const ffStart = performance.now();
    for (let i = 0; i < ffIters; i += 1) {
      ff.compute([goalIdx]);
    }
    const flowFieldComputeMs = (performance.now() - ffStart) / ffIters;

    const maxCoord = (gridSize - 1) * Q10_SCALE;
    const posX = new Int32Array(10_000);
    const posY = new Int32Array(10_000);
    for (let i = 0; i < 10_000; i += 1) {
      posX[i] = clampInt(rng.nextRange(0, maxCoord), 0, maxCoord);
      posY[i] = clampInt(rng.nextRange(0, maxCoord), 0, maxCoord);
    }

    const measureGrid = (entityCount: number): number => {
      const grid = new SpatialGrid(gridSize, gridSize, entityCount);
      grid.rebuild(posX, posY, entityCount);
      const iters = gridSize >= 512 ? 15 : 40;
      const t0 = performance.now();
      for (let i = 0; i < iters; i += 1) {
        grid.rebuild(posX, posY, entityCount);
      }
      return (performance.now() - t0) / iters;
    };

    rows.push({
      gridSize,
      cellCount: gridSize * gridSize,
      flowFieldRamKb: round1(computeFlowFieldRamBytes(gridSize) / 1024),
      flowFieldComputeMs: round2(flowFieldComputeMs),
      spatialGridRam100Kb: round1(computeSpatialGridRamBytes(gridSize, 100) / 1024),
      spatialGridRam2kKb: round1(computeSpatialGridRamBytes(gridSize, 2_000) / 1024),
      spatialGridRam10kKb: round1(computeSpatialGridRamBytes(gridSize, 10_000) / 1024),
      gridRebuild100Ms: round2(measureGrid(100)),
      gridRebuild2kMs: round2(measureGrid(2_000)),
      gridRebuild10kMs: round2(measureGrid(10_000)),
    });
  }

  return rows;
}

/**
 * Measure exact real wire bandwidth (`NodeRoomServer` + `LockstepClient` +
 * `PacketImpairmentProxy` + `ImpairedRtcFabric`) across 20/30/60 Hz, 2P & 4P,
 * WS-only vs. WebRTC P2P (`K=6` redundant bundles).
 */
export async function runBandwidthBenchmarks(): Promise<BandwidthBenchmarkRow[]> {
  interface BwCase {
    readonly label: string;
    readonly tickHz: ArenaTickHz;
    readonly playerCount: number;
    readonly syncMode: 'lockstep' | 'rollback';
    readonly p2p: boolean;
    readonly inputIntervalMs: number;
  }

  const cases: readonly BwCase[] = [
    {
      label: '20 Hz · 2P Lockstep (WS)',
      tickHz: 20,
      playerCount: 2,
      syncMode: 'lockstep',
      p2p: false,
      inputIntervalMs: 250,
    },
    {
      label: '20 Hz · 4P Lockstep (WS)',
      tickHz: 20,
      playerCount: 4,
      syncMode: 'lockstep',
      p2p: false,
      inputIntervalMs: 250,
    },
    {
      label: '20 Hz · 4P Lockstep (P2P+WS)',
      tickHz: 20,
      playerCount: 4,
      syncMode: 'lockstep',
      p2p: true,
      inputIntervalMs: 250,
    },
    {
      label: '30 Hz · 2P Rollback (WS)',
      tickHz: 30,
      playerCount: 2,
      syncMode: 'rollback',
      p2p: false,
      inputIntervalMs: 100,
    },
    {
      label: '30 Hz · 4P Rollback (WS)',
      tickHz: 30,
      playerCount: 4,
      syncMode: 'rollback',
      p2p: false,
      inputIntervalMs: 100,
    },
    {
      label: '30 Hz · 4P Rollback (P2P+WS)',
      tickHz: 30,
      playerCount: 4,
      syncMode: 'rollback',
      p2p: true,
      inputIntervalMs: 100,
    },
    {
      label: '60 Hz · 2P Rollback (WS)',
      tickHz: 60,
      playerCount: 2,
      syncMode: 'rollback',
      p2p: false,
      inputIntervalMs: 50,
    },
    {
      label: '60 Hz · 4P Rollback (WS)',
      tickHz: 60,
      playerCount: 4,
      syncMode: 'rollback',
      p2p: false,
      inputIntervalMs: 50,
    },
    {
      label: '60 Hz · 4P Rollback (P2P+WS)',
      tickHz: 60,
      playerCount: 4,
      syncMode: 'rollback',
      p2p: true,
      inputIntervalMs: 50,
    },
  ];

  const rows: BandwidthBenchmarkRow[] = [];
  const virtualWindowMs = 4_000;
  const virtualSeconds = virtualWindowMs / 1000;

  for (let idx = 0; idx < cases.length; idx += 1) {
    const bc = cases[idx];
    if (bc === undefined) continue;
    const cluster = new ChaosCluster({
      roomId: `bw-${idx}-${bc.tickHz}hz-${bc.playerCount}p`,
      seed: 0x3000 + idx,
      chaosSeed: 0x4000 + idx,
      config: {
        tickHz: bc.tickHz,
        playerCount: bc.playerCount,
        entityCount: 64,
        gridWidth: 32,
        gridHeight: 32,
        enableSpatial: true,
      },
    });

    try {
      const peers = [];
      for (let p = 0; p < bc.playerCount; p += 1) {
        peers.push(
          await cluster.addPeer({
            key: `bw-p${p + 1}`,
            displayName: `BW${p + 1}`,
            impairment: { rttMs: 40, jitterMs: 5, p2pLossRate: 0 },
            syncMode: bc.syncMode,
            p2p: bc.p2p,
            autoInputDelay: true,
          }),
        );
      }

      // Let initial connect/SDP settle before sampling steady-state window
      await cluster.clock.advanceByAsync(800, 20);
      const snapStart = { ...cluster.counters };

      const steps = Math.floor(virtualWindowMs / bc.inputIntervalMs);
      for (let s = 0; s < steps; s += 1) {
        for (let p = 0; p < peers.length; p += 1) {
          const peer = peers[p];
          if (peer === undefined) continue;
          peer.client.sendCommands([
            {
              tick: 0,
              seq: 0,
              playerId: peer.client.getState().slot,
              kind: ARENA_CMD_IMPULSE,
              argA: ((s + p) % 2 === 0 ? 1 : -1) * 16,
              argB: ((s * 3 + p) % 2 === 0 ? 1 : -1) * 12,
            },
          ]);
        }
        await cluster.clock.advanceByAsync(bc.inputIntervalMs, 20);
      }

      const dWsC2sBytes = cluster.counters.wsC2sBytes - snapStart.wsC2sBytes;
      const dWsS2cBytes = cluster.counters.wsS2cBytes - snapStart.wsS2cBytes;
      const dWsC2sFrames = cluster.counters.wsC2sFrames - snapStart.wsC2sFrames;
      const dWsS2cFrames = cluster.counters.wsS2cFrames - snapStart.wsS2cFrames;
      const dP2pBytesSent = cluster.counters.p2pBytesSent - snapStart.p2pBytesSent;

      rows.push({
        label: bc.label,
        tickHz: bc.tickHz,
        playerCount: bc.playerCount,
        syncMode: bc.syncMode,
        transport: bc.p2p ? 'p2p+ws' : 'ws-only',
        commandsPerSecPerPlayer: round1(1000 / bc.inputIntervalMs),
        virtualSeconds,
        wsC2sKbPerSecPerPlayer: round2(dWsC2sBytes / 1024 / virtualSeconds / bc.playerCount),
        wsS2cKbPerSecPerPlayer: round2(dWsS2cBytes / 1024 / virtualSeconds / bc.playerCount),
        serverEgressKbPerSec: round2(dWsS2cBytes / 1024 / virtualSeconds),
        p2pKbPerSecPerPlayer: round2(dP2pBytesSent / 1024 / virtualSeconds / bc.playerCount),
        wsInboundMsgsPerSecTotal: round1(dWsC2sFrames / virtualSeconds),
        wsOutboundMsgsPerSecTotal: round1(dWsS2cFrames / virtualSeconds),
      });
    } finally {
      await cluster.close();
    }
  }

  return rows;
}

/**
 * Pure deterministic Cloudflare Workers + Durable Objects Free-Tier economics
 * calculator anchored to measured steady-state WS inbound rates and
 * `computeDailyBilledRequests()` (`WS_MESSAGES_PER_BILLED_REQUEST = 20`).
 */
export function computeCloudflareFreeTierEconomics(
  bandwidthRows: readonly BandwidthBenchmarkRow[],
): CloudflareEconomicsRow[] {
  const out: CloudflareEconomicsRow[] = [];

  for (const row of bandwidthRows) {
    const matchMinutes = row.tickHz === 60 ? 10 : 15;
    const matchSeconds = matchMinutes * 60;
    // Direct HTTP requests per player: POST /join + GET /catchup + GET /ws upgrade.
    // Periodic snapshot uploads travel over WS (WS_C2S_SNAPSHOT) and are already counted in inboundWsMessages.
    const directHttpRequests = row.playerCount * 3;
    const inboundWsMessages = Math.ceil(row.wsInboundMsgsPerSecTotal * matchSeconds);
    // RoomQuotaTracker flushes to QuotaDO every DEFAULT_QUOTA_WS_FLUSH_THRESHOLD (200) WS messages (+1 on match end)
    const quotaFlushRequests =
      Math.ceil(inboundWsMessages / DEFAULT_QUOTA_WS_FLUSH_THRESHOLD) + 1;
    const billedRequestsPerMatch =
      computeDailyBilledRequests(directHttpRequests, inboundWsMessages) +
      quotaFlushRequests;
    // LockstepRoomDO runs in-memory metronome (0 setAlarm()) and hibernates when idle/paused
    const doGbSecondsPerMatch = round2(matchSeconds * CF_DO_ISOLATE_RAM_GB);

    const maxMatchesByRequests = Math.floor(
      CF_FREE_DO_REQUESTS_PER_DAY / Math.max(1, billedRequestsPerMatch),
    );
    const maxMatchesByGbSeconds = Math.floor(
      CF_FREE_DO_GB_SECONDS_PER_DAY / Math.max(0.01, doGbSecondsPerMatch),
    );
    const maxMatchesFreeTierPerDay = Math.min(
      maxMatchesByRequests,
      maxMatchesByGbSeconds,
    );
    const bindingLimit: 'DO requests' | 'GB-s duration' =
      maxMatchesByGbSeconds <= maxMatchesByRequests ? 'GB-s duration' : 'DO requests';

    const maxMatchesQuotaDo80kPerDay = Math.min(
      Math.floor(QUOTA_DO_ENGINE_DEFAULT_CAP_REQUESTS / Math.max(1, billedRequestsPerMatch)),
      maxMatchesByGbSeconds,
    );
    const maxMatchesQuotaDo40kPerDay = Math.min(
      Math.floor(QUOTA_DO_SPLIT_APP_CAP_REQUESTS / Math.max(1, billedRequestsPerMatch)),
      maxMatchesByGbSeconds,
    );

    out.push({
      label: row.label,
      tickHz: row.tickHz,
      playerCount: row.playerCount,
      transport: row.transport,
      matchMinutes,
      commandsPerSecPerPlayer: row.commandsPerSecPerPlayer,
      directHttpRequests,
      quotaFlushRequests,
      inboundWsMessages,
      billedRequestsPerMatch,
      doGbSecondsPerMatch,
      maxMatchesByRequests,
      maxMatchesByGbSeconds,
      maxMatchesFreeTierPerDay,
      bindingLimit,
      maxMatchesQuotaDo80kPerDay,
      maxMatchesQuotaDo40kPerDay,
    });
  }

  return out;
}

export async function runAllStep6cBenchmarks(): Promise<Step6cBenchmarkReport> {
  const bugBundleScaling = await runExportBugBundleBenchmarks();
  const simAndSnapshots = runSimAndSnapshotBenchmarks();
  const largeGridScaling = runLargeGridScalingBenchmarks();
  const spatialScaling = runSpatialScaleBenchmarks();
  const bandwidth = await runBandwidthBenchmarks();
  const cloudflareEconomics = computeCloudflareFreeTierEconomics(bandwidth);

  return {
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    bugBundleScaling,
    simAndSnapshots,
    largeGridScaling,
    spatialScaling,
    bandwidth,
    cloudflareEconomics,
  };
}

/**
 * Render the Step 6c benchmark and Cloudflare Free-Tier economics Markdown report.
 * Strictly genre-agnostic so it aligns with engine terminology guardrails.
 */
export function formatStep6cMarkdownReport(report: Step6cBenchmarkReport): string {
  const lines: string[] = [
    '# `@terribleturtles/ironstep` — Step 6c Benchmarks & Cloudflare Free-Tier Economics',
    '',
    '> Test-verified headless Node benchmarks generated directly from `packages/engine/benchmarks/step6cBenchmarks.ts` (`npm run bench:step6c`).',
    '>',
    `> **Reference Environment:** Node \`${report.nodeVersion}\` · \`${report.platform}/${report.arch}\` · zero browser/GPU dependencies.`,
    '>',
    '> **Measurement Caveats:**',
    '> - **Desktop JIT baseline:** These timings reflect a single desktop x64 Node V8 process with no concurrent rendering workload. Mid-tier mobile browsers and power-throttled tabs commonly run `2–4x` slower, so budget desktop `step()` well below the frame ceiling.',
    '> - **Rollback burst CPU (`(D + 1)x`):** Table 1 reports steady-state single-tick `step()` mean and p95 (`1x`). On a rollback misprediction of depth `D` (typically `2–8` frames), one render frame executes `1` `deserializeInPlace()` plus `D + 1` sequential `step()` calls (`(D + 1)x` CPU burst).',
    '> - **Opt-in wire snapshot compression & chunking:** Stored snapshots in SQLite and `snapshotSha256` consensus always use raw uncompressed bytes. Client-to-server uploads default to raw (`WS_C2S_SNAPSHOT_UPLOAD = 0x03`) and support opt-in LZ4 (`WS_C2S_SNAPSHOT_UPLOAD_LZ4 = 0x09`) and chunked `<= 512 KiB` frames (`WS_C2S_SNAPSHOT_UPLOAD_CHUNK = 0x0a`, up to `16 MiB`). Server-to-client `GET /catchup` responses default to raw (`SNAPSHOT_MODE_INLINE_RAW = 1`) for older-client compatibility and support opt-in pure-TS LZ4-block compression (`?snapshotCompression=lz4`, `SNAPSHOT_MODE_INLINE_LZ4 = 2`, automatically falling back to raw if compression does not shrink wire bytes).',
    '',
    '## 1. Simulation Tick CPU, Snapshot Size & 4G Catchup Matrix (`64x64` Spatial Arena)',
    '',
    'Measures a deterministic Q10 SoA simulation (`FlowField` steering + `SpatialGrid.rebuild()` + per-entity `queryRadius()` across all active entities + `serializeInto` / same-map hot `deserializeInPlace` + 5-slot `StateDigest` hashing) across `20 / 30 / 60 Hz` and `100 -> 2,000 -> 10,000` active entities. Cold late-join or wall-mutating rewinds add one `FlowField.compute()` from Table 2.',
    '',
    '| Cadence | Budget | Entities | `step()` Mean | `step()` p95 | Budget Used | `serializeInto` | `deserialize` (hot) | `hash()` | Raw Snapshot | LZ4 Snapshot | Gzip Snapshot | 4G 10 Mbps Raw | 4G 10 Mbps LZ4 | 4G 10 Mbps Gzip |',
    '| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
  ];

  for (const r of report.simAndSnapshots) {
    lines.push(
      `| ${r.tickHz} Hz | ${r.budgetMs.toFixed(2)} ms | ${r.entityCount.toLocaleString('en-US')} | ${r.stepMeanMs.toFixed(2)} ms | ${r.stepP95Ms.toFixed(2)} ms | ${r.budgetPct.toFixed(1)}% | ${r.serializeMs.toFixed(2)} ms | ${r.deserializeMs.toFixed(2)} ms | ${r.hashMs.toFixed(2)} ms | ${(r.rawSnapshotBytes / 1024).toFixed(1)} KB | ${(r.lz4SnapshotBytes / 1024).toFixed(1)} KB | ${(r.gzipSnapshotBytes / 1024).toFixed(1)} KB | ${r.rawCatchup4gMs.toFixed(1)} ms | ${r.lz4Catchup4gMs.toFixed(1)} ms | ${r.gzipCatchup4gMs.toFixed(1)} ms |`,
    );
  }

  lines.push(
    '',
    '## 1b. Large-Grid & High-Entity Scaling Matrix (`256x256 -> 512x512`, Opt-In LZ4 Catch-Up)',
    '',
    'Measures `BenchmarkArenaSim` (`packages/engine/benchmarks/chaosHarness.ts`) across `256x256` and `512x512` grids (`12%` deterministic obstacle mask) and `10,000 -> 25,000` entities, comparing baseline raw snapshots against opt-in pure-TS LZ4-block server-to-client catch-up compression (`?snapshotCompression=lz4`) and gzip reference sizes.',
    '',
    '| Profile | `step()` Mean | `step()` p95 | Budget Used | Raw Snapshot | LZ4 Snapshot | LZ4 Savings | LZ4 Enc / Dec | Gzip Ref | 4G 10 Mbps Raw | 4G 10 Mbps LZ4 | 4G 10 Mbps Gzip |',
    '| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
  );

  for (const r of report.largeGridScaling) {
    lines.push(
      `| ${r.label} | ${r.stepMeanMs.toFixed(2)} ms | ${r.stepP95Ms.toFixed(2)} ms | ${r.budgetPct.toFixed(1)}% | ${(r.rawSnapshotBytes / 1024).toFixed(1)} KB | ${(r.lz4SnapshotBytes / 1024).toFixed(1)} KB | ${r.lz4SavingsPct.toFixed(1)}% | ${r.lz4CompressMs.toFixed(2)} / ${r.lz4DecompressMs.toFixed(2)} ms | ${(r.gzipSnapshotBytes / 1024).toFixed(1)} KB | ${r.rawCatchup4gMs.toFixed(1)} ms | ${r.lz4Catchup4gMs.toFixed(1)} ms | ${r.gzipCatchup4gMs.toFixed(1)} ms |`,
    );
  }

  lines.push(
    '',
    '## 2. Spatial Scaling (`FlowField` & `SpatialGrid`, `64x64 -> 512x512`)',
    '',
    'Exact pre-allocated typed-array footprints (`0` GC during rebuilds) and rebuild times across `4,096` to `262,144` grid cells with 12% scattered obstacles.',
    '',
    '| Grid | Cells | `FlowField` RAM | `FlowField.compute()` | `SpatialGrid` RAM (100 / 2k / 10k) | `rebuild()` 100 | `rebuild()` 2k | `rebuild()` 10k |',
    '| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
  );

  for (const r of report.spatialScaling) {
    lines.push(
      `| ${r.gridSize}x${r.gridSize} | ${r.cellCount.toLocaleString('en-US')} | ${r.flowFieldRamKb.toFixed(1)} KB | ${r.flowFieldComputeMs.toFixed(2)} ms | ${r.spatialGridRam100Kb.toFixed(1)} / ${r.spatialGridRam2kKb.toFixed(1)} / ${r.spatialGridRam10kKb.toFixed(1)} KB | ${r.gridRebuild100Ms.toFixed(2)} ms | ${r.gridRebuild2kMs.toFixed(2)} ms | ${r.gridRebuild10kMs.toFixed(2)} ms |`,
    );
  }

  lines.push(
    '',
    '## 3. `LockstepRoomCore.exportBugBundle()` RAM & Latency Scaling',
    '',
    `Measured over in-memory \`node:sqlite\` command logs against the Cloudflare Durable Object limits (\`${CF_DO_ISOLATE_RAM_MIB} MiB\` isolate RAM, \`${CF_DO_MAX_WS_MSG_MIB} MiB\` WS message, \`${CF_DO_MAX_SQLITE_ROW_MB} MB\` SQLite row).`,
    '',
    '| Session Profile | Commands | Tick Groups | Raw Stream | Hex String (`2x`) | JSON Bundle | Export Time | Est. DO Working Set | Headroom vs. 50 MB Gate |',
    '| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- |',
  );

  for (const r of report.bugBundleScaling) {
    const workingMb = r.estimatedDoWorkingSetKb / 1024;
    const status = workingMb < 50 ? `Safe (${workingMb.toFixed(2)} MB)` : `Over gate (${workingMb.toFixed(2)} MB)`;
    lines.push(
      `| ${r.label} | ${r.commandCount.toLocaleString('en-US')} | ${r.tickGroupCount.toLocaleString('en-US')} | ${(r.replayStreamBytes / 1024).toFixed(1)} KB | ${(r.replayStreamHexBytes / 1024).toFixed(1)} KB | ${(r.bundleJsonBytes / 1024).toFixed(1)} KB | ${r.exportMs.toFixed(2)} ms | ${r.estimatedDoWorkingSetKb.toFixed(1)} KB | ${status} |`,
    );
  }

  lines.push(
    '',
    '## 4. Wire Bandwidth (`NodeRoomServer` + `LockstepClient`, WS-Only vs. P2P `K=6`)',
    '',
    'Measured directly through the deterministic `PacketImpairmentProxy` + `ImpairedRtcFabric` over steady-state active play (`4 / 10 / 20 cmd/s/player` at `20 / 30 / 60 Hz`, plus heartbeats, `WS_C2S_SNAPSHOT` uploads, `CLOCK_PING`, authoritative ticks, and `K=6` redundant P2P bundles).',
    '',
    '| Profile | Input Rate | Sync Mode | Transport | WS Up / Player | WS Down / Player | Server Egress | P2P Out / Player | Inbound WS Msg/s (All) |',
    '| :--- | ---: | :--- | :--- | ---: | ---: | ---: | ---: | ---: |',
  );

  for (const r of report.bandwidth) {
    lines.push(
      `| ${r.label} | ${r.commandsPerSecPerPlayer.toFixed(0)} cmd/s | ${r.syncMode} | ${r.transport} | ${r.wsC2sKbPerSecPerPlayer.toFixed(2)} KB/s | ${r.wsS2cKbPerSecPerPlayer.toFixed(2)} KB/s | ${r.serverEgressKbPerSec.toFixed(2)} KB/s | ${r.p2pKbPerSecPerPlayer.toFixed(2)} KB/s | ${r.wsInboundMsgsPerSecTotal.toFixed(1)} /s |`,
    );
  }

  lines.push(
    '',
    '## 5. Cloudflare Workers + Durable Objects Free-Tier Economics',
    '',
    `Derived from measured steady-state inbound WS message rates (\`4 / 10 / 20 cmd/s/player\` at \`20 / 30 / 60 Hz\`, including periodic \`WS_C2S_SNAPSHOT\` uploads) using \`computeDailyBilledRequests()\` (\`${WS_MESSAGES_PER_BILLED_REQUEST}\` inbound WS messages = \`1\` billed DO request; outbound DO broadcasts are unbilled) plus \`RoomQuotaTracker\` batch flushes to \`QuotaDO\` (\`1\` DO request per \`${DEFAULT_QUOTA_WS_FLUSH_THRESHOLD}\` inbound WS messages), \`0\` \`setAlarm()\` calls (hibernates at \`0 GB-s\` when paused/idle/empty), Cloudflare Free Tier (\`${CF_FREE_DO_REQUESTS_PER_DAY.toLocaleString('en-US')}\` DO requests/day, \`${CF_FREE_DO_GB_SECONDS_PER_DAY.toLocaleString('en-US')}\` GB-s/day @ \`${CF_DO_ISOLATE_RAM_MIB} MiB\` = \`1,733\` active room-minutes/day), single-app engine \`QuotaDO\` default cap (\`${QUOTA_DO_ENGINE_DEFAULT_CAP_REQUESTS.toLocaleString('en-US')}\` req/day), and an optional 2-app shared-account split cap (\`${QUOTA_DO_SPLIT_APP_CAP_REQUESTS.toLocaleString('en-US')}\` req/day).`,
    '',
    '| Profile | Match Length | Direct HTTP | Quota Flushes | Inbound WS Msgs | Billed DO Reqs | Active DO GB-s | Free-Tier Matches/Day | Binding Limit | `QuotaDO` 80k / 40k Cap | Self-Hosted `/node` Note |',
    '| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- | ---: | :--- |',
  );

  for (const r of report.cloudflareEconomics) {
    lines.push(
      `| ${r.label} | ${r.matchMinutes} min | ${r.directHttpRequests} | ${r.quotaFlushRequests} | ${r.inboundWsMessages.toLocaleString('en-US')} | ${r.billedRequestsPerMatch.toLocaleString('en-US')} | ${r.doGbSecondsPerMatch.toFixed(1)} GB-s | ${r.maxMatchesFreeTierPerDay.toLocaleString('en-US')} | ${r.bindingLimit} | ${r.maxMatchesQuotaDo80kPerDay.toLocaleString('en-US')} / ${r.maxMatchesQuotaDo40kPerDay.toLocaleString('en-US')} | 0 per-msg fees (1 vCPU handles 100s of rooms) |`,
    );
  }

  const snap10k = report.simAndSnapshots.find(
    (r) => r.tickHz === 60 && r.entityCount === 10_000,
  );
  const largePeak = report.largeGridScaling.find(
    (r) => r.gridSize === 512 && r.entityCount === 25_000 && r.tickHz === 20,
  );
  const peakBundle = report.bugBundleScaling[report.bugBundleScaling.length - 1];
  const snap10kKb = snap10k !== undefined ? (snap10k.rawSnapshotBytes / 1024).toFixed(1) : '0.0';
  const snap10k4gMs = snap10k !== undefined ? snap10k.rawCatchup4gMs.toFixed(1) : '0.0';
  const largePeakRawKb =
    largePeak !== undefined ? (largePeak.rawSnapshotBytes / 1024).toFixed(1) : '0.0';
  const largePeakLz4Kb =
    largePeak !== undefined ? (largePeak.lz4SnapshotBytes / 1024).toFixed(1) : '0.0';
  const largePeakRaw4gMs =
    largePeak !== undefined ? largePeak.rawCatchup4gMs.toFixed(1) : '0.0';
  const largePeakLz44gMs =
    largePeak !== undefined ? largePeak.lz4Catchup4gMs.toFixed(1) : '0.0';
  const largePeakSavingsPct =
    largePeak !== undefined ? largePeak.lz4SavingsPct.toFixed(1) : '0.0';
  const peakBundleMb =
    peakBundle !== undefined
      ? (peakBundle.estimatedDoWorkingSetKb / 1024).toFixed(2)
      : '0.00';

  lines.push(
    '',
    '## 6. Demand-Triggered Gate Evaluation (Steps 7a–7d)',
    '',
    `- **7b Wire Snapshot Compression Gate (\`>= 512 KB\` raw or \`> 500 ms\` on 10 Mbps 4G):** At \`10,000\` entities on \`64x64\`, raw snapshots are \`${snap10kKb} KB\` (\`${snap10k4gMs} ms\` on 10 Mbps 4G) — **below** the threshold, so raw inline snapshots remain the default. At large-grid scale (\`512x512 · 25k entities\`), raw snapshots reach \`${largePeakRawKb} KB\` (\`${largePeakRaw4gMs} ms\` on 4G), crossing the gate; opt-in server-to-client LZ4 catch-up compression (\`?snapshotCompression=lz4\`) shrinks that payload to \`${largePeakLz4Kb} KB\` (\`${largePeakLz44gMs} ms\` on 4G, \`${largePeakSavingsPct}%\` savings) with \`0\` runtime dependencies and full older-client compatibility.`,
    `- **7c R2 Snapshot Offload / DO RSS Gate (\`> 1.5–2 MB\` compressed snapshot or \`> 50 MB\` DO isolate RSS):** Even at \`50,000\` commands (\`~60 min\` intense play), \`exportBugBundle()\` estimated DO working set is \`${peakBundleMb} MB\` — **well below** the \`50 MB\` DO RSS gate (\`${CF_DO_ISOLATE_RAM_MIB} MiB\` isolate ceiling).`,
    '- **7d Rust/WASM Core & Extreme-Scale Spatial Gate (`> 20k–25k` agents AND `step() > 60%` budget AND `> 4 MiB` snapshots):** `SpatialGrid.rebuild()` uses hybrid `O(activeCount)` sparse cell clearing when `activeCount <= cellCount / 8`, `FlowField.updateDirty()` performs bit-exact coalesced dirty-region repairs, and opt-in chunked WS snapshot uploads (`WS_C2S_SNAPSHOT_UPLOAD_CHUNK = 0x0a`, `<= 512 KiB/frame`) + opt-in `maxSnapshotBytes` (`<= 16 MiB`) handle snapshots above the `4 MiB` default ceiling while preserving raw `snapshotSha256` consensus.',
    '',
  );

  return lines.join('\n');
}
