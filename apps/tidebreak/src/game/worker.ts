import { startAsyncSimWorker } from '@terribleturtles/ironstep/runtime';
import type { PackedFrameMeta, SimModule } from '@terribleturtles/ironstep/sim';
import type {
  TidebreakCommand,
  TidebreakConfig,
  TidebreakHudState,
  TidebreakQueryReq,
  TidebreakQueryRes,
  TidebreakWorldDelta,
} from './sim/config.ts';
import { createTidebreakSim } from './sim/tidebreakSim.ts';
import { tryLoadWasmTidebreakRuntime } from './wasm/wasmTidebreakSim.ts';

type TidebreakSimModule = SimModule<
  TidebreakConfig,
  TidebreakCommand,
  TidebreakWorldDelta,
  TidebreakHudState,
  TidebreakQueryReq,
  TidebreakQueryRes
>;

function wrapWithTiming(
  sim: TidebreakSimModule,
  runtimeEngine: 'wasm' | 'js',
): TidebreakSimModule {
  let lastStepMs = 0;
  let lastFlowRebuildMs = 0;
  let stepJustMeasured = false;

  return {
    simVersion: sim.simVersion,
    init(seed, config) {
      const t0 = performance.now();
      sim.init(seed, config);
      lastFlowRebuildMs = Math.max(0, performance.now() - t0);
      lastStepMs = 0;
      stepJustMeasured = false;
    },
    step(tick, commands) {
      const t0 = performance.now();
      sim.step(tick, commands);
      lastStepMs = Math.max(0, performance.now() - t0);
      stepJustMeasured = true;
    },
    hash: () => sim.hash(),
    serialize: () => sim.serialize(),
    deserialize: (bytes) => sim.deserialize(bytes),
    ...(sim.getMaxSnapshotByteLength !== undefined
      ? { getMaxSnapshotByteLength: () => sim.getMaxSnapshotByteLength!() }
      : {}),
    ...(sim.serializeInto !== undefined
      ? { serializeInto: (dest) => sim.serializeInto!(dest) }
      : {}),
    ...(sim.deserializeInPlace !== undefined
      ? { deserializeInPlace: (src) => sim.deserializeInPlace!(src) }
      : {}),
    getRenderBufferByteLength: () => sim.getRenderBufferByteLength(),
    packRenderFrame(unitBuf, lastWorldVersion, lastTerrainVersion): PackedFrameMeta<TidebreakWorldDelta, TidebreakHudState> {
      const meta = sim.packRenderFrame(unitBuf, lastWorldVersion, lastTerrainVersion);
      if (stepJustMeasured && meta.hud?.rebuiltFlowThisTick) {
        lastFlowRebuildMs = lastStepMs;
      }
      stepJustMeasured = false;
      if (meta.hud === undefined) return meta;
      return {
        ...meta,
        hud: {
          ...meta.hud,
          runtimeEngine,
          stepMs: lastStepMs,
          flowRebuildMs: lastFlowRebuildMs,
        },
      };
    },
    ...(sim.getTick !== undefined ? { getTick: () => sim.getTick!() } : {}),
    ...(sim.setBranchId !== undefined
      ? { setBranchId: (b) => sim.setBranchId!(b) }
      : {}),
    ...(sim.query !== undefined ? { query: (req) => sim.query!(req) } : {}),
  };
}

startAsyncSimWorker(async () => {
  const params = new URL(self.location.href).searchParams;
  const requested = params.get('engine') ?? 'wasm';
  if (requested === 'wasm') {
    const wasmUrl = new URL('/tidebreak_sim.wasm', self.location.href).href;
    const runtime = await tryLoadWasmTidebreakRuntime(wasmUrl);
    if (runtime !== null) {
      return wrapWithTiming(runtime.createSim(), 'wasm');
    }
  }
  return wrapWithTiming(createTidebreakSim(), 'js');
});
