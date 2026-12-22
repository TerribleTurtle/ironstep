import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createLocalReproBundle,
  replayBugBundle,
} from '@terribleturtles/ironstep/runtime';
import type { LocalReproBundle } from '@terribleturtles/ironstep/runtime';
import { Q10_SCALE, digestsEqual } from '@terribleturtles/ironstep/sim';
import type { StateDigest } from '@terribleturtles/ironstep/sim';
import {
  decodeReplayCommandStream,
  encodeReplayCommandStream,
  readNullSwarmConfigLE,
  writeNullSwarmConfigLE,
} from './codec.ts';
import {
  ACTION_DASH,
  ACTION_DRAFT_SHIFT,
  ACTION_SYSTEM_REBOOT,
  ENEMY_FLAG_ELITE,
  ENEMY_KIND_NULL_MITE,
  INPUT_DOWN,
  INPUT_LEFT,
  INPUT_RIGHT,
  INPUT_UP,
  MATCH_STATUS_ACTIVE,
  MATCH_STATUS_DEFEAT,
  MINI_BOSS_SPAWN_TICKS,
  NULLSWARM_DIGEST_SLOT_LABELS,
  PASSIVE_COOLDOWN_TRIM,
  PASSIVE_COUNT,
  PICKUP_KIND_DATA_SHARD,
  PICKUP_KIND_SUPPLY_CRATE,
  PROJ_KIND_ENEMY_BOLT,
  RENDER_FLAG_HIT_FLASH,
  SIM_VERSION,
  STAGE_LAYOUT_CORRIDOR_H,
  STAGE_LAYOUT_CORRIDOR_V,
  STAGE_LAYOUT_OPEN_FIELD,
  WEAPON_COUNT,
  WEAPON_MAX_LEVEL,
  WEAPON_NULL_BEAM,
  WEAPON_PULSE_SHARD,
  computeXpForNextLevel,
  createDefaultNullSwarmConfig,
  createInputDeltaCmd,
} from './config.ts';
import type {
  MatchStatus,
  NullSwarmCommand,
  NullSwarmConfig,
  ResolvedStageLayoutId,
} from './config.ts';
import { damageEnemy, spawnEnemyAt, spawnPickup } from './entities.ts';
import { generateDraftCardIds } from './draft.ts';
import { createNullSwarmSim } from './nullSwarmSim.ts';

