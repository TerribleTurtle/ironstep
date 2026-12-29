import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { digestsEqual } from '@terribleturtles/ironstep/sim';
import {
  ARENA_CMD_FINISH,
  ARENA_CMD_IMPULSE,
  ARENA_CMD_TOGGLE_WALL,
  ARENA_DIGEST_LABELS,
  BenchmarkArenaSim,
  LARGE_GRID_SCALING_PROFILES,
} from '../../engine/benchmarks/chaosHarness.ts';
import type { ArenaCmd, ArenaConfig } from '../../engine/benchmarks/chaosHarness.ts';
import {
  CrossSimParityError,
  WasmArenaRuntime,
  compileWasmArenaModule,
  runCrossSimParityCheck,
} from './index.ts';

const PKG_ROOT = resolve(import.meta.dirname, '..');
const WASM_DIST_PATH = join(PKG_ROOT, 'dist', 'ironstep_wasm_sim.wasm');

function loadBuiltWasmBytes(): Uint8Array {
  if (!existsSync(WASM_DIST_PATH)) {
    throw new Error(
      `Missing compiled WASM binary at ${WASM_DIST_PATH}. Run "npm run build:wasm -w packages/wasm-sim" first.`,
    );
  }
  return new Uint8Array(readFileSync(WASM_DIST_PATH));
}

function buildMixedArenaCommands(
  tick: number,
  gridWidth: number,
  gridHeight: number,
  finishTick?: number,
): readonly ArenaCmd[] {
  const cmds: ArenaCmd[] = [];
  if (tick % 3 === 0) {
    cmds.push({
      tick,
      seq: cmds.length,
      playerId: (tick % 4) + 1,
      kind: ARENA_CMD_IMPULSE,
      argA: ((tick * 13) % 61) - 30,
      argB: ((tick * 17) % 61) - 30,
    });
  }
  if (tick % 29 === 0) {
    cmds.push({
      tick,
      seq: cmds.length,
      playerId: ((tick + 1) % 4) + 1,
      kind: ARENA_CMD_TOGGLE_WALL,
      argA: ((tick * 7) % Math.max(1, gridWidth - 2)) + 1,
      argB: ((tick * 11) % Math.max(1, gridHeight - 2)) + 1,
    });
  }
  if (finishTick !== undefined && tick === finishTick) {
    cmds.push({
      tick,
      seq: cmds.length,
      playerId: 1,
      kind: ARENA_CMD_FINISH,
      argA: 0,
      argB: 0,
    });
  }
  return cmds;
}

