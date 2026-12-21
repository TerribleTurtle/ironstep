import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { WorkerHost } from '@terribleturtles/ironstep/runtime';
import type { WorkerLike } from '@terribleturtles/ironstep/runtime';
import { WorkerRuntime } from '@terribleturtles/ironstep/runtime';
import type {
  HostToWorkerMessage,
  RuntimeScheduler,
  RuntimeTimerHandle,
  WorkerToHostMessage,
  WorkerTransport,
} from '@terribleturtles/ironstep/runtime';
import { Prng } from '@terribleturtles/ironstep/sim';
import { compareCommands } from '@terribleturtles/ironstep/sim';
import {
  MAX_SWMR_FINAL_TICK,
  SWARM_CONFIG_BYTE_LENGTH,
  SWMR_FORMAT_VERSION,
  SWMR_MAGIC,
  decodeSwmrReplay,
  encodeReplayCommandStream,
  encodeSwmrReplay,
  inspectSwmrHeader,
  isValidSemver,
  writeSwarmConfigLE,
} from './codec.ts';
import {
  BUILDING_DEFS,
  BUILDING_EXTRACTOR,
  BUILDING_NONE,
  BUILDING_PYLON,
  BUILDING_TURRET_ARC,
  BUILDING_TURRET_GATLING,
  BUILDING_TURRET_LASER,
  BUILDING_TURRET_MORTAR,
  BUILDING_TURRET_PULSE,
  BUILDING_WALL,
  LARGE_CONFIG,
  MAP_LAYOUT_CANYON,
  MAP_LAYOUT_OPEN,
  MATCH_CONFIG,
  MATCH_STATUS_ACTIVE,
  MATCH_STATUS_DEFEAT,
  MATCH_STATUS_VICTORY,
  PLACEABLE_BUILDING_IDS,
  PRESET_LARGE,
  RULE_FLAG_NONE,
  SIM_VERSION,
  STANDARD_CONFIG,
  TILE_ORE,
  TILE_ORE_RICH,
  UNIT_KIND_SWARMER,
  WAVE_SPAWN_BURSTS,
  createClearUnitsCmd,
  createCompetitiveConfig,
  createPlaceBuildingCmd,
  createRemoveBuildingCmd,
  createSpawnSwarmCmd,
  scaleWaveGroupCount,
} from './config.ts';
import type {
  PlaceableBuildingId,
  SwarmCommand,
  SwarmHudTelemetry,
  SwarmSimConfig,
  SwarmWorldDelta,
} from './config.ts';
import { evaluateBuildingPlacement } from './placement.ts';
import {
  CURRENT_HEADLESS_SIM_BUNDLE,
  computeCompetitiveScore,
  deriveChallengeSeed,
  exportSwmrReplayFromState,
  isHeadlessSimBundle,
  isValidChallengeId,
  normalizeHeadlessStateDigest,
  resolveChallengeDefinition,
  runHeadlessSwmrReplay,
  verifyCompetitiveReplay,
  verifyCompetitiveReplaySync,
} from './replay.ts';
import type { HeadlessSimBundle } from './replay.ts';
import { createSwarmSim } from './swarmSim.ts';

const REPLAY_FIXTURES = {
  seedCanyon: 0x4100c0de,
  seedOpen: 0x410009e0,
  seedLarge: 0x41001a9e,
  seedBranch: 0x4100b4a2,
  maxReplayBudgetBytes: 25 * 1024,
  fullMatchTimeoutMs: 45_000,
  pbtSeeds: [0x574d5201, 0x574d5202, 0x574d5203, 0x574d5204] as const,
} as const;

class ManualScheduler implements RuntimeScheduler {
  private nowMs = 0;
  private nextId = 1;
  private readonly timers = new Map<
    number,
    { readonly dueMs: number; readonly cb: () => void }
  >();

  public now(): number {
    return this.nowMs;
  }

  public setTimeout(callback: () => void, delayMs: number): RuntimeTimerHandle {
    const id = this.nextId++;
    this.timers.set(id, { dueMs: this.nowMs + Math.max(0, delayMs), cb: callback });
    return { id };
  }

  public clearTimeout(handle: RuntimeTimerHandle): void {
    this.timers.delete(handle.id);
  }

  public advanceTicks(ticks: number): void {
    const target = this.nowMs + ticks * 50;
    while (true) {
      let chosenId: number | null = null;
      let earliest = Infinity;
      for (const [id, entry] of this.timers) {
        if (entry.dueMs <= target && entry.dueMs < earliest) {
          earliest = entry.dueMs;
          chosenId = id;
        }
      }
      if (chosenId === null) break;
      const entry = this.timers.get(chosenId);
      this.timers.delete(chosenId);
      if (entry !== undefined) {
        this.nowMs = entry.dueMs;
        entry.cb();
      }
    }
    this.nowMs = target;
  }
}

