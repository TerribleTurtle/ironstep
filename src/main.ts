import { WorkerHost } from './engine/runtime/workerHost.ts';
import { PixiSwarmRenderer } from './game/render/pixiRenderer.ts';
import type { PaintToolMode } from './game/render/pixiRenderer.ts';
import {
  PRESET_STANDARD,
  UNIT_KIND_BREAKER,
  UNIT_KIND_RUNNER,
  UNIT_KIND_SWARMER,
  createClearUnitsCmd,
  createPlaceBuildingCmd,
  createRemoveBuildingCmd,
  createSpawnSwarmCmd,
  getPresetConfig,
} from './game/sim/config.ts';
import type {
  PlaceableBuildingId,
  SwarmCommand,
  SwarmHudTelemetry,
  SwarmSimConfig,
  SwarmWorldDelta,
} from './game/sim/config.ts';
import { DevHud } from './ui/DevHud.ts';

const DEFAULT_SEED = 1337 as const;
const LOCAL_PLAYER_ID = 1 as const;
const INITIAL_SANDBOX_SWARM = 1000 as const;
const SANDBOX_MIX_PCT = {
  breakerPct: 15,
  runnerPct: 15,
} as const;

function buildMixedSpawnCommands(
  tick: number,
  playerId: number,
  totalCount: number,
): SwarmCommand[] {
  const breakers = Math.floor((totalCount * SANDBOX_MIX_PCT.breakerPct) / 100);
  const runners = Math.floor((totalCount * SANDBOX_MIX_PCT.runnerPct) / 100);
  const swarmers = Math.max(0, totalCount - breakers - runners);
  const cmds: SwarmCommand[] = [];
  if (swarmers > 0) {
    cmds.push(createSpawnSwarmCmd(tick, 0, playerId, swarmers, -1, -1, UNIT_KIND_SWARMER));
  }
  if (breakers > 0) {
    cmds.push(createSpawnSwarmCmd(tick, 1, playerId, breakers, -1, -1, UNIT_KIND_BREAKER));
  }
  if (runners > 0) {
    cmds.push(createSpawnSwarmCmd(tick, 2, playerId, runners, -1, -1, UNIT_KIND_RUNNER));
  }
  return cmds;
}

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
  let latestIncomePerSec = currentConfig.passiveIncomePerSec;
  let latestCoreHp = currentConfig.coreMaxHp;
  let latestCoreMaxHp = currentConfig.coreMaxHp;
  let latestPoweredBuildings = 0;
  let latestDrainingBuildings = 0;
  let latestUnpoweredBuildings = 0;
  let latestWallsBuilt = 0;
  let latestWallsDestroyed = 0;
  let latestTotalKilled = 0;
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

  const host = new WorkerHost<
    SwarmSimConfig,
    SwarmCommand,
    SwarmWorldDelta,
    SwarmHudTelemetry
  >(worker, {
    onFrame(frame) {
      latestRootHash = frame.meta.hashes.root;
      const hudData = frame.meta.hud;
      if (hudData !== undefined) {
        latestCredits = hudData.credits;
        latestIncomePerSec = hudData.incomePerSec;
        latestCoreHp = hudData.coreHp;
        latestCoreMaxHp = hudData.coreMaxHp;
        latestPoweredBuildings = hudData.poweredBuildings;
        latestDrainingBuildings = hudData.drainingBuildings;
        latestUnpoweredBuildings = hudData.unpoweredBuildings;
        latestWallsBuilt = hudData.wallsBuilt;
        latestWallsDestroyed = hudData.wallsDestroyed;
        latestTotalKilled = hudData.totalKilled;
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
    onTileAction(
      tool: PaintToolMode,
      tileX: number,
      tileY: number,
      buildingId: PlaceableBuildingId,
    ) {
      const cmd =
        tool === 'place'
          ? createPlaceBuildingCmd(0, 0, LOCAL_PLAYER_ID, tileX, tileY, buildingId)
          : createRemoveBuildingCmd(0, 0, LOCAL_PLAYER_ID, tileX, tileY);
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
    latestIncomePerSec = currentConfig.passiveIncomePerSec;
    latestCoreHp = currentConfig.coreMaxHp;
    latestCoreMaxHp = currentConfig.coreMaxHp;
    latestPoweredBuildings = 0;
    latestDrainingBuildings = 0;
    latestUnpoweredBuildings = 0;
    latestWallsBuilt = 0;
    latestWallsDestroyed = 0;
    latestTotalKilled = 0;
    latestRootHash = 0;
    pendingSeekTick = null;

    hud.showError(null);
    renderer.setSessionLimits(currentConfig.maxUnits, currentConfig.wallMaxHp);
    host.init(currentSeed, currentConfig, { clockMode: 'local', paused: false });
    host.enqueueBatch(
      buildMixedSpawnCommands(1, LOCAL_PLAYER_ID, INITIAL_SANDBOX_SWARM),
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
      host.enqueueBatch(buildMixedSpawnCommands(0, LOCAL_PLAYER_ID, count));
    },
    onClearUnits() {
      host.enqueue(createClearUnitsCmd(0, 0, LOCAL_PLAYER_ID));
    },
    onSelectTool(tool) {
      renderer.setTool(tool);
    },
    onSelectBuilding(buildingId) {
      renderer.setSelectedBuilding(buildingId);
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
      selectedBuildingId: renderer.getSelectedBuilding(),
      credits: latestCredits,
      incomePerSec: latestIncomePerSec,
      coreHp: latestCoreHp,
      coreMaxHp: latestCoreMaxHp,
      poweredBuildings: latestPoweredBuildings,
      drainingBuildings: latestDrainingBuildings,
      unpoweredBuildings: latestUnpoweredBuildings,
      wallsBuilt: latestWallsBuilt,
      wallsDestroyed: latestWallsDestroyed,
      totalKilled: latestTotalKilled,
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