describe('Wave 2: Survivor XP Curve, 6-Level Weapons, Knockback, Supply Crates & Evolutions', () => {
  it('paces XP steeply enough that a 5-minute solo run yields ~12-16 levels instead of 33+ spam', () => {
    expect(WEAPON_MAX_LEVEL).toBe(6);
    // Brisk opening hook (Lv1->2 is quick), then steepening curve
    expect(computeXpForNextLevel(1, 1)).toBeLessThanOrEqual(60);
    expect(computeXpForNextLevel(10, 1)).toBeGreaterThanOrEqual(2500);

    // Simulate a 4:30 (8,100-tick) solo run with a kiting + dash + weapon-picking bot
    const cfg = createDefaultNullSwarmConfig({
      playerCount: 1,
      startingHp: 400,
      stageLayout: STAGE_LAYOUT_CORRIDOR_H,
    });
    const sim = createNullSwarmSim();
    sim.init(42069, cfg);
    let seq = 1;
    let lastMask = 0;

    for (let tick = 1; tick <= 8_099; tick++) {
      const st = sim.getState();
      if (st.matchStatus !== MATCH_STATUS_ACTIVE) break;
      const rx = st.runnerPosX[0] ?? 0;
      const ry = st.runnerPosY[0] ?? 0;

      // Summed repulsion vector from nearby enemies + soft corridor wall centering
      let repelX = 0;
      let repelY = -Math.trunc(ry / 4);
      let dangerClose = false;
      const scanSq = (12 * Q10_SCALE) * (12 * Q10_SCALE);
      const dangerSq = (2.2 * Q10_SCALE) * (2.2 * Q10_SCALE);
      for (let i = 0; i < st.enemyCount; i++) {
        const dx = rx - (st.enemyPosX[i] ?? 0);
        const dy = ry - (st.enemyPosY[i] ?? 0);
        const dSq = dx * dx + dy * dy;
        if (dSq < scanSq && dSq > 0) {
          const w = Math.max(1, Math.trunc(scanSq / Math.max(256, dSq)));
          repelX += Math.trunc((dx * w) / Q10_SCALE);
          repelY += Math.trunc((dy * w) / Q10_SCALE);
          if (dSq < dangerSq) dangerClose = true;
        }
      }
      for (let i = 0; i < st.projectileCount; i++) {
        if ((st.projKind[i] ?? 0) !== PROJ_KIND_ENEMY_BOLT) continue;
        const dx = rx - (st.projPosX[i] ?? 0);
        const dy = ry - (st.projPosY[i] ?? 0);
        const dSq = dx * dx + dy * dy;
        if (dSq < scanSq && dSq > 0) {
          const w = Math.max(2, Math.trunc((scanSq * 2) / Math.max(256, dSq)));
          repelX += Math.trunc((dx * w) / Q10_SCALE);
          repelY += Math.trunc((dy * w) / Q10_SCALE);
          if (dSq < dangerSq) dangerClose = true;
        }
      }

      let moveMask = 0;
      if (repelX > 128) moveMask |= INPUT_RIGHT;
      else if (repelX < -128) moveMask |= INPUT_LEFT;
      else moveMask |= (Math.trunc(tick / 240) & 1) === 0 ? INPUT_RIGHT : INPUT_LEFT;

      if (repelY > 128) moveMask |= INPUT_DOWN;
      else if (repelY < -128) moveMask |= INPUT_UP;

      const edgeDash =
        dangerClose && (st.runnerDashCooldown[0] ?? 0) === 0 ? 0x10 : 0;
      const pending = st.runnerPendingDrafts[0] ?? 0;
      const cmds = [];
      if (pending > 0) {
        // Pick a weapon card when offered (like a normal player building an arsenal)
        const nextDraftLvl = (st.runnerDraftCursor[0] ?? 1) + 1;
        const cards = generateDraftCardIds(st.seed, nextDraftLvl, 1);
        let pick: 1 | 2 | 3 = 1;
        for (let c = 0; c < 3; c++) {
          if ((cards[c] ?? 99) < WEAPON_COUNT) {
            pick = c === 0 ? 1 : c === 1 ? 2 : 3;
            break;
          }
        }
        cmds.push(createInputDeltaCmd(tick, seq++, 1, moveMask | edgeDash | (pick << 5)));
        lastMask = moveMask;
      } else if (moveMask !== lastMask || edgeDash !== 0) {
        cmds.push(createInputDeltaCmd(tick, seq++, 1, moveMask | edgeDash));
        lastMask = moveMask;
      }
      sim.step(tick, cmds);
    }

    const finalState = sim.getState();
    expect(
      finalState.matchStatus,
      `bot died at waveClock=${finalState.waveClockTicks} (surge ${finalState.surgeWave}), kills=${finalState.totalKills}, lvl=${finalState.teamLevel}, reboots=${finalState.totalReboots}`,
    ).toBe(MATCH_STATUS_ACTIVE);
    expect(finalState.totalKills).toBeGreaterThan(250);
    expect(finalState.teamLevel).toBeGreaterThanOrEqual(10);
    expect(finalState.teamLevel).toBeLessThanOrEqual(18);
  });

  it('applies enemy knockback, sets hit-flash render flag, and gives XP shards an anticipation pull-hop', () => {
    const cfg = createDefaultNullSwarmConfig({
      playerCount: 1,
      stageLayout: STAGE_LAYOUT_CORRIDOR_H,
    });
    const sim = createNullSwarmSim();
    sim.init(7001, cfg);
    const st = sim.getState();

    // Spawn an enemy to the right of runner and hit it with knockback
    const rx = st.runnerPosX[0] ?? 0;
    const ry = st.runnerPosY[0] ?? 0;
    const eIdx = spawnEnemyAt(st, rx + 3 * Q10_SCALE, ry, ENEMY_KIND_NULL_MITE, 2);
    expect(eIdx).toBeGreaterThanOrEqual(0);
    const beforeX = st.enemyPosX[eIdx] ?? 0;

    damageEnemy(st, eIdx, 10, 0, Q10_SCALE, 0, 700);
    expect(st.enemyPosX[eIdx]).toBeGreaterThan(beforeX);
    expect(st.enemyHitFlashTicks[eIdx]).toBeGreaterThan(0);

    // Hit-flash flag is packed into render buffer
    const buf = new ArrayBuffer(sim.getRenderBufferByteLength());
    const meta = sim.packRenderFrame(buf, 0);
    const words = new Int32Array(buf);
    let foundFlashing = false;
    for (let i = 0; i < meta.activeUnits; i++) {
      if (((words[i * 6 + 4] ?? 0) & RENDER_FLAG_HIT_FLASH) !== 0) {
        foundFlashing = true;
      }
    }
    expect(foundFlashing).toBe(true);

    // Spawn an XP shard inside magnet radius -> first magnet tick hops slightly away before pulling in
    spawnPickup(st, rx + 4 * Q10_SCALE, ry, PICKUP_KIND_DATA_SHARD, 15);
    const shardStartX = st.pickupPosX[0] ?? 0;
    sim.step(1, []);
    expect(st.pickupPosX[0]).toBeGreaterThan(shardStartX);
  });

  it('spawns 2:30 Mini-Boss with ELITE flag, evolves Lv6 weapon + matching passive on Supply Crate pickup, and roundtrips NSS3 snapshot', () => {
    const cfg = createDefaultNullSwarmConfig({
      playerCount: 1,
      startingHp: 300,
      stageLayout: STAGE_LAYOUT_CORRIDOR_H,
    });
    const sim = createNullSwarmSim();
    sim.init(8088, cfg);
    const st = sim.getState();

    // Advance straight to 2:30 Mini-Boss tick
    st.waveClockTicks = MINI_BOSS_SPAWN_TICKS - 1;
    sim.step(1, []);
    let eliteCount = 0;
    for (let i = 0; i < st.enemyCount; i++) {
      if (((st.enemyFlags[i] ?? 0) & ENEMY_FLAG_ELITE) !== 0) {
        eliteCount++;
      }
    }
    expect(eliteCount).toBeGreaterThanOrEqual(1);

    // Max out Pulse Shard (Lv6) + grab matching Cooldown Trim passive (Lv1)
    st.runnerWeaponLevels[0 * WEAPON_COUNT + WEAPON_PULSE_SHARD] = WEAPON_MAX_LEVEL;
    st.runnerPassiveLevels[0 * PASSIVE_COUNT + PASSIVE_COOLDOWN_TRIM] = 1;
    // Also equip Null Beam Lv1 and face LEFT to verify facing-driven firing
    st.runnerWeaponLevels[0 * WEAPON_COUNT + WEAPON_NULL_BEAM] = 1;
    st.runnerFacingX[0] = -Q10_SCALE;
    st.runnerFacingY[0] = 0;

    // Drop a Supply Crate right on the runner -> evolves Pulse Shard!
    spawnPickup(st, st.runnerPosX[0] ?? 0, st.runnerPosY[0] ?? 0, PICKUP_KIND_SUPPLY_CRATE, 1);
    sim.step(2, []);

    expect(((st.runnerWeaponEvolved[0] ?? 0) & (1 << WEAPON_PULSE_SHARD)) !== 0).toBe(true);
    const buf = new ArrayBuffer(sim.getRenderBufferByteLength());
    const meta = sim.packRenderFrame(buf, 0);
    expect(meta.hud?.lastCrateReveal).not.toBeNull();
    expect(meta.hud?.lastCrateReveal?.evolvedWeaponId).toBe(WEAPON_PULSE_SHARD);

    // Snapshot roundtrips evolved bitmask & crate reveal bit-identically
    const snap = sim.serialize();
    const restored = createNullSwarmSim();
    restored.deserialize(snap);
    expect(digestsEqual(sim.hash(), restored.hash())).toBe(true);
  });
});

