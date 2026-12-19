import { WorkerHost } from './engine/runtime/workerHost.ts';
import { PixiSwarmRenderer } from './game/render/pixiRenderer.ts';
import type { PaintToolMode } from './game/render/pixiRenderer.ts';
import {
  PRESET_STANDARD,
  createClearUnitsCmd,
  createPlaceWallCmd,
  createRemoveWallCmd,
  createSpawnSwarmCmd,
  getPresetConfig,
} from './game/sim/config.ts';
import type {
  SwarmCommand,
  SwarmSimConfig,
  SwarmWorldDelta,
} from './game/sim/config.ts';
import { DevHud } from './ui/DevHud.ts';

const DEFAULT_SEED = 1337 as const;
const LOCAL_PLAYER_ID = 1 as const;
const INITIAL_SANDBOX_SWARM = 1000 as const;

interface AppRuntimeHandle {
  dispose(): void;
}

async function mountApp(root: HTMLElement): Promise<AppRuntimeHandle> {
  root.replaceChildren();

  const shell = document.createElement('div');
  shell.className = 'pf-shell';

  const stageHost = document.createElement('div');
  stageHost.className = 'pf-stage';

  shell.appendChild(stageHost);
  root.appendChild(shell);

  let currentPresetId: number = PRESET_STANDARD;
  let currentSeed: number = DEFAULT_SEED;
  let currentConfig: SwarmSimConfig = getPresetConfig(currentPresetId);

  let latestCredits = currentConfig.startingCredits;
  let latestCoreHp = currentConfig.coreMaxHp;
  let latestCoreMaxHp = currentConfig.coreMaxHp;
  let latestWallsBuilt = 0;
  let latestWallsDestroyed = 0;
  let latestRootHash = 0;

  let pendingSeekTick: number | null = null;
  let rafId = 0;
  let disposed = false;
  let lastRafMs = performance.now();
  let fpsEma = 60;
  let hudRef: DevHud | null = null;

  const worker = new Worker(new URL('./game/worker.ts', import.meta.url), {
    type: 'module',
  });

  const host = new WorkerHost<SwarmSimConfig, SwarmCommand, SwarmWorldDelta>(worker, {
    onFrame(frame) {
      latestRootHash = frame.meta.hashes.root;
      const delta = frame.meta.worldDelta;
      if (delta !== null) {
        latestCredits = delta.credits;
        latestCoreHp = delta.coreHp;
        latestCoreMaxHp = delta.coreMaxHp;
        latestWallsBuilt = delta.wallsBuilt;
        latestWallsDestroyed = delta.wallsDestroyed;
      }
    },
    onError(message) {
      hudRef?.showError(message);
    },
  });

  const renderer = new PixiSwarmRenderer({
    container: stageHost,
    initialMaxUnits: currentConfig.maxUnits,
    initialWallMaxHp: currentConfig.wallMaxHp,
    onTileAction(tool: PaintToolMode, tileX: number, tileY: number) {
      const cmd =
        tool === 'place'
          ? createPlaceWallCmd(0, 0, LOCAL_PLAYER_ID, tileX, tileY)
          : createRemoveWallCmd(0, 0, LOCAL_PLAYER_ID, tileX, tileY);
      host.enqueue(cmd);
    },
    onTogglePause() {
      const paused = host.getTelemetry()?.paused ?? false;
      host.setPaused(!paused);
    },
  });

  const startSession = (presetId: number, seed: number): void => {
    currentPresetId = presetId;
    currentSeed = seed >>> 0;
    currentConfig = getPresetConfig(presetId);

    latestCredits = currentConfig.startingCredits;
    latestCoreHp = currentConfig.coreMaxHp;
    latestCoreMaxHp = currentConfig.coreMaxHp;
    latestWallsBuilt = 0;
    latestWallsDestroyed = 0;
    latestRootHash = 0;
    pendingSeekTick = null;

    hud.showError(null);
    renderer.setSessionLimits(currentConfig.maxUnits, currentConfig.wallMaxHp);
    host.init(currentSeed, currentConfig, { clockMode: 'local', paused: false });
    host.enqueue(
      createSpawnSwarmCmd(1, 0, LOCAL_PLAYER_ID, INITIAL_SANDBOX_SWARM),
    );
  };

  const hud = new DevHud(shell, {
    onTogglePause() {
      const paused = host.getTelemetry()?.paused ?? false;
      host.setPaused(!paused);
    },
    onStepOnce() {
      host.stepOnce();
    },
    onSelectPreset(presetId) {
      if (presetId !== currentPresetId) {
        startSession(presetId, currentSeed);
      }
    },
    onResetMap() {
      const nextSeed = (Math.imul(currentSeed ^ 0x9e3779b9, 1664525) + 1013904223) >>> 0;
      startSession(currentPresetId, nextSeed || 1);
    },
    onSpawnUnits(count) {
      host.enqueue(createSpawnSwarmCmd(0, 0, LOCAL_PLAYER_ID, count));
    },
    onClearUnits() {
      host.enqueue(createClearUnitsCmd(0, 0, LOCAL_PLAYER_ID));
    },
    onSelectTool(tool) {
      renderer.setTool(tool);
    },
    onCenterCamera() {
      renderer.centerOnCore();
    },
    onSeekTick(targetTick) {
      pendingSeekTick = targetTick;
    },
    onBranchAtTick(targetTick) {
      pendingSeekTick = null;
      host.branch(targetTick, false);
    },
    onJumpLive() {
      pendingSeekTick = null;
      const maxTick = host.getTelemetry()?.maxRecordedTick ?? 0;
      host.seek(maxTick, false);
    },
  });
  hudRef = hud;

  await renderer.init();
  if (disposed) {
    renderer.dispose();
    hud.dispose();
    host.dispose();
    return { dispose: () => undefined };
  }

  startSession(currentPresetId, currentSeed);

  const tickLoop = (nowMs: number): void => {
    if (disposed) return;

    const dtMs = Math.max(0.1, Math.min(100, nowMs - lastRafMs));
    lastRafMs = nowMs;
    const instantFps = 1000 / dtMs;
    fpsEma = fpsEma * 0.9 + instantFps * 0.1;

    // Coalesce rapid scrubber drags to at most 1 seek message per animation frame
    if (pendingSeekTick !== null) {
      const target = pendingSeekTick;
      pendingSeekTick = null;
      host.seek(target, true);
    }

    renderer.updateCamera(dtMs * 0.001);

    try {
      const frame = host.getFrontFrame();
      if (frame !== null) {
        const alpha = host.getInterpolationAlpha(nowMs);
        renderer.render(frame, alpha);
      } else {
        renderer.renderIdle();
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.error('Render loop error:', err);
      hud.showError(`Renderer error: ${message}`);
    }

    hud.update({
      fps: fpsEma,
      backendName: renderer.getBackendName(),
      presetId: currentPresetId,
      maxUnits: currentConfig.maxUnits,
      seed: currentSeed,
      activeTool: renderer.getTool(),
      credits: latestCredits,
      coreHp: latestCoreHp,
      coreMaxHp: latestCoreMaxHp,
      wallsBuilt: latestWallsBuilt,
      wallsDestroyed: latestWallsDestroyed,
      rootHash: latestRootHash,
      telemetry: host.getTelemetry(),
    });

    rafId = window.requestAnimationFrame(tickLoop);
  };

  rafId = window.requestAnimationFrame(tickLoop);

  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      if (rafId !== 0) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      hud.dispose();
      renderer.dispose();
      host.dispose();
      shell.remove();
    },
  };
}

const appRoot = document.getElementById('app');
let activeHandle: AppRuntimeHandle | null = null;
let mountCancelled = false;

if (appRoot !== null) {
  void mountApp(appRoot)
    .then((handle) => {
      if (mountCancelled) {
        handle.dispose();
      } else {
        activeHandle = handle;
      }
    })
    .catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      appRoot.textContent = `Failed to initialize Pylon Fall: ${message}`;
    });
}

if (import.meta.hot !== undefined) {
  import.meta.hot.dispose(() => {
    mountCancelled = true;
    activeHandle?.dispose();
    activeHandle = null;
  });
}