class InMemorySwarmWorker
  implements
    WorkerLike<SwarmSimConfig, SwarmCommand, SwarmWorldDelta, SwarmHudTelemetry>
{
  public onmessage:
    | ((
        event: MessageEvent<
          WorkerToHostMessage<SwarmWorldDelta, SwarmHudTelemetry, SwarmCommand>
        >,
      ) => void)
    | null = null;
  public onerror: ((event: ErrorEvent) => void) | null = null;
  private terminated = false;
  private readonly runtime: WorkerRuntime<
    SwarmSimConfig,
    SwarmCommand,
    SwarmWorldDelta,
    SwarmHudTelemetry
  >;

  public constructor(scheduler: ManualScheduler) {
    const transport: WorkerTransport<
      SwarmWorldDelta,
      SwarmHudTelemetry,
      SwarmCommand
    > = {
      postMessage: (message) => {
        if (this.terminated) return;
        this.onmessage?.(
          new MessageEvent('message', {
            data: message,
          }),
        );
      },
    };
    this.runtime = new WorkerRuntime(createSwarmSim(), transport, {
      scheduler,
      snapshotIntervalTicks: 25,
    });
  }

  public postMessage(
    message: HostToWorkerMessage<SwarmSimConfig, SwarmCommand>,
  ): void {
    if (this.terminated) return;
    this.runtime.handleMessage(message);
  }

  public terminate(): void {
    this.terminated = true;
    this.runtime.dispose();
  }
}

interface RecordedMatchRun {
  readonly seed: number;
  readonly config: SwarmSimConfig;
  readonly finalTick: number;
  readonly claimedRootHash: number;
  readonly matchStatus: number;
  readonly commands: readonly SwarmCommand[];
  readonly replayBytes: Uint8Array;
  readonly expectedScore: number;
}

/**
 * Record an authentic uncheated competitive 5-minute match (`rulesFlags === RULE_FLAG_NONE`)
 * using a deterministic combined-arms bot that harvests starter + rich ore and builds
 * a powered turret battery around the Core Plaza.
 */
function recordCompetitiveFiveMinuteVictory(
  seed: number,
  config: SwarmSimConfig,
): RecordedMatchRun {
  const sim = createSwarmSim();
  sim.init(seed, config);
  const st = sim.getState();
  const recorded: SwarmCommand[] = [];
  let seq = 0;

  const canPlacePowered = (
    tx: number,
    ty: number,
    buildingId: PlaceableBuildingId,
  ): boolean => {
    const res = evaluateBuildingPlacement(
      st.tiles,
      st.buildings,
      st.buildingPowerState,
      st.width,
      st.height,
      st.coreTileX,
      st.coreTileY,
      st.coreHp,
      st.credits,
      st.config,
      tx,
      ty,
      buildingId,
    );
    return res.valid && res.willBePowered;
  };

  // Pre-collect candidate defense offsets in expanding concentric rings around Core
  const ringCandidates: Array<{
    readonly dx: number;
    readonly dy: number;
    readonly distSq: number;
  }> = [];
  for (let dy = -9; dy <= 9; dy++) {
    for (let dx = -9; dx <= 9; dx++) {
      const d2 = dx * dx + dy * dy;
      if (d2 >= 9 && d2 <= 81) {
        ringCandidates.push({ dx, dy, distSq: d2 });
      }
    }
  }
  ringCandidates.sort((a, b) => a.distSq - b.distSq || a.dy - b.dy || a.dx - b.dx);

  const turretCycle: readonly PlaceableBuildingId[] = [
    BUILDING_TURRET_MORTAR,
    BUILDING_TURRET_LASER,
    BUILDING_TURRET_GATLING,
    BUILDING_TURRET_ARC,
    BUILDING_TURRET_LASER,
    BUILDING_TURRET_MORTAR,
    BUILDING_TURRET_PULSE,
    BUILDING_TURRET_LASER,
  ];
  let turretRot = 0;

  for (let tick = 1; tick <= MATCH_CONFIG.durationTicks; tick++) {
    const tickCmds: SwarmCommand[] = [];

    if (tick === 1 || tick % 25 === 0) {
      let simCredits = st.credits;
      const extCost = BUILDING_DEFS[BUILDING_EXTRACTOR].buildCost;
      const pylonCost = BUILDING_DEFS[BUILDING_PYLON].buildCost;

      // 1. Grab any currently powered starter or rich ore tiles first
      let unharvestedOreBestTx = -1;
      let unharvestedOreBestTy = -1;
      let unharvestedOreBestDistSq = Infinity;

      for (let cell = 0; cell < st.mapSize; cell++) {
        const tile = st.tiles[cell] ?? 0;
        if (
          (tile === TILE_ORE || tile === TILE_ORE_RICH) &&
          (st.buildings[cell] ?? BUILDING_NONE) === BUILDING_NONE
        ) {
          const tx = cell % st.width;
          const ty = Math.trunc(cell / st.width);
          if (simCredits >= extCost && canPlacePowered(tx, ty, BUILDING_EXTRACTOR)) {
            tickCmds.push(
              createPlaceBuildingCmd(tick, seq++, 1, tx, ty, BUILDING_EXTRACTOR),
            );
            simCredits -= extCost;
          } else {
            const dx = tx - st.coreTileX;
            const dy = ty - st.coreTileY;
            const d2 = dx * dx + dy * dy;
            if (d2 < unharvestedOreBestDistSq) {
              unharvestedOreBestDistSq = d2;
              unharvestedOreBestTx = tx;
              unharvestedOreBestTy = ty;
            }
          }
        }
      }

      // 2. Bridge a powered Relay Pylon toward the nearest unpowered ore pocket when economy needs expansion
      if (
        unharvestedOreBestTx !== -1 &&
        st.activeExtractors < 8 &&
        (tick <= 60 || simCredits >= pylonCost + extCost) &&
        simCredits >= pylonCost
      ) {
        let bestPylonTx = -1;
        let bestPylonTy = -1;
        let bestToOreDistSq = unharvestedOreBestDistSq;
        for (let py = 2; py < st.height - 2; py++) {
          for (let px = 2; px < st.width - 2; px++) {
            const pCell = py * st.width + px;
            const pTile = st.tiles[pCell] ?? 0;
            if (pTile === TILE_ORE || pTile === TILE_ORE_RICH) continue;
            const odx = unharvestedOreBestTx - px;
            const ody = unharvestedOreBestTy - py;
            const od2 = odx * odx + ody * ody;
            if (od2 < bestToOreDistSq && canPlacePowered(px, py, BUILDING_PYLON)) {
              bestToOreDistSq = od2;
              bestPylonTx = px;
              bestPylonTy = py;
            }
          }
        }
        if (bestPylonTx !== -1) {
          tickCmds.push(
            createPlaceBuildingCmd(tick, seq++, 1, bestPylonTx, bestPylonTy, BUILDING_PYLON),
          );
          simCredits -= pylonCost;
        }
      }

      // 3. Spend surplus credits on combined-arms turret ring around Core Plaza
      let placedThisTick = 0;
      while (placedThisTick < 3) {
        const desiredTurret =
          turretCycle[turretRot % turretCycle.length] ?? BUILDING_TURRET_PULSE;
        const cost = BUILDING_DEFS[desiredTurret].buildCost;
        if (simCredits < cost) {
          break;
        }
        let found = false;
        for (const cand of ringCandidates) {
          const tx = st.coreTileX + cand.dx;
          const ty = st.coreTileY + cand.dy;
          const cell = ty * st.width + tx;
          const tile = st.tiles[cell] ?? 0;
          if (tile === TILE_ORE || tile === TILE_ORE_RICH) {
            continue;
          }
          if (canPlacePowered(tx, ty, desiredTurret)) {
            // Avoid double-placing on the same cell within a single tick batch
            const alreadyQueued = tickCmds.some(
              (c) => c.tileX === tx && c.tileY === ty,
            );
            if (!alreadyQueued) {
              tickCmds.push(
                createPlaceBuildingCmd(tick, seq++, 1, tx, ty, desiredTurret),
              );
              simCredits -= cost;
              turretRot++;
              placedThisTick++;
              found = true;
              break;
            }
          }
        }
        if (!found) {
          break;
        }
      }
    }

    for (const c of tickCmds) {
      recorded.push(c);
    }
    sim.step(tick, tickCmds);
    if (st.matchStatus !== MATCH_STATUS_ACTIVE) {
      break;
    }
  }

  const finalHashes = sim.hash();
  const expectedScore = computeCompetitiveScore({
    matchStatus: st.matchStatus,
    finalTick: st.tick,
    coreHp: st.coreHp,
    totalKilled: st.totalKilled,
    peakIncomePerSec: st.peakIncomePerSec,
    buildingsDestroyed: st.buildingsDestroyed,
    pylonsLost: st.pylonsLost,
  });
  const replayBytes = encodeSwmrReplay({
    simVersion: SIM_VERSION,
    seed,
    config,
    branchId: 0,
    finalTick: st.tick,
    claimedRootHash: finalHashes.root,
    commands: recorded,
  });

  return {
    seed,
    config,
    finalTick: st.tick,
    claimedRootHash: finalHashes.root,
    matchStatus: st.matchStatus,
    commands: recorded,
    replayBytes,
    expectedScore,
  };
}