interface NullSwarmBeginnerRunResult {
  readonly seed: number;
  readonly mode: 'afk' | 'imperfect_beginner';
  readonly stageLayout: ResolvedStageLayoutId;
  readonly config: NullSwarmConfig;
  readonly commands: readonly NullSwarmCommand[];
  readonly hashes: StateDigest;
  readonly finalTick: number;
  readonly matchStatus: MatchStatus;
  readonly waveClockTicks: number;
  readonly surgeWave: number;
  readonly teamLevel: number;
  readonly totalKills: number;
  readonly totalReboots: number;
}

function dumpNullSwarmBotReproBundle(
  run: NullSwarmBeginnerRunResult,
  reason: string,
  explicitDir?: string,
): { readonly filePath: string; readonly bundle: LocalReproBundle } {
  const dir =
    explicitDir !== undefined
      ? resolve(explicitDir)
      : process.env['IRONSTEP_REPRO_DIR'] !== undefined &&
          process.env['IRONSTEP_REPRO_DIR'].trim().length > 0
        ? resolve(process.env['IRONSTEP_REPRO_DIR'].trim())
        : join(tmpdir(), 'ironstep-repro-dumps');
  mkdirSync(dir, { recursive: true });

  const bundle = createLocalReproBundle({
    simVersion: SIM_VERSION,
    seed: run.seed,
    config: run.config,
    currentTick: run.finalTick,
    commands: run.commands,
    hashes: run.hashes,
    encodeConfig: (c) => writeNullSwarmConfigLE(c),
    encodeReplayCommandStream,
    roomId: `nullswarm-bot-${run.mode}-s${run.stageLayout}-${run.seed}`,
    label: `nullswarm-bot-sweep:${run.mode}`,
    metadata: {
      mode: run.mode,
      stageLayout: run.stageLayout,
      waveClockTicks: run.waveClockTicks,
      surgeWave: run.surgeWave,
      teamLevel: run.teamLevel,
      totalKills: run.totalKills,
      reason: reason.slice(0, 240),
    },
  });
  const filePath = join(
    dir,
    `nullswarm-bot-${run.mode}-s${run.stageLayout}-seed${run.seed}-${Date.now()}.repro.json`,
  );
  writeFileSync(filePath, `${JSON.stringify(bundle, null, 2)}\n`, 'utf8');
  return { filePath, bundle };
}

