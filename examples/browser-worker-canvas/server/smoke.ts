import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  LockstepClient,
  createLockstepClientAdapter,
  createLockstepHostBridge,
} from '@terribleturtles/ironstep/net';
import {
  DirectSimHost,
  PresentationDriver,
  VisualErrorSmoother,
  lerpQ10ToFloat,
  runDeterminismCheck,
} from '@terribleturtles/ironstep/runtime';
import { UNIT_STRIDE_I32, stepReplayTicks } from '@terribleturtles/ironstep/sim';
import { FIELD_PROTOCOL } from '../src/protocol.js';
import {
  ACTION_TOGGLE_WALL,
  DEFAULT_FIELD_CONFIG,
  FIELD_REPLAY_CODEC,
  FIELD_SIM_VERSION,
  FIELD_TICK_HZ,
  FieldSim,
  INPUT_DOWN,
  INPUT_LEFT,
  INPUT_RIGHT,
  INPUT_UP,
  MAX_UNITS,
  createFieldInputCmd,
} from '../src/sim/fieldSim.js';
import type { FieldHud } from '../src/sim/fieldSim.js';
import { startCanvasNodeServer } from './index.js';

async function waitUntil(
  pred: () => boolean,
  timeoutMs: number,
  label: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for: ${label}`);
    }
    await new Promise((r) => setTimeout(r, 15));
  }
}

async function main(): Promise<void> {
  const seed = 0x51a27e01;

  // 1. Determinism + FlowField/SpatialGrid + Rollback Sync-Test check
  const det = runDeterminismCheck({
    createSim: () => new FieldSim(),
    seed,
    config: DEFAULT_FIELD_CONFIG,
    totalTicks: 60,
    commands: [
      createFieldInputCmd(1, INPUT_RIGHT, 4),
      createFieldInputCmd(2, INPUT_LEFT | INPUT_UP, 6),
      createFieldInputCmd(1, INPUT_DOWN | ACTION_TOGGLE_WALL, 20),
      createFieldInputCmd(2, INPUT_RIGHT | ACTION_TOGGLE_WALL, 32),
    ],
    snapshotTicks: [15, 35, 50],
    syncTest: { fixedFrames: 4 },
  });
  if (!det.ok) {
    throw new Error(`Determinism check failed: ${JSON.stringify(det.failures)}`);
  }

  // 2. Verify 3-buffer PresentationDriver + VisualErrorSmoother interpolation
  const smoother = new VisualErrorSmoother({ capacity: MAX_UNITS, halfLifeMs: 50 });
  smoother.recordCorrection(0, 16, -8);
  const beforeDecay = Math.abs(smoother.getOffsetX(0));
  smoother.decay(50);
  const afterDecay = Math.abs(smoother.getOffsetX(0));
  if (!(afterDecay < beforeDecay && afterDecay > 0)) {
    throw new Error(`VisualErrorSmoother decay check failed (${beforeDecay} -> ${afterDecay})`);
  }

  const localHost = new DirectSimHost(new FieldSim(), { tickHz: FIELD_TICK_HZ });
  let renderedUnits = 0;
  let interpolatedX = 0;
  const driver = new PresentationDriver({
    source: localHost,
    rafHost: null,
    onRender: (frame, alpha) => {
      renderedUnits = frame.meta.activeUnits;
      const ints = new Int32Array(
        frame.unitBuf,
        0,
        frame.meta.activeUnits * UNIT_STRIDE_I32,
      );
      interpolatedX = lerpQ10ToFloat(ints[0] ?? 0, ints[2] ?? 0, alpha, 24);
    },
  });
  localHost.init(seed, DEFAULT_FIELD_CONFIG, { clockMode: 'local', paused: false });
  driver.step(100);
  driver.dispose();
  localHost.dispose();
  if (renderedUnits !== MAX_UNITS || !Number.isFinite(interpolatedX)) {
    throw new Error(`PresentationDriver render check failed (units=${renderedUnits})`);
  }

  // 3. Start /node server serving built Vite dist/client and run a live 2P rollback match
  const distDir = resolve(import.meta.dirname, '..', '..', '..', 'dist', 'client');
  const serveDist = existsSync(resolve(distDir, 'index.html')) ? distDir : null;
  const server = await startCanvasNodeServer({ port: 0, distDir: serveDist });

  const clientAdapter = createLockstepClientAdapter({
    protocol: FIELD_PROTOCOL,
    replayCodec: FIELD_REPLAY_CODEC,
    simVersion: FIELD_SIM_VERSION,
    createDefaultConfig: () => DEFAULT_FIELD_CONFIG,
  });

  const makePeer = () => {
    const bridge = createLockstepHostBridge<FieldHud>();
    const host = new DirectSimHost(new FieldSim(), {
      tickHz: FIELD_TICK_HZ,
      onFrame: bridge.onFrame,
      onConfirmedTick: bridge.onConfirmedTick,
    });
    const client = new LockstepClient(host, clientAdapter, {
      baseOrigin: server.origin,
      syncMode: 'rollback',
      rollback: { maxRollbackFrames: 12, inputDelayTicks: 0 },
      autoInputDelay: true,
    });
    bridge.attach(client);
    return { host, bridge, client };
  };

  const p1 = makePeer();
  const p2 = makePeer();

  try {
    const healthRes = await fetch(`${server.origin}/api/health`);
    if (healthRes.status !== 200) {
      throw new Error(`Expected /api/health 200, got ${healthRes.status}`);
    }
    if (serveDist !== null) {
      const htmlRes = await fetch(`${server.origin}/`);
      const html = await htmlRes.text();
      if (htmlRes.status !== 200 || !html.includes('arena-canvas')) {
        throw new Error(`Expected Vite index.html on /, got status ${htmlRes.status}`);
      }
      const leakedServerRes = await fetch(`${server.origin}/server/server/index.js`);
      const leakedBody = await leakedServerRes.text();
      if (leakedBody.includes('startCanvasNodeServer')) {
        throw new Error('Compiled server JS must never be served from static dist/client');
      }
    }

    await p1.client.connect('canvas-smoke', { seed, playerCount: 2, displayName: 'Alice' });
    await p2.client.connect('canvas-smoke', { displayName: 'Bob' });
    await waitUntil(
      () =>
        p1.client.getState().connectedMask === 0b11 &&
        p2.client.getState().connectedMask === 0b11,
      4000,
      'both players connected',
    );

    p1.client.sendCommands([createFieldInputCmd(1, INPUT_RIGHT | ACTION_TOGGLE_WALL)]);
    p2.client.sendCommands([createFieldInputCmd(2, INPUT_LEFT | INPUT_UP)]);
    await waitUntil(
      () =>
        p1.client.getState().appliedTick >= 35 &&
        p2.client.getState().appliedTick >= 35,
      5000,
      '2P match advance',
    );

    const exported = await p1.client.exportFullReplay();
    const decoded = FIELD_REPLAY_CODEC.decode(exported.bytes);
    const replaySim = new FieldSim();
    stepReplayTicks(replaySim, decoded);
    const replayedRoot = replaySim.hash().root;
    if (replayedRoot !== decoded.claimedRootHash) {
      throw new Error(
        `Replay mismatch: 0x${decoded.claimedRootHash.toString(16)} vs 0x${replayedRoot.toString(16)}`,
      );
    }
    if (
      p1.client.getState().desyncAlert !== null ||
      p2.client.getState().desyncAlert !== null
    ) {
      throw new Error('Unexpected desyncAlert during canvas starter smoke match');
    }

    console.log(
      `[browser-worker-canvas:smoke] ok=true detSyncChecks=${det.syncTestChecks} ` +
        `units=${renderedUnits} distServed=${serveDist !== null} ` +
        `tick=${exported.tick} root=0x${replayedRoot.toString(16)}`,
    );
  } finally {
    for (const p of [p1, p2]) {
      p.bridge.detach();
      p.client.dispose();
      p.host.dispose();
    }
    await server.close();
  }
}

await main();
