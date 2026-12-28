import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Q10_SCALE, UNIT_STRIDE_I32 } from '@terribleturtles/ironstep/sim';
import { runCrossSimParityCheck } from '../../../../../packages/wasm-sim/src/parityHarness.ts';
import {
  CMD_DROP_BOMB,
  CMD_DROP_LURE,
  CMD_ERASE_WALL,
  CMD_PAINT_WALL,
  CMD_PLACE_SPAWNER,
  CMD_PLACE_TURRET,
  CMD_SET_BEACON,
  DEFAULT_GRID_SIZE,
  DEFAULT_UNIT_CAP,
  TIDEBREAK_DIGEST_LABELS,
  createDefaultTidebreakConfig,
} from '../sim/config.ts';
import type { TidebreakCommand, TidebreakConfig } from '../sim/config.ts';
import { createTidebreakSim } from '../sim/tidebreakSim.ts';
import {
  WasmTidebreakRuntime,
  tryLoadWasmTidebreakRuntime,
} from './wasmTidebreakSim.ts';

const APP_ROOT = resolve(import.meta.dirname, '../../..');
const WASM_PATH = join(APP_ROOT, 'public', 'tidebreak_sim.wasm');
const HAS_WASM = existsSync(WASM_PATH);
const REQUIRE_WASM = process.env.REQUIRE_TIDEBREAK_WASM === '1';

function buildMixedCommands(tick: number, gridSize: number): readonly TidebreakCommand[] {
  const cx = gridSize >> 1;
  const cy = gridSize >> 1;
  const cmds: TidebreakCommand[] = [];
  if (tick % 17 === 0) {
    cmds.push({
      tick,
      seq: 0,
      playerId: 1,
      kind: CMD_PAINT_WALL,
      argA: cx + ((tick * 5) % 18) - 9,
      argB: cy + ((tick * 7) % 18) - 9,
      argC: 2,
    });
  }
  if (tick % 31 === 0) {
    cmds.push({
      tick,
      seq: 1,
      playerId: 1,
      kind: CMD_SET_BEACON,
      argA: cx + ((tick * 11) % 24) - 12,
      argB: cy + ((tick * 13) % 24) - 12,
      argC: 0,
    });
  }
  if (tick === 20) {
    cmds.push({
      tick,
      seq: 2,
      playerId: 1,
      kind: CMD_PLACE_SPAWNER,
      argA: cx - 5,
      argB: cy + 2,
      argC: 0,
    });
  }
  if (tick === 40) {
    cmds.push({
      tick,
      seq: 2,
      playerId: 1,
      kind: CMD_PLACE_TURRET,
      argA: cx + 5,
      argB: cy - 2,
      argC: 0,
    });
  }
  if (tick % 53 === 0) {
    cmds.push({
      tick,
      seq: 3,
      playerId: 1,
      kind: CMD_ERASE_WALL,
      argA: cx + ((tick * 3) % 16) - 8,
      argB: cy + ((tick * 9) % 16) - 8,
      argC: 2,
    });
  }
  if (tick % 89 === 0) {
    cmds.push({
      tick,
      seq: 4,
      playerId: 1,
      kind: CMD_DROP_LURE,
      argA: cx + ((tick * 7) % 20) - 10,
      argB: cy + ((tick * 5) % 20) - 10,
      argC: 0,
    });
  }
  if (tick % 113 === 0) {
    cmds.push({
      tick,
      seq: 5,
      playerId: 1,
      kind: CMD_DROP_BOMB,
      argA: cx + ((tick * 3) % 16) - 8,
      argB: cy + ((tick * 11) % 16) - 8,
      argC: 0,
    });
  }
  return cmds;
}

