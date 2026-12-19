import { WorkerHost } from './engine/runtime/workerHost.ts';
import { PixiSwarmRenderer } from './game/render/pixiRenderer.ts';
import type { PaintToolMode } from './game/render/pixiRenderer.ts';
import {
  MATCH_CONFIG,
  MATCH_STATUS_ACTIVE,
  PRESET_STANDARD,
  UNIT_KIND_BREAKER,
  UNIT_KIND_RUNNER,
  UNIT_KIND_SWARMER,
  WAVE_PHASE_COUNT,
  createClearUnitsCmd,
  createPlaceBuildingCmd,
  createRemoveBuildingCmd,
  createSpawnSwarmCmd,
  getNextWavePhaseStartTick,
  getPresetConfig,
} from './game/sim/config.ts';
import type {
  MatchStatus,
  PlaceableBuildingId,
  SwarmCommand,
  SwarmHudTelemetry,
  SwarmSimConfig,
  SwarmWorldDelta,
} from './game/sim/config.ts';
import { DevHud } from './ui/DevHud.ts';

const APP_CONFIG = {
  defaultSeed: 1337,
  localPlayerId: 1,
  breakerMixPct: 15,
  runnerMixPct: 15,
  pctScale: 100,
  seedStepXor: 0x9e3779b9,
  seedStepMul: 1664525,
  seedStepAdd: 1013904223,
  minFrameDtMs: 0.1,
  maxFrameDtMs: 100,
  msPerSec: 1000,
  secPerMs: 0.001,
  initialFpsEma: 60,
  fpsEmaKeep: 0.9,
  fpsEmaSample: 0.1,
} as const;