function withNullSwarmBotReproDump(
  run: NullSwarmBeginnerRunResult,
  assertFn: () => void,
): void {
  try {
    assertFn();
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    const { filePath } = dumpNullSwarmBotReproBundle(run, msg);
    console.error(`[REPRO] Null Swarm bot-sweep failure dumped to ${filePath}`);
    throw new Error(`${msg}\n[REPRO BUNDLE]: ${filePath}`, { cause: err });
  }
}

const NULLSWARM_BEGINNER_SWEEP = {
  stages: [
    STAGE_LAYOUT_CORRIDOR_H,
    STAGE_LAYOUT_CORRIDOR_V,
    STAGE_LAYOUT_OPEN_FIELD,
  ] as const,
  seeds: [1337, 42069] as const,
  maxTicks: 5_400, // 3:00 beginner playtest window at 30 Hz
  decisionIntervalTicks: 10, // ~333 ms human reaction cadence
  draftReadDelayTicks: 18, // ~600 ms reading delay before blind card pick
} as const;

function runNullSwarmBeginnerBot(
  seed: number,
  stageLayout: ResolvedStageLayoutId,
  mode: 'afk' | 'imperfect_beginner',
): NullSwarmBeginnerRunResult {
  // Uses genuine default startingHp (100) and default startingRebootCharges (2)
  const cfg = createDefaultNullSwarmConfig({
    playerCount: 1,
    stageLayout,
  });
  const sim = createNullSwarmSim();
  sim.init(seed, cfg);

  let seq = 1;
  let lastMask = 0;
  let heldMoveMask = 0;
  let decisionStep = 0;
  let draftVisibleSinceTick = -1;
  let blindDraftIndex = 0;
  let lastRebootTriggerTick = -300;
  let dashSkipParity = 0;
  const recordedCommands: NullSwarmCommand[] = [];

  const scanSq = 8 * Q10_SCALE * (8 * Q10_SCALE);
  const dangerSq = 2 * Q10_SCALE * (2 * Q10_SCALE);

  for (let tick = 1; tick <= NULLSWARM_BEGINNER_SWEEP.maxTicks; tick++) {
    const st = sim.getState();
    if (st.matchStatus !== MATCH_STATUS_ACTIVE) break;

    if (mode === 'afk') {
      sim.step(tick, []);
      continue;
    }

    const rx = st.runnerPosX[0] ?? 0;
    const ry = st.runnerPosY[0] ?? 0;
    const hp = st.runnerHp[0] ?? 0;
    let dangerClose = false;

    if (tick % NULLSWARM_BEGINNER_SWEEP.decisionIntervalTicks === 1) {
      decisionStep++;
      // Every 6th window, beginner hesitates and keeps previous drift direction
      if (decisionStep % 6 !== 0) {
        let repelX = stageLayout === STAGE_LAYOUT_CORRIDOR_V ? -Math.trunc(rx / 4) : 0;
        let repelY = stageLayout === STAGE_LAYOUT_CORRIDOR_H ? -Math.trunc(ry / 4) : 0;

        for (let i = 0; i < st.enemyCount; i++) {
          const dx = rx - (st.enemyPosX[i] ?? 0);
          const dy = ry - (st.enemyPosY[i] ?? 0);
          const dSq = dx * dx + dy * dy;
          if (dSq < scanSq && dSq > 0) {
            const w = Math.max(1, Math.trunc(scanSq / Math.max(512, dSq)));
            repelX += Math.trunc((dx * w) / Q10_SCALE);
            repelY += Math.trunc((dy * w) / Q10_SCALE);
            if (dSq < dangerSq) dangerClose = true;
          }
        }

        let nextMask = 0;
        if (repelX > 160) nextMask |= INPUT_RIGHT;
        else if (repelX < -160) nextMask |= INPUT_LEFT;
        else if (stageLayout !== STAGE_LAYOUT_CORRIDOR_V) {
          nextMask |= (Math.trunc(tick / 180) & 1) === 0 ? INPUT_RIGHT : INPUT_LEFT;
        }

        if (repelY > 160) nextMask |= INPUT_DOWN;
        else if (repelY < -160) nextMask |= INPUT_UP;
        else if (stageLayout === STAGE_LAYOUT_CORRIDOR_V) {
          nextMask |= (Math.trunc(tick / 180) & 1) === 0 ? INPUT_DOWN : INPUT_UP;
        }

        heldMoveMask = nextMask;
      }
    }

    // Imperfect Dash: only remembers to dash on alternate close calls
    let edgeByte = 0;
    if (dangerClose && (st.runnerDashCooldown[0] ?? 0) === 0) {
      dashSkipParity++;
      if ((dashSkipParity & 1) === 1) {
        edgeByte |= ACTION_DASH;
      }
    }

    // Reactive System Reboot when HP dips dangerously low (<= 35)
    if (
      hp > 0 &&
      hp <= 35 &&
      st.rebootCharges > 0 &&
      tick - lastRebootTriggerTick >= 240
    ) {
      edgeByte |= ACTION_SYSTEM_REBOOT;
      lastRebootTriggerTick = tick;
    }

    // Naive draft card pick after a short reading delay (cycles 1 -> 2 -> 3 blindly)
    const pending = st.runnerPendingDrafts[0] ?? 0;
    if (pending > 0) {
      if (draftVisibleSinceTick < 0) {
        draftVisibleSinceTick = tick;
      }
      if (tick - draftVisibleSinceTick >= NULLSWARM_BEGINNER_SWEEP.draftReadDelayTicks) {
        const rem = blindDraftIndex++ % 3;
        const pick = rem === 0 ? 1 : rem === 1 ? 2 : 3;
        edgeByte |= pick << ACTION_DRAFT_SHIFT;
        draftVisibleSinceTick = -1;
      }
    } else {
      draftVisibleSinceTick = -1;
    }

    const cmds: NullSwarmCommand[] = [];
    if (heldMoveMask !== lastMask || edgeByte !== 0) {
      const cmd = createInputDeltaCmd(tick, seq++, 1, heldMoveMask | edgeByte);
      cmds.push(cmd);
      recordedCommands.push(cmd);
      lastMask = heldMoveMask;
    }
    sim.step(tick, cmds);
  }

  const finalState = sim.getState();
  return {
    seed,
    mode,
    stageLayout,
    config: cfg,
    commands: recordedCommands,
    hashes: sim.hash(),
    finalTick: finalState.tick,
    matchStatus: finalState.matchStatus,
    waveClockTicks: finalState.waveClockTicks,
    surgeWave: finalState.surgeWave,
    teamLevel: finalState.teamLevel,
    totalKills: finalState.totalKills,
    totalReboots: finalState.totalReboots,
  };
}