describe('Tidebreak JS-vs-WASM parity and pure-TS fallback', () => {
  it('falls back cleanly to null when .wasm URL is missing or non-WASM (Node-only CI safety)', async () => {
    const missing = await tryLoadWasmTidebreakRuntime('http://127.0.0.1:1/missing.wasm');
    expect(missing).toBeNull();
  });

  const wasmIt = HAS_WASM || REQUIRE_WASM ? it : it.skip;

  wasmIt(
    'maintains bit-exact JS-vs-WASM StateDigest, snapshot, and cross-restore parity across 2,000 ticks',
    () => {
      if (!HAS_WASM) {
        throw new Error(
          `REQUIRE_TIDEBREAK_WASM=1 set, but ${WASM_PATH} is missing. Run "npm run build:wasm -w apps/tidebreak".`,
        );
      }
      const wasmBytes = new Uint8Array(readFileSync(WASM_PATH));
      const runtime = WasmTidebreakRuntime.instantiate(wasmBytes);

      const cfg: TidebreakConfig = {
        tickHz: 20,
        gridSize: 48,
        maxUnits: 320,
        initialUnits: 320,
      };
      const result = runCrossSimParityCheck({
        createReferenceSim: () => createTidebreakSim(),
        createCandidateSim: () => runtime.createSim(),
        seed: 0x5eedcafe,
        config: cfg,
        totalTicks: 2_000,
        commands: (t) => buildMixedCommands(t, 48),
        hashIntervalTicks: 10,
        snapshotTicks: [400, 1_200, 2_000],
        digestSlotLabels: TIDEBREAK_DIGEST_LABELS,
      });
      expect(result.ok).toBe(true);
      expect(result.linearMemoryIsolationVerified).toBe(true);
      expect(result.crossRestoreChecks).toBe(12);
    },
  );

  wasmIt(
    'matches bit-for-bit on 512x512 + 50,000 units (>= 2 MB snapshot) and viewport-culled packRenderFrame()',
    () => {
      const wasmBytes = new Uint8Array(readFileSync(WASM_PATH));
      const runtime = WasmTidebreakRuntime.instantiate(wasmBytes);
      const cfg = createDefaultTidebreakConfig(DEFAULT_UNIT_CAP, DEFAULT_GRID_SIZE);

      const parity = runCrossSimParityCheck({
        createReferenceSim: () => createTidebreakSim(),
        createCandidateSim: () => runtime.createSim(),
        seed: 0x20261226,
        config: cfg,
        totalTicks: 6,
        commands: (t) =>
          t === 3
            ? [
                {
                  tick: 3,
                  seq: 0,
                  playerId: 1,
                  kind: CMD_PAINT_WALL,
                  argA: 260,
                  argB: 256,
                  argC: 3,
                },
              ]
            : [],
        hashIntervalTicks: 3,
        snapshotTicks: [6],
        maxContinuationTicks: 0,
        digestSlotLabels: TIDEBREAK_DIGEST_LABELS,
      });
      expect(parity.ok).toBe(true);
      expect(parity.snapshotBytes.final).toBeGreaterThanOrEqual(2_000_000);

      // Verify frustum-culled packRenderFrame() matches word-for-word between JS and WASM
      const jsSim = createTidebreakSim();
      const wasmSim = runtime.createSim();
      try {
        jsSim.init(0x7777, cfg);
        wasmSim.init(0x7777, cfg);
        jsSim.step(1, []);
        wasmSim.step(1, []);

        const vp = {
          minX: 200 * Q10_SCALE,
          minY: 200 * Q10_SCALE,
          maxX: 310 * Q10_SCALE,
          maxY: 310 * Q10_SCALE,
        };
        jsSim.query({ type: 'setViewport', viewport: vp });
        wasmSim.query({ type: 'setViewport', viewport: vp });

        const jsBuf = new ArrayBuffer(jsSim.getRenderBufferByteLength());
        const wasmBuf = new ArrayBuffer(wasmSim.getRenderBufferByteLength());
        const jsFrame = jsSim.packRenderFrame(jsBuf, -1, -1);
        const wasmFrame = wasmSim.packRenderFrame(wasmBuf, -1, -1);

        expect(wasmFrame.activeUnits).toBe(jsFrame.activeUnits);
        expect(wasmFrame.activeUnits).toBeGreaterThan(0);
        expect(wasmFrame.activeUnits).toBeLessThan(DEFAULT_UNIT_CAP);

        const words = jsFrame.activeUnits * UNIT_STRIDE_I32;
        expect(new Int32Array(wasmBuf, 0, words)).toEqual(
          new Int32Array(jsBuf, 0, words),
        );
        expect(wasmFrame.hud).toEqual(jsFrame.hud);
      } finally {
        wasmSim.dispose();
      }
    },
  );
});