describe('Cross-sim JS-vs-WASM parity harness & isolated Rust/WASM simulation', () => {
  it('detects injected state drift and uncopied/aliased snapshot buffers in runCrossSimParityCheck', () => {
    const cfg: ArenaConfig = {
      tickHz: 20,
      playerCount: 2,
      entityCount: 16,
      gridWidth: 16,
      gridHeight: 16,
      enableSpatial: true,
    };

    // 1. State drift detection pins exact tick & subsystem slot
    const driftResult = runCrossSimParityCheck({
      createReferenceSim: () => new BenchmarkArenaSim(),
      createCandidateSim: () =>
        new BenchmarkArenaSim((ctx) => {
          if (ctx.tick === 12) {
            ctx.posX[0] = (ctx.posX[0] ?? 0) + 1;
          }
        }),
      seed: 0x1234,
      config: cfg,
      totalTicks: 20,
      snapshotTicks: [15],
      digestSlotLabels: ARENA_DIGEST_LABELS,
      throwOnFailure: false,
    });
    expect(driftResult.ok).toBe(false);
    expect(driftResult.failures[0]?.phase).toBe('step_digest');
    expect(driftResult.failures[0]?.tick).toBe(12);
    expect(driftResult.failures[0]?.divergingSubsystem).toBe('actors');

    // 2. Uncopied linear-memory alias detection
    class LeakySnapshotSim extends BenchmarkArenaSim {
      private readonly sharedBuf = new Uint8Array(64 * 1024);

      public override serialize(): Uint8Array {
        const len = this.serializeInto(this.sharedBuf);
        return this.sharedBuf.subarray(0, len);
      }
    }

    expect(() =>
      runCrossSimParityCheck({
        createReferenceSim: () => new BenchmarkArenaSim(),
        createCandidateSim: () => new LeakySnapshotSim(),
        seed: 0x5678,
        config: cfg,
        totalTicks: 20,
        snapshotTicks: [10],
        digestSlotLabels: ARENA_DIGEST_LABELS,
      }),
    ).toThrow(CrossSimParityError);

    const leakResult = runCrossSimParityCheck({
      createReferenceSim: () => new BenchmarkArenaSim(),
      createCandidateSim: () => new LeakySnapshotSim(),
      seed: 0x5678,
      config: cfg,
      totalTicks: 20,
      snapshotTicks: [10],
      checkCrossRestore: false,
      digestSlotLabels: ARENA_DIGEST_LABELS,
      throwOnFailure: false,
    });
    expect(leakResult.ok).toBe(false);
    expect(leakResult.failures.some((f) => f.phase === 'wasm_memory_isolation')).toBe(
      true,
    );
  });

  it('maintains bit-exact StateDigest and snapshot parity across 3,000 ticks + bidirectional snapshots at 20 Hz, 30 Hz, and 60 Hz', () => {
    const wasmBytes = loadBuiltWasmBytes();
    const compiled = compileWasmArenaModule(wasmBytes);

    // 1. 3,000-tick marathon with obstacles, wall toggles, impulses, finish cmd & 4 snapshot checkpoints
    const marathonCfg: ArenaConfig = {
      tickHz: 20,
      playerCount: 4,
      entityCount: 128,
      gridWidth: 32,
      gridHeight: 32,
      enableSpatial: true,
    };
    const runtime = WasmArenaRuntime.instantiate(compiled);
    const marathon = runCrossSimParityCheck({
      createReferenceSim: () => new BenchmarkArenaSim(),
      createCandidateSim: () => runtime.createSim(),
      seed: 0x5eedcafe,
      config: marathonCfg,
      totalTicks: 3_000,
      commands: (t) => buildMixedArenaCommands(t, 32, 32, 2_950),
      afterInit: (refSim, wasmSim) => {
        refSim.seedObstacleMask(14);
        wasmSim.seedObstacleMask(14);
      },
      snapshotTicks: [500, 1_500, 2_500, 3_000],
      digestSlotLabels: ARENA_DIGEST_LABELS,
    });

    expect(marathon.ok).toBe(true);
    expect(marathon.totalTicks).toBe(3_000);
    expect(marathon.digestsChecked).toBeGreaterThanOrEqual(3_001);
    expect(marathon.linearMemoryIsolationVerified).toBe(true);
    expect(marathon.crossRestoreChecks).toBe(16);
    expect(marathon.snapshotBytes.final).toBe(48 + 128 * 16 + 32 * 32);

    // 2. 30 Hz (spatial on) & 60 Hz (spatial off) multi-cadence verification
    for (const variant of [
      { tickHz: 30 as const, enableSpatial: true, entities: 96, grid: 24 },
      { tickHz: 60 as const, enableSpatial: false, entities: 256, grid: 48 },
    ]) {
      const varCfg: ArenaConfig = {
        tickHz: variant.tickHz,
        playerCount: 4,
        entityCount: variant.entities,
        gridWidth: variant.grid,
        gridHeight: variant.grid,
        enableSpatial: variant.enableSpatial,
      };
      const res = runCrossSimParityCheck({
        createReferenceSim: () => new BenchmarkArenaSim(),
        createCandidateSim: () => runtime.createSim(),
        seed: 0xbeef0000 + variant.tickHz,
        config: varCfg,
        totalTicks: 1_000,
        commands: (t): readonly ArenaCmd[] => buildMixedArenaCommands(t, variant.grid, variant.grid),
        afterInit: (refSim, wasmSim) => {
          refSim.seedObstacleMask(12);
          wasmSim.seedObstacleMask(12);
        },
        snapshotTicks: [250, 750, 1_000],
        digestSlotLabels: ARENA_DIGEST_LABELS,
      });
      expect(res.ok).toBe(true);
      expect(res.linearMemoryIsolationVerified).toBe(true);
    }
  });

  it('survives WebAssembly.Memory growth without corrupting active handles or previously copied snapshots', () => {
    const wasmBytes = loadBuiltWasmBytes();
    const runtime = WasmArenaRuntime.instantiate(wasmBytes);

    const smallCfg: ArenaConfig = {
      tickHz: 20,
      playerCount: 2,
      entityCount: 64,
      gridWidth: 32,
      gridHeight: 32,
      enableSpatial: true,
    };
    const bigCfg: ArenaConfig = {
      tickHz: 20,
      playerCount: 4,
      entityCount: 25_000,
      gridWidth: 512,
      gridHeight: 512,
      enableSpatial: true,
    };

    const refSmall = new BenchmarkArenaSim();
    const wasmSmall = runtime.createSim();
    const wasmGrowTrigger = runtime.createSim();
    try {
      refSmall.init(0x4242, smallCfg);
      wasmSmall.init(0x4242, smallCfg);
      refSmall.step(1, buildMixedArenaCommands(3, 32, 32));
      wasmSmall.step(1, buildMixedArenaCommands(3, 32, 32));

      const snapBeforeGrow = wasmSmall.serialize();
      const memBefore = runtime.getMemoryByteLength();

      // Force linear memory growth on the same WebAssembly.Instance
      wasmGrowTrigger.init(0x9999, bigCfg);
      const memAfter = runtime.getMemoryByteLength();
      expect(memAfter).toBeGreaterThan(memBefore);

      // Previously returned snapshot must still match JS byte-for-byte
      const refSnap = refSmall.serialize();
      expect(snapBeforeGrow).toEqual(refSnap);

      // Stepping small handle after memory growth must stay bit-exact
      refSmall.step(2, buildMixedArenaCommands(6, 32, 32));
      wasmSmall.step(2, buildMixedArenaCommands(6, 32, 32));
      expect(digestsEqual(refSmall.hash(), wasmSmall.hash())).toBe(true);
    } finally {
      wasmGrowTrigger.dispose();
      wasmSmall.dispose();
    }
  });

  it('matches chaosHarness LARGE_GRID_SCALING_PROFILES bit-for-bit on 256x256 and 512x512 grids', () => {
    const wasmBytes = loadBuiltWasmBytes();
    const compiled = compileWasmArenaModule(wasmBytes);

    const largeProfiles = [
      LARGE_GRID_SCALING_PROFILES[0], // 256x256 · 10k @ 20 Hz
      LARGE_GRID_SCALING_PROFILES[3], // 512x512 · 25k @ 20 Hz
    ];

    for (const profile of largeProfiles) {
      if (profile === undefined) continue;
      const runtime = WasmArenaRuntime.instantiate(compiled);
      const cfg: ArenaConfig = {
        tickHz: profile.tickHz,
        playerCount: 4,
        entityCount: profile.entityCount,
        gridWidth: profile.gridSize,
        gridHeight: profile.gridSize,
        enableSpatial: true,
      };
      const res = runCrossSimParityCheck({
        createReferenceSim: () => new BenchmarkArenaSim(),
        createCandidateSim: () => runtime.createSim(),
        seed: 0x77770000 + profile.gridSize + profile.entityCount,
        config: cfg,
        totalTicks: 12,
        commands: (t): readonly ArenaCmd[] =>
          t === 6
            ? [
                {
                  tick: t,
                  seq: 0,
                  playerId: 1,
                  kind: ARENA_CMD_TOGGLE_WALL,
                  argA: 10,
                  argB: 10,
                },
              ]
            : [
                {
                  tick: t,
                  seq: 0,
                  playerId: 1,
                  kind: ARENA_CMD_IMPULSE,
                  argA: 12,
                  argB: -8,
                },
              ],
        afterInit: (refSim, wasmSim) => {
          refSim.seedObstacleMask(profile.obstaclePercent);
          wasmSim.seedObstacleMask(profile.obstaclePercent);
        },
        hashIntervalTicks: 6,
        snapshotTicks: [6, 12],
        maxContinuationTicks: 4,
        digestSlotLabels: ARENA_DIGEST_LABELS,
      });
      expect(res.ok).toBe(true);
      expect(res.snapshotBytes.final).toBe(
        48 + profile.entityCount * 16 + profile.gridSize * profile.gridSize,
      );
    }
  });

  it('enforces pinned zero-crate Cargo/toolchain config and privacy-safe path stripping on the compiled .wasm binary', () => {
    const toolchain = readFileSync(join(PKG_ROOT, 'rust-toolchain.toml'), 'utf8');
    expect(toolchain).toContain('channel = "1.101.0"');
    expect(toolchain).toContain('profile = "minimal"');
    expect(toolchain).toContain('"rustfmt"');
    expect(toolchain).toContain('"clippy"');
    expect(toolchain).toContain('"wasm32-unknown-unknown"');

    const cargoToml = readFileSync(join(PKG_ROOT, 'Cargo.toml'), 'utf8');
    expect(cargoToml).toMatch(
      /\[dependencies\]\s*\r?\nironstep-wasm-core\s*=\s*\{\s*path\s*=\s*"\.\.\/ironstep-wasm-core"\s*\}\s*\r?\n\r?\n\[profile\.release\]/,
    );
    expect(cargoToml).toContain('lto = true');
    expect(cargoToml).toContain('codegen-units = 1');
    expect(cargoToml).toContain('panic = "abort"');
    expect(cargoToml).toContain('strip = true');

    const coreCargoToml = readFileSync(
      join(PKG_ROOT, '..', 'ironstep-wasm-core', 'Cargo.toml'),
      'utf8',
    );
    expect(coreCargoToml).toMatch(/\[dependencies\]\s*$/);

    const wasmBytes = loadBuiltWasmBytes();
    const latin1 = Buffer.from(wasmBytes).toString('latin1');
    expect(latin1).not.toMatch(/[A-Za-z]:[\\/]+Users[\\/]+/i);
    expect(latin1).not.toMatch(/\/Users\/(?!runner\b)[A-Za-z0-9._-]+\//);
    expect(latin1).not.toMatch(/\/home\/(?!runner\b)[A-Za-z0-9._-]+\//);
  });

  it('rejects pre-init step/serialize cleanly without trapping sibling handles and handles 1xN/Nx1 wall toggles safely', () => {
    const wasmBytes = loadBuiltWasmBytes();
    const runtime = WasmArenaRuntime.instantiate(wasmBytes);

    const sibling = runtime.createSim();
    const uninit = runtime.createSim();
    try {
      const siblingCfg: ArenaConfig = {
        tickHz: 20,
        playerCount: 2,
        entityCount: 8,
        gridWidth: 8,
        gridHeight: 8,
        enableSpatial: true,
      };
      sibling.init(0x1111, siblingCfg);

      // Calling step/serialize/serializeInto before init() must return an error, never trap or deadlock
      expect(() => uninit.step(1, [])).toThrow(/error code -5/);
      expect(() => uninit.serialize()).toThrow(/error code -5/);
      expect(() => uninit.serializeInto(new Uint8Array(64))).toThrow(/error code -5/);

      // Sibling handle in the same WasmArenaRuntime must remain completely healthy
      sibling.step(1, []);
      expect(sibling.getTick()).toBe(1);

      // 1x1, 1x2, and 2x1 spatial grids with ARENA_CMD_TOGGLE_WALL must stay trap-free and match JS
      for (const dims of [
        { gridWidth: 1, gridHeight: 1 },
        { gridWidth: 1, gridHeight: 2 },
        { gridWidth: 2, gridHeight: 1 },
      ]) {
        const edgeCfg: ArenaConfig = {
          tickHz: 20,
          playerCount: 2,
          entityCount: 4,
          gridWidth: dims.gridWidth,
          gridHeight: dims.gridHeight,
          enableSpatial: true,
        };
        const refEdge = new BenchmarkArenaSim();
        const wasmEdge = runtime.createSim();
        try {
          refEdge.init(0x2222, edgeCfg);
          wasmEdge.init(0x2222, edgeCfg);
          const toggleCmd: readonly ArenaCmd[] = [
            {
              tick: 1,
              seq: 0,
              playerId: 1,
              kind: ARENA_CMD_TOGGLE_WALL,
              argA: 1,
              argB: 1,
            },
          ];
          refEdge.step(1, toggleCmd);
          wasmEdge.step(1, toggleCmd);
          expect(digestsEqual(refEdge.hash(), wasmEdge.hash())).toBe(true);
        } finally {
          wasmEdge.dispose();
        }
      }
    } finally {
      uninit.dispose();
      sibling.dispose();
    }
  });
});