describe('Step 1e: Null Swarm automated beginner playtest proxy sweeps', () => {
  it('defeats stationary AFK players across all 3 stage layouts without instant spawn-kills', () => {
    for (const stageLayout of NULLSWARM_BEGINNER_SWEEP.stages) {
      const res = runNullSwarmBeginnerBot(1337, stageLayout, 'afk');
      withNullSwarmBotReproDump(res, () => {
        expect(
          res.matchStatus,
          `AFK runner on stage ${stageLayout} should be defeated`,
        ).toBe(MATCH_STATUS_DEFEAT);
        expect(res.waveClockTicks).toBeGreaterThan(90);
        expect(res.waveClockTicks).toBeLessThan(NULLSWARM_BEGINNER_SWEEP.maxTicks);
      });
    }
  });

  it('gives imperfect default-HP beginners a fair early XP hook & multi-surge runway across all 3 stages', () => {
    for (const stageLayout of NULLSWARM_BEGINNER_SWEEP.stages) {
      for (const seed of NULLSWARM_BEGINNER_SWEEP.seeds) {
        const res = runNullSwarmBeginnerBot(seed, stageLayout, 'imperfect_beginner');
        withNullSwarmBotReproDump(res, () => {
          expect(
            res.waveClockTicks,
            `beginner seed=${seed} stage=${stageLayout} died too early at clock=${res.waveClockTicks} (surge=${res.surgeWave}, lvl=${res.teamLevel}, kills=${res.totalKills}, reboots=${res.totalReboots})`,
          ).toBeGreaterThanOrEqual(1_800);
          expect(
            res.surgeWave,
            `beginner seed=${seed} stage=${stageLayout} surge`,
          ).toBeGreaterThanOrEqual(2);
          expect(
            res.teamLevel,
            `beginner seed=${seed} stage=${stageLayout} teamLevel`,
          ).toBeGreaterThanOrEqual(4);
          expect(
            res.teamLevel,
            `beginner seed=${seed} stage=${stageLayout} teamLevel ceiling`,
          ).toBeLessThanOrEqual(18);
          expect(
            res.totalKills,
            `beginner seed=${seed} stage=${stageLayout} totalKills`,
          ).toBeGreaterThanOrEqual(40);
        });
      }
    }
  });

  it('dumps a replayBugBundle()-verified JSON repro artifact on bot-sweep failure', () => {
    const run = runNullSwarmBeginnerBot(1337, STAGE_LAYOUT_CORRIDOR_H, 'afk');
    const tempDir = mkdtempSync(join(tmpdir(), 'ns-bot-repro-'));
    try {
      const { filePath, bundle } = dumpNullSwarmBotReproBundle(
        run,
        'synthetic-bot-failure',
        tempDir,
      );
      const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'));
      expect(parsed).toEqual(bundle);

      const replayed = replayBugBundle({
        bundle,
        createSim: createNullSwarmSim,
        decodeConfig: (bytes) => readNullSwarmConfigLE(bytes, 0),
        decodeReplayCommandStream,
        digestSlotLabels: NULLSWARM_DIGEST_SLOT_LABELS,
      });
      expect(replayed.replayedTick).toBe(run.finalTick);
      expect(digestsEqual(replayed.finalHashes, run.hashes)).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