function buildMixedSpawnCommands(
  tick: number,
  playerId: number,
  totalCount: number,
): SwarmCommand[] {
  const breakers = Math.floor(
    (totalCount * APP_CONFIG.breakerMixPct) / APP_CONFIG.pctScale,
  );
  const runners = Math.floor(
    (totalCount * APP_CONFIG.runnerMixPct) / APP_CONFIG.pctScale,
  );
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

function isEditableKeyTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  const tag = target.tagName;
  return (
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    target.isContentEditable
  );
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
  let currentSeed: number = APP_CONFIG.defaultSeed;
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
  let latestWave = 1;
  let latestWaveCount = WAVE_PHASE_COUNT;
  let latestMatchStatus: MatchStatus = MATCH_STATUS_ACTIVE;
  let latestMatchEndTick = 0;
  let latestMatchDurationTicks: number = MATCH_CONFIG.durationTicks;
  let latestNextWaveTick = getNextWavePhaseStartTick(0);
  let latestNextBurstTick = 0;
  let latestRootHash = 0;

  let pendingSeekTick: number | null = null;
  let pendingWorldDelta: SwarmWorldDelta | null = null;
  let rafId = 0;
  let disposed = false;
  let lastRafMs = performance.now();
  let fpsEma: number = APP_CONFIG.initialFpsEma;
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
      const incomingDelta = frame.meta.worldDelta;
      if (incomingDelta !== null) {
        if (
          pendingWorldDelta !== null &&
          pendingWorldDelta.tiles !== null &&
          incomingDelta.tiles === null
        ) {
          pendingWorldDelta = {
            ...incomingDelta,
            tiles: pendingWorldDelta.tiles,
            hasStructuralChange:
              pendingWorldDelta.hasStructuralChange ||
              incomingDelta.hasStructuralChange,
          };
        } else {
          pendingWorldDelta = incomingDelta;
        }
      }
      const hudData = frame.meta.hud;
      if (hudData !== undefined) {
        const prevStatus = latestMatchStatus;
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
        latestWave = hudData.wave;
        latestWaveCount = hudData.waveCount;
        latestMatchStatus = hudData.matchStatus;
        latestMatchEndTick = hudData.matchEndTick;
        latestMatchDurationTicks = hudData.matchDurationTicks;
        latestNextWaveTick = hudData.nextWaveTick;
        latestNextBurstTick = hudData.nextBurstTick;

        // Auto-pause cleanly on live transition into Victory or Defeat
        if (
          prevStatus === MATCH_STATUS_ACTIVE &&
          hudData.matchStatus !== MATCH_STATUS_ACTIVE
        ) {
          host.setPaused(true);
        }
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
      if (hudRef?.isMatchDialogOpen() === true) {
        return;
      }
      const cmd =
        tool === 'place'
          ? createPlaceBuildingCmd(
              0,
              0,
              APP_CONFIG.localPlayerId,
              tileX,
              tileY,
              buildingId,
            )
          : createRemoveBuildingCmd(0, 0, APP_CONFIG.localPlayerId, tileX, tileY);
      host.enqueue(cmd);
    },
    onTogglePause() {
      if (hudRef?.isMatchDialogOpen() === true) {
        return;
      }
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
    latestWave = 1;
    latestWaveCount = WAVE_PHASE_COUNT;
    latestMatchStatus = MATCH_STATUS_ACTIVE;
    latestMatchEndTick = 0;
    latestMatchDurationTicks = MATCH_CONFIG.durationTicks;
    latestNextWaveTick = getNextWavePhaseStartTick(0);
    latestNextBurstTick = 0;
    latestRootHash = 0;
    pendingSeekTick = null;
    pendingWorldDelta = null;

    hud.showError(null);
    hud.resetMatchOverlay();
    renderer.setSessionLimits(currentConfig.maxUnits, currentConfig.wallMaxHp);
    host.init(currentSeed, currentConfig, { clockMode: 'local', paused: false });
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
      const nextSeed =
        (Math.imul(
          currentSeed ^ APP_CONFIG.seedStepXor,
          APP_CONFIG.seedStepMul,
        ) +
          APP_CONFIG.seedStepAdd) >>>
        0;
      startSession(currentPresetId, nextSeed || 1);
    },
    onRestartMatch() {
      startSession(currentPresetId, currentSeed);
    },
    onRewindRetry(targetTick) {
      pendingSeekTick = null;
      host.branch(targetTick, false);
    },
    onSpawnUnits(count) {
      host.enqueueBatch(buildMixedSpawnCommands(0, APP_CONFIG.localPlayerId, count));
    },
    onClearUnits() {
      host.enqueue(createClearUnitsCmd(0, 0, APP_CONFIG.localPlayerId));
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

  const onWindowKeyDown = (event: KeyboardEvent): void => {
    if (
      event.code === 'Backquote' &&
      !event.repeat &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      !isEditableKeyTarget(event.target) &&
      !hud.isMatchDialogOpen()
    ) {
      event.preventDefault();
      hud.toggleDevDrawer();
    }
  };
  window.addEventListener('keydown', onWindowKeyDown);

  await renderer.init();
  if (disposed) {
    window.removeEventListener('keydown', onWindowKeyDown);
    renderer.dispose();
    hud.dispose();
    host.dispose();
    return { dispose: () => undefined };
  }

  startSession(currentPresetId, currentSeed);

  const tickLoop = (nowMs: number): void => {
    if (disposed) return;

    const dtMs = Math.max(
      APP_CONFIG.minFrameDtMs,
      Math.min(APP_CONFIG.maxFrameDtMs, nowMs - lastRafMs),
    );
    lastRafMs = nowMs;
    const instantFps = APP_CONFIG.msPerSec / dtMs;
    fpsEma =
      fpsEma * APP_CONFIG.fpsEmaKeep + instantFps * APP_CONFIG.fpsEmaSample;

    // Coalesce rapid scrubber drags to at most 1 seek message per animation frame
    if (pendingSeekTick !== null) {
      const target = pendingSeekTick;
      pendingSeekTick = null;
      host.seek(target, true);
    }

    renderer.updateCamera(dtMs * APP_CONFIG.secPerMs);

    try {
      const frame = host.getFrontFrame();
      if (frame !== null) {
        const alpha = host.getInterpolationAlpha(nowMs);
        const queuedDelta = pendingWorldDelta;
        pendingWorldDelta = null;
        if (queuedDelta !== null && frame.meta.worldDelta !== queuedDelta) {
          renderer.render(
            {
              unitBuf: frame.unitBuf,
              meta: {
                ...frame.meta,
                worldDelta: queuedDelta,
              },
            },
            alpha,
          );
        } else {
          renderer.render(frame, alpha);
        }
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
      wave: latestWave,
      waveCount: latestWaveCount,
      matchStatus: latestMatchStatus,
      matchEndTick: latestMatchEndTick,
      matchDurationTicks: latestMatchDurationTicks,
      nextWaveTick: latestNextWaveTick,
      nextBurstTick: latestNextBurstTick,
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
      window.removeEventListener('keydown', onWindowKeyDown);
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