describe('Wave 4.1 SWMR binary replay codec, headless verifier & archived sim bundles', () => {
  it('validates SemVer strings strictly and round-trips SWMR headers + command streams across a deterministic PBT corpus', () => {
    expect(isValidSemver('0.2.0')).toBe(true);
    expect(isValidSemver('1.0.0-rc.1+build.42')).toBe(true);
    expect(isValidSemver('')).toBe(false);
    expect(isValidSemver('v0.2.0')).toBe(false);
    expect(isValidSemver('../0.2.0')).toBe(false);
    expect(isValidSemver('0.2.0/../../index')).toBe(false);
    expect(isValidSemver('01.2.0')).toBe(false);

    for (const seed of REPLAY_FIXTURES.pbtSeeds) {
      const rng = new Prng(seed);
      const cfg = createCompetitiveConfig(STANDARD_CONFIG, {
        playerCount: rng.nextRange(1, 4),
        mapLayoutId: rng.nextInt(2) === 0 ? MAP_LAYOUT_CANYON : MAP_LAYOUT_OPEN,
      });
      const finalTick = rng.nextRange(40, 300);
      const cmdCount = rng.nextRange(25, 80);
      const unsorted: SwarmCommand[] = [];

      for (let i = 0; i < cmdCount; i++) {
        const t = rng.nextRange(1, finalTick);
        const p = rng.nextRange(1, cfg.playerCount);
        const tx = rng.nextRange(4, cfg.width - 5);
        const ty = rng.nextRange(4, cfg.height - 5);
        if (rng.nextInt(5) === 0) {
          unsorted.push(createRemoveBuildingCmd(t, i, p, tx, ty));
        } else {
          const bId =
            PLACEABLE_BUILDING_IDS[rng.nextInt(PLACEABLE_BUILDING_IDS.length)] ??
            BUILDING_WALL;
          unsorted.push(createPlaceBuildingCmd(t, i, p, tx, ty, bId));
        }
      }

      const sim = createSwarmSim();
      sim.init(seed, cfg);
      const sorted = [...unsorted].sort(compareCommands);
      let cursor = 0;
      for (let t = 1; t <= finalTick; t++) {
        const start = cursor;
        while (cursor < sorted.length && (sorted[cursor]?.tick ?? 0) === t) {
          cursor++;
        }
        sim.step(t, sorted.slice(start, cursor));
      }
      const root = sim.hash().root;

      const bytes = encodeSwmrReplay({
        seed,
        config: cfg,
        branchId: 7,
        finalTick,
        claimedRootHash: root,
        commands: unsorted,
      });

      const header = inspectSwmrHeader(bytes);
      expect(header.magic).toBe(SWMR_MAGIC);
      expect(header.formatVersion).toBe(SWMR_FORMAT_VERSION);
      expect(header.simVersion).toBe(SIM_VERSION);
      expect(header.seed).toBe(seed >>> 0);
      expect(header.config).toEqual(cfg);
      expect(header.branchId).toBe(7);
      expect(header.finalTick).toBe(finalTick);
      expect(header.claimedRootHash).toBe(root);

      const decoded = decodeSwmrReplay(bytes, cfg);
      expect(decoded.commands).toEqual(sorted);

      // Idempotence: re-encoding decoded SWMR produces identical binary bytes
      expect(
        encodeSwmrReplay({
          simVersion: decoded.simVersion,
          seed: decoded.seed,
          config: decoded.config,
          branchId: decoded.branchId,
          finalTick: decoded.finalTick,
          claimedRootHash: decoded.claimedRootHash,
          commands: decoded.commands,
        }),
      ).toEqual(bytes);

      // Headless runner reproduces exact rootHash
      const summary = runHeadlessSwmrReplay(bytes);
      expect(summary.rootHashMatches).toBe(true);
      expect(summary.actualHashes.root).toBe(root);
    }

    // Reject corrupt magic, unsupported formatVersion, invalid semver, tick 0, and tick > finalTick
    const validEmpty = encodeSwmrReplay({
      seed: 1,
      config: createCompetitiveConfig(STANDARD_CONFIG),
      finalTick: 10,
      claimedRootHash: 0x12345678,
      commands: [],
    });

    const badMagic = validEmpty.slice();
    badMagic[0] = 0x00;
    expect(() => inspectSwmrHeader(badMagic)).toThrow(RangeError);

    const badVer = validEmpty.slice();
    new DataView(badVer.buffer).setUint16(4, 99, true);
    expect(() => inspectSwmrHeader(badVer)).toThrow(RangeError);

    expect(() =>
      encodeSwmrReplay({
        simVersion: '../0.2.0',
        seed: 1,
        config: STANDARD_CONFIG,
        finalTick: 10,
        claimedRootHash: 0,
        commands: [],
      }),
    ).toThrow(RangeError);

    expect(() =>
      encodeSwmrReplay({
        seed: 1,
        config: STANDARD_CONFIG,
        finalTick: 10,
        claimedRootHash: 0,
        commands: [createPlaceBuildingCmd(0, 0, 1, 10, 10, BUILDING_WALL)],
      }),
    ).toThrow(RangeError);

    expect(() =>
      encodeSwmrReplay({
        seed: 1,
        config: STANDARD_CONFIG,
        finalTick: 10,
        claimedRootHash: 0,
        commands: [createPlaceBuildingCmd(11, 0, 1, 10, 10, BUILDING_WALL)],
      }),
    ).toThrow(RangeError);

    expect(() =>
      encodeSwmrReplay({
        seed: 1,
        config: STANDARD_CONFIG,
        finalTick: MAX_SWMR_FINAL_TICK + 1,
        claimedRootHash: 0,
        commands: [],
      }),
    ).toThrow(RangeError);
  });

  it('exports bit-exact SWMR replays from WorkerHost.exportState across branched/scrubbed timelines and rejects snapshot-hydrated floors', async () => {
    const scheduler = new ManualScheduler();
    const worker = new InMemorySwarmWorker(scheduler);
    const host = new WorkerHost(worker);
    const compCfg = createCompetitiveConfig(STANDARD_CONFIG, 2);

    host.init(REPLAY_FIXTURES.seedBranch, compCfg, {
      clockMode: 'local',
      paused: false,
    });

    // Advance to tick 40 with initial placements, then rewind & branch at tick 20
    host.enqueue(createPlaceBuildingCmd(5, 0, 1, 36, 36, BUILDING_WALL));
    host.enqueue(createPlaceBuildingCmd(30, 1, 1, 37, 36, BUILDING_WALL));
    scheduler.advanceTicks(40);
    expect(host.getTelemetry()?.tick).toBe(40);

    host.branch(20, false);
    expect(host.getTelemetry()?.tick).toBe(20);
    expect(host.getTelemetry()?.branchId).toBe(1);

    // Build alternate defense on branch #1 up to tick 75
    host.enqueue(createPlaceBuildingCmd(25, 0, 2, 44, 40, BUILDING_PYLON));
    host.enqueue(createPlaceBuildingCmd(60, 1, 1, 45, 40, BUILDING_WALL));
    scheduler.advanceTicks(55);
    expect(host.getTelemetry()?.tick).toBe(75);

    // Scrub backwards to tick 50 WITHOUT branching (leaving tick-60 command in timeline > currentTick)
    host.seek(50, true);
    expect(host.getTelemetry()?.tick).toBe(50);

    const exportedAt50 = await host.exportState({ includeCommands: true });
    expect(exportedAt50.tick).toBe(50);
    expect(exportedAt50.branchId).toBe(1);

    const swmrBytes = exportSwmrReplayFromState(exportedAt50);
    const summary = runHeadlessSwmrReplay(swmrBytes);
    expect(summary.finalTick).toBe(50);
    expect(summary.branchId).toBe(1);
    expect(summary.commandCount).toBe(2); // ticks 5 and 25 only (tick 30 pruned by branch, tick 60 > 50 excluded)
    expect(summary.rootHashMatches).toBe(true);
    expect(summary.actualHashes).toEqual(exportedAt50.hashes);

    // Reject export when includeCommands was omitted
    const exportedNoCmds = await host.exportState({ includeCommands: false });
    expect(() => exportSwmrReplayFromState(exportedNoCmds)).toThrow(
      /includeCommands/,
    );

    // Reject export when hydrated from mid-match snapshot (minReplayableTick > 0)
    host.initFromSnapshot(REPLAY_FIXTURES.seedBranch, compCfg, {
      snapshotTick: 50,
      snapshot: exportedAt50.snapshot,
      expectedRootHash: exportedAt50.hashes.root,
      branchId: 1,
      clockMode: 'remote',
      paused: true,
    });
    const hydratedExport = await host.exportState({ includeCommands: true });
    expect(hydratedExport.minReplayableTick).toBe(50);
    expect(() => exportSwmrReplayFromState(hydratedExport)).toThrow(
      /minReplayableTick/,
    );

    host.dispose();
  });

  it(
    'verifies recorded 5-minute competitive replays across Canyon, Open, and Large presets to exact claimedRootHash & score, and identically through archived headless dist/sim/v<semver>.js',
    async () => {
      const canyonCfg = createCompetitiveConfig(STANDARD_CONFIG, {
        playerCount: 1,
        mapLayoutId: MAP_LAYOUT_CANYON,
      });
      const openCfg = createCompetitiveConfig(STANDARD_CONFIG, {
        playerCount: 2,
        mapLayoutId: MAP_LAYOUT_OPEN,
      });
      const largeCfg = createCompetitiveConfig(LARGE_CONFIG, {
        playerCount: 1,
        mapLayoutId: MAP_LAYOUT_CANYON,
      });

      const canyonRun = recordCompetitiveFiveMinuteVictory(
        REPLAY_FIXTURES.seedCanyon,
        canyonCfg,
      );
      expect(canyonRun.matchStatus).toBe(MATCH_STATUS_VICTORY);
      expect(canyonRun.finalTick).toBe(MATCH_CONFIG.durationTicks);
      expect(canyonRun.replayBytes.byteLength).toBeLessThan(
        REPLAY_FIXTURES.maxReplayBudgetBytes,
      );

      const openRun = recordCompetitiveFiveMinuteVictory(
        REPLAY_FIXTURES.seedOpen,
        openCfg,
      );
      expect(openRun.matchStatus).toBe(MATCH_STATUS_VICTORY);
      expect(openRun.finalTick).toBe(MATCH_CONFIG.durationTicks);

      const largeRun = recordCompetitiveFiveMinuteVictory(
        REPLAY_FIXTURES.seedLarge,
        largeCfg,
      );
      expect(largeRun.matchStatus).toBe(MATCH_STATUS_VICTORY);
      expect(largeRun.finalTick).toBe(MATCH_CONFIG.durationTicks);

      const expectedScheduledSpawns = (playerCount: number): number => {
        let total = 0;
        for (const burst of WAVE_SPAWN_BURSTS) {
          for (const group of burst.groups) {
            total += scaleWaveGroupCount(group.count, playerCount);
          }
        }
        return total;
      };

      for (const run of [canyonRun, openRun, largeRun]) {
        const verified = verifyCompetitiveReplaySync(run.replayBytes, {
          claimedScore: run.expectedScore,
        });
        expect(verified.verified).toBe(true);
        if (!verified.verified) continue;
        expect(verified.score).toBe(run.expectedScore);
        expect(verified.summary.actualHashes.root).toBe(run.claimedRootHash);
        expect(verified.summary.matchStatus).toBe(MATCH_STATUS_VICTORY);
        expect(verified.summary.totalSpawned).toBe(
          expectedScheduledSpawns(run.config.playerCount),
        );
      }
      expect(expectedScheduledSpawns(openCfg.playerCount)).toBeGreaterThan(
        expectedScheduledSpawns(canyonCfg.playerCount),
      );

      // Also verify a completed Defeat run ranks strictly below Victory
      const defeatSim = createSwarmSim();
      defeatSim.init(REPLAY_FIXTURES.seedCanyon, canyonCfg);
      const defeatState = defeatSim.getState();
      for (let t = 1; t <= MATCH_CONFIG.durationTicks; t++) {
        defeatSim.step(t, []);
        if (defeatState.matchStatus !== MATCH_STATUS_ACTIVE) {
          break;
        }
      }
      expect(defeatState.matchStatus).toBe(MATCH_STATUS_DEFEAT);
      expect(defeatState.tick).toBeLessThan(MATCH_CONFIG.durationTicks);
      const defeatReplay = encodeSwmrReplay({
        seed: REPLAY_FIXTURES.seedCanyon,
        config: canyonCfg,
        finalTick: defeatState.tick,
        claimedRootHash: defeatSim.hash().root,
        commands: [],
      });
      const verifiedDefeat = verifyCompetitiveReplaySync(defeatReplay);
      expect(verifiedDefeat.verified).toBe(true);
      if (verifiedDefeat.verified) {
        expect(verifiedDefeat.summary.matchStatus).toBe(MATCH_STATUS_DEFEAT);
        expect(verifiedDefeat.score).toBeLessThan(canyonRun.expectedScore);
      }

      // Build and load standalone headless dist/sim/v<semver>.js archive bundle
      const builderModUrl = pathToFileURL(
        path.resolve(import.meta.dirname, '../../../scripts/build-sim-archive.mjs'),
      ).href;
      const builderMod: unknown = await import(builderModUrl);
      if (
        typeof builderMod !== 'object' ||
        builderMod === null ||
        !('buildHeadlessSimArchive' in builderMod) ||
        typeof builderMod.buildHeadlessSimArchive !== 'function'
      ) {
        throw new Error('Missing buildHeadlessSimArchive export in scripts/build-sim-archive.mjs');
      }

      const buildResult: unknown = await builderMod.buildHeadlessSimArchive({
        resolveConditions: ['@terribleturtles/source'],
      });
      if (
        typeof buildResult !== 'object' ||
        buildResult === null ||
        !('primaryBundlePath' in buildResult) ||
        typeof buildResult.primaryBundlePath !== 'string'
      ) {
        throw new Error('Invalid buildHeadlessSimArchive return payload');
      }

      const bundlePath = buildResult.primaryBundlePath;
      expect(existsSync(bundlePath)).toBe(true);
      expect(bundlePath.replace(/\\/g, '/')).toContain(
        `dist/sim/v${SIM_VERSION}.js`,
      );

      const bundleSource = readFileSync(bundlePath, 'utf8');
      expect(bundleSource).not.toMatch(/\bpixi\.js\b/i);
      expect(bundleSource).not.toMatch(/\bAudioContext\b/);
      expect(bundleSource).not.toMatch(/\bWorkerRuntime\b/);
      expect(bundleSource).not.toMatch(/^\s*import\s+/m);

      const archivedMod: unknown = await import(
        `${pathToFileURL(bundlePath).href}?t=${SIM_VERSION}`
      );
      expect(isHeadlessSimBundle(archivedMod)).toBe(true);
      if (!isHeadlessSimBundle(archivedMod)) {
        throw new Error('Archived ES bundle failed HeadlessSimBundle contract');
      }

      // Verify all 3 recorded 5-minute replays through the archived dist/sim/v<semver>.js bundle
      for (const run of [canyonRun, openRun, largeRun]) {
        const viaArchive = await verifyCompetitiveReplay(run.replayBytes, {
          claimedScore: run.expectedScore,
          resolveSimBundle: async (ver) =>
            ver === archivedMod.SIM_VERSION ? archivedMod : null,
        });
        expect(viaArchive.verified).toBe(true);
        if (!viaArchive.verified) continue;
        expect(viaArchive.score).toBe(run.expectedScore);
        expect(viaArchive.summary.actualHashes.root).toBe(run.claimedRootHash);
        expect(viaArchive.summary.totalSpawned).toBe(
          expectedScheduledSpawns(run.config.playerCount),
        );
      }

      // Verify --freeze immutability refuses overwriting an already-frozen release with different bytes
      const tempFreezeDir = await mkdtemp(
        path.join(os.tmpdir(), 'pf-sim-freeze-'),
      );
      try {
        await builderMod.buildHeadlessSimArchive({
          outDirs: [tempFreezeDir],
          freeze: true,
          resolveConditions: ['@terribleturtles/source'],
        });
        // Identical re-freeze is idempotent
        await builderMod.buildHeadlessSimArchive({
          outDirs: [tempFreezeDir],
          freeze: true,
          resolveConditions: ['@terribleturtles/source'],
        });
        // Tampered frozen artifact must reject overwrite loudly
        const frozenFile = path.join(
          tempFreezeDir,
          'sim',
          `v${SIM_VERSION}.js`,
        );
        await writeFile(frozenFile, `// frozen release v${SIM_VERSION}\n`, 'utf8');
        await expect(
          builderMod.buildHeadlessSimArchive({
            outDirs: [tempFreezeDir],
            freeze: true,
            resolveConditions: ['@terribleturtles/source'],
          }),
        ).rejects.toThrow(/frozen|immutable/i);
      } finally {
        await rm(tempFreezeDir, { recursive: true, force: true });
      }
    },
    REPLAY_FIXTURES.fullMatchTimeoutMs,
  );

  it('enforces Daily/Weekly competitive leaderboard trust boundaries and routes retired simVersion replays to archived headless bundles', async () => {
    expect(isValidChallengeId('daily-2026-12-19')).toBe(true);
    expect(isValidChallengeId('daily-2024-02-29')).toBe(true); // leap year
    expect(isValidChallengeId('daily-2026-02-29')).toBe(false); // non-leap year
    expect(isValidChallengeId('weekly-2026-W51')).toBe(true);
    expect(isValidChallengeId('weekly-2026-W00')).toBe(false);
    expect(isValidChallengeId('weekly-2026-W54')).toBe(false);
    expect(isValidChallengeId('../daily-2026-12-19')).toBe(false);

    const daily = resolveChallengeDefinition('daily-2026-12-19');
    const weekly = resolveChallengeDefinition('weekly-2026-W51', {
      presetId: PRESET_LARGE,
      playerCount: 2,
    });
    expect(daily.seed).toBe(deriveChallengeSeed('daily-2026-12-19'));
    expect(daily.seed).not.toBe(weekly.seed);
    expect(daily.config.rulesFlags).toBe(RULE_FLAG_NONE);
    expect(weekly.config.rulesFlags).toBe(RULE_FLAG_NONE);
    expect(weekly.config.presetId).toBe(PRESET_LARGE);
    expect(weekly.config.playerCount).toBe(2);

    // 1. Reject sandbox rulesFlags (RULE_FLAG_ALLOW_DEBUG_COMMANDS)
    const sandboxReplay = encodeSwmrReplay({
      seed: daily.seed,
      config: STANDARD_CONFIG,
      finalTick: 100,
      claimedRootHash: 123,
      commands: [createSpawnSwarmCmd(10, 0, 1, 50, -1, -1, UNIT_KIND_SWARMER)],
    });
    const resSandbox = verifyCompetitiveReplaySync(sandboxReplay, {
      challenge: daily,
    });
    expect(resSandbox.verified).toBe(false);
    if (!resSandbox.verified) {
      expect(resSandbox.reason).toBe('non_competitive_rules');
    }

    // 2. Reject raw wire injection of CMD_CLEAR_UNITS / CMD_SPAWN_SWARM inside a rulesFlags=0 header!
    const forgedBody = encodeReplayCommandStream(
      [createClearUnitsCmd(12, 0, 1)],
      STANDARD_CONFIG,
    );
    const cleanHeaderOnly = encodeSwmrReplay({
      seed: daily.seed,
      config: daily.config,
      finalTick: 100,
      claimedRootHash: 123,
      commands: [],
    });
    const headerLen = inspectSwmrHeader(cleanHeaderOnly).headerByteLength;
    const forgedDebugBytes = new Uint8Array(headerLen + forgedBody.byteLength);
    forgedDebugBytes.set(cleanHeaderOnly.subarray(0, headerLen), 0);
    forgedDebugBytes.set(forgedBody, headerLen);

    const resForgedDebug = verifyCompetitiveReplaySync(forgedDebugBytes, {
      challenge: daily,
    });
    expect(resForgedDebug.verified).toBe(false);
    if (!resForgedDebug.verified) {
      expect(resForgedDebug.reason).toBe('non_competitive_rules');
    }

    // 3. Reject tampered 100-byte SwarmSimConfig tuning scalars (startingCredits, waveDirectorEnabled=false)
    const riggedCreditsCfg: SwarmSimConfig = {
      ...daily.config,
      startingCredits: 999_999,
    };
    const riggedCreditsReplay = encodeSwmrReplay({
      seed: daily.seed,
      config: riggedCreditsCfg,
      finalTick: 6000,
      claimedRootHash: 123,
      commands: [],
    });
    // Rejected both against challenge AND in open-preset verification!
    const resRiggedChallenge = verifyCompetitiveReplaySync(riggedCreditsReplay, {
      challenge: daily,
    });
    expect(resRiggedChallenge.verified).toBe(false);
    if (!resRiggedChallenge.verified) {
      expect(resRiggedChallenge.reason).toBe('config_mismatch');
    }
    const resRiggedOpen = verifyCompetitiveReplaySync(riggedCreditsReplay);
    expect(resRiggedOpen.verified).toBe(false);
    if (!resRiggedOpen.verified) {
      expect(resRiggedOpen.reason).toBe('config_mismatch');
    }

    const riggedNoWavesCfg: SwarmSimConfig = {
      ...daily.config,
      waveDirectorEnabled: false,
    };
    const riggedNoWavesBytes = writeSwarmConfigLE(riggedNoWavesCfg);
    expect(riggedNoWavesBytes.byteLength).toBe(SWARM_CONFIG_BYTE_LENGTH);
    const riggedNoWavesReplay = encodeSwmrReplay({
      seed: daily.seed,
      config: riggedNoWavesCfg,
      finalTick: 6000,
      claimedRootHash: 123,
      commands: [],
    });
    expect(verifyCompetitiveReplaySync(riggedNoWavesReplay).verified).toBe(false);

    // 4. Reject wrong challenge seed
    const wrongSeedReplay = encodeSwmrReplay({
      seed: daily.seed + 1,
      config: daily.config,
      finalTick: 600,
      claimedRootHash: 123,
      commands: [],
    });
    const resWrongSeed = verifyCompetitiveReplaySync(wrongSeedReplay, {
      challenge: daily,
    });
    expect(resWrongSeed.verified).toBe(false);
    if (!resWrongSeed.verified) {
      expect(resWrongSeed.reason).toBe('challenge_seed_mismatch');
    }

    // 5. Reject spoofed playerId > config.playerCount (solo daily has playerCount=1)
    const spoofSlotReplay = encodeSwmrReplay({
      seed: daily.seed,
      config: daily.config,
      finalTick: 100,
      claimedRootHash: 123,
      commands: [createPlaceBuildingCmd(5, 0, 2, 20, 20, BUILDING_WALL)],
    });
    const resSpoofSlot = verifyCompetitiveReplaySync(spoofSlotReplay, {
      challenge: daily,
    });
    expect(resSpoofSlot.verified).toBe(false);
    if (!resSpoofSlot.verified) {
      expect(resSpoofSlot.reason).toBe('invalid_player_slot');
    }

    // 6. Reject mid-match abort (MATCH_STATUS_ACTIVE at tick 20)
    const abortSim = createSwarmSim();
    abortSim.init(daily.seed, daily.config);
    for (let t = 1; t <= 20; t++) {
      abortSim.step(t, []);
    }
    const abortReplay = encodeSwmrReplay({
      seed: daily.seed,
      config: daily.config,
      finalTick: 20,
      claimedRootHash: abortSim.hash().root,
      commands: [],
    });
    const resAbort = verifyCompetitiveReplaySync(abortReplay, {
      challenge: daily,
    });
    expect(resAbort.verified).toBe(false);
    if (!resAbort.verified) {
      expect(resAbort.reason).toBe('match_incomplete');
    }

    // 7. Route archived retired simVersion (v0.1.0) strictly through resolveSimBundle
    const retiredSim = createSwarmSim();
    retiredSim.init(daily.seed, daily.config);
    const retiredState = retiredSim.getState();
    for (let t = 1; t <= MATCH_CONFIG.durationTicks; t++) {
      retiredSim.step(t, []);
      if (retiredState.matchStatus !== MATCH_STATUS_ACTIVE) break;
    }
    const retiredReplay = encodeSwmrReplay({
      simVersion: '0.1.0',
      seed: daily.seed,
      config: daily.config,
      finalTick: retiredState.tick,
      claimedRootHash: retiredSim.hash().root,
      commands: [],
    });

    // Without archived v0.1.0 bundle registered -> unsupported_sim_version
    const missingArchive = await verifyCompetitiveReplay(retiredReplay);
    expect(missingArchive.verified).toBe(false);
    if (!missingArchive.verified) {
      expect(missingArchive.reason).toBe('unsupported_sim_version');
    }

    // With archived v0.1.0 bundle registered -> verifies cleanly!
    const archivedV010Bundle: HeadlessSimBundle = {
      SIM_VERSION: '0.1.0',
      createSwarmSim: () => CURRENT_HEADLESS_SIM_BUNDLE.createSwarmSim(),
    };
    const resolvedArchive = await verifyCompetitiveReplay(retiredReplay, {
      resolveSimBundle: (ver) =>
        ver === '0.1.0' ? archivedV010Bundle : null,
    });
    expect(resolvedArchive.verified).toBe(true);
  });

  it('normalizes legacy { units, buildings, economy, rng, flow, root } hash objects from frozen R2 sim archives (v0.2.0 / v0.3.0)', () => {
    const sim = createSwarmSim();
    const cfg = createCompetitiveConfig(STANDARD_CONFIG, {
      playerCount: 1,
      mapLayoutId: MAP_LAYOUT_CANYON,
    });
    sim.init(REPLAY_FIXTURES.seedCanyon, cfg);
    for (let t = 1; t <= 25; t++) {
      sim.step(t, []);
    }
    const expectedDigest = sim.hash();

    const normalizedDirect = normalizeHeadlessStateDigest({
      units: expectedDigest.slots[0],
      buildings: expectedDigest.slots[1],
      economy: expectedDigest.slots[2],
      rng: expectedDigest.slots[3],
      flow: expectedDigest.slots[4],
      root: expectedDigest.root,
    });
    expect(normalizedDirect).toEqual(expectedDigest);

    const replayBytes = encodeSwmrReplay({
      simVersion: '0.2.0',
      seed: REPLAY_FIXTURES.seedCanyon,
      config: cfg,
      finalTick: 25,
      claimedRootHash: expectedDigest.root,
      commands: [],
    });

    const legacyFrozenBundle: HeadlessSimBundle = {
      SIM_VERSION: '0.2.0',
      createSwarmSim: () => {
        const inner = createSwarmSim();
        return {
          init: (seed, config) => inner.init(seed, config),
          step: (tick, commands) => inner.step(tick, commands),
          getState: () => inner.getState(),
          hash: () => {
            const d = inner.hash();
            return {
              units: d.slots[0],
              buildings: d.slots[1],
              economy: d.slots[2],
              rng: d.slots[3],
              flow: d.slots[4],
              root: d.root,
            };
          },
        };
      },
    };

    const summary = runHeadlessSwmrReplay(replayBytes, {
      bundle: legacyFrozenBundle,
    });
    expect(summary.executedSimVersion).toBe('0.2.0');
    expect(summary.rootHashMatches).toBe(true);
    expect(summary.actualHashes).toEqual(expectedDigest);
  });
});
