import { WorkerHost } from './engine/runtime/workerHost.ts';
import { AUDIO_ENGINE_CONFIG } from './game/audio/sfxConfig.ts';
import { SoundEngine } from './game/audio/soundEngine.ts';
import { PixiSwarmRenderer } from './game/render/pixiRenderer.ts';
import type { PaintToolMode } from './game/render/pixiRenderer.ts';
import {
  MATCH_STATUS_ACTIVE,
  PRESET_STANDARD,
  UNIT_KIND_BREAKER,
  UNIT_KIND_RUNNER,
  UNIT_KIND_SWARMER,
  coalesceWorldDelta,
  createClearUnitsCmd,
  createInitialHudTelemetry,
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

interface PfAudioProbe {
  readonly triggerProbeCue: () => boolean;
  readonly samplePeak: () => number;
  readonly isMuted: () => boolean;
  readonly getState: () => string;
}

declare global {
  interface Window {
    __pfAudioProbe?: PfAudioProbe;
  }
}

function readPersistedShakeEnabled(): boolean {
  try {
    return window.localStorage.getItem(AUDIO_ENGINE_CONFIG.shakeStorageKey) !== '0';
  } catch {
    return true;
  }
}

function writePersistedShakeEnabled(enabled: boolean): void {
  try {
    window.localStorage.setItem(
      AUDIO_ENGINE_CONFIG.shakeStorageKey,
      enabled ? '1' : '0',
    );
  } catch {
    // Ignore restricted storage cleanly
  }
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

  let latestHud: SwarmHudTelemetry = createInitialHudTelemetry(currentConfig);
  let latestRootHash = 0;

  let pendingSeekTick: number | null = null;
  let pendingWorldDelta: SwarmWorldDelta | null = null;
  let rafId = 0;
  let disposed = false;
  let lastRafMs = performance.now();
  let fpsEma: number = APP_CONFIG.initialFpsEma;
  let hudRef: DevHud | null = null;
  let shakeEnabled = readPersistedShakeEnabled();

  const soundEngine = new SoundEngine();
  window.__pfAudioProbe = {
    triggerProbeCue: () => soundEngine.play('core_hit'),
    samplePeak: () => soundEngine.sampleOutputPeak(),
    isMuted: () => soundEngine.isMuted(),
    getState: () => soundEngine.getBackendState(),
  };

  const onFirstUserGesture = (): void => {
    soundEngine.unlock();
  };
  window.addEventListener('pointerdown', onFirstUserGesture, { capture: true });
  window.addEventListener('keydown', onFirstUserGesture, { capture: true });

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
        pendingWorldDelta = coalesceWorldDelta(pendingWorldDelta, incomingDelta);
      }
      const hudData = frame.meta.hud;
      if (hudData !== undefined) {
        const prevStatus = latestHud.matchStatus;
        latestHud = hudData;

        // Auto-pause cleanly on live transition into Victory or Defeat
        if (
          prevStatus === MATCH_STATUS_ACTIVE &&
          hudData.matchStatus !== MATCH_STATUS_ACTIVE
        ) {
          host.setPaused(true);
        }
      }
      soundEngine.processSimFrame(
        frame.meta.tick,
        frame.meta.fxEvents,
        hudData?.nextBurstIndex ?? -1,
        hudData?.matchStatus ?? MATCH_STATUS_ACTIVE,
      );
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
      soundEngine.play(tool === 'place' ? 'place' : 'erase');
    },
    onTogglePause() {
      if (hudRef?.isMatchDialogOpen() === true) {
        return;
      }
      const paused = host.getTelemetry()?.paused ?? false;
      host.setPaused(!paused);
    },
    onPlacementFeedback(feedback) {
      hudRef?.setPlacementFeedback(feedback);
    },
    onPlacementRejected() {
      soundEngine.play('invalid');
    },
    onRelaySevered() {
      hudRef?.triggerRelaySeveredAlert();
    },
  });
  renderer.setShakeEnabled(shakeEnabled);

  const computeNextSeed = (): number => {
    const nextSeed =
      (Math.imul(
        currentSeed ^ APP_CONFIG.seedStepXor,
        APP_CONFIG.seedStepMul,
      ) +
        APP_CONFIG.seedStepAdd) >>>
      0;
    return nextSeed || 1;
  };

  const startSession = (presetId: number, seed: number): void => {
    currentPresetId = presetId;
    currentSeed = seed >>> 0;
    currentConfig = getPresetConfig(presetId);

    latestHud = createInitialHudTelemetry(currentConfig);
    latestRootHash = 0;
    pendingSeekTick = null;
    pendingWorldDelta = null;

    soundEngine.resetSession();
    hud.showError(null);
    hud.setPlacementFeedback(null);
    hud.resetMatchOverlay();
    renderer.setSessionConfig(currentConfig);
    host.init(currentSeed, currentConfig, { clockMode: 'local', paused: false });
  };

  const hud = new DevHud(shell, {
    onTogglePause() {
      const paused = host.getTelemetry()?.paused ?? false;
      host.setPaused(!paused);
    },
    onToggleMute() {
      soundEngine.unlock();
      soundEngine.toggleMute();
    },
    onToggleShake() {
      shakeEnabled = !shakeEnabled;
      writePersistedShakeEnabled(shakeEnabled);
      renderer.setShakeEnabled(shakeEnabled);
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
      startSession(currentPresetId, computeNextSeed());
    },
    onRestartMatch() {
      startSession(currentPresetId, currentSeed);
    },
    onNewSeedMatch() {
      startSession(currentPresetId, computeNextSeed());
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
      event.repeat ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey ||
      isEditableKeyTarget(event.target)
    ) {
      return;
    }
    if (event.code === 'KeyM') {
      event.preventDefault();
      soundEngine.unlock();
      soundEngine.toggleMute();
      return;
    }
    if (event.code === 'Backquote' && !hud.isMatchDialogOpen()) {
      event.preventDefault();
      hud.toggleDevDrawer();
    }
  };
  window.addEventListener('keydown', onWindowKeyDown);

  await renderer.init();
  if (disposed) {
    window.removeEventListener('keydown', onWindowKeyDown);
    window.removeEventListener('pointerdown', onFirstUserGesture, { capture: true });
    window.removeEventListener('keydown', onFirstUserGesture, { capture: true });
    delete window.__pfAudioProbe;
    soundEngine.dispose();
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
      credits: latestHud.credits,
      incomePerSec: latestHud.incomePerSec,
      coreHp: latestHud.coreHp,
      coreMaxHp: latestHud.coreMaxHp,
      poweredBuildings: latestHud.poweredBuildings,
      drainingBuildings: latestHud.drainingBuildings,
      unpoweredBuildings: latestHud.unpoweredBuildings,
      buildingsDestroyed: latestHud.buildingsDestroyed,
      wallsBuilt: latestHud.wallsBuilt,
      wallsDestroyed: latestHud.wallsDestroyed,
      peakIncomePerSec: latestHud.peakIncomePerSec,
      coreDamageTaken: latestHud.coreDamageTaken,
      pylonsLost: latestHud.pylonsLost,
      totalKilled: latestHud.totalKilled,
      wave: latestHud.wave,
      waveCount: latestHud.waveCount,
      matchStatus: latestHud.matchStatus,
      matchEndTick: latestHud.matchEndTick,
      matchDurationTicks: latestHud.matchDurationTicks,
      nextWaveTick: latestHud.nextWaveTick,
      nextBurstTick: latestHud.nextBurstTick,
      nextBurstIndex: latestHud.nextBurstIndex,
      muted: soundEngine.isMuted(),
      shakeEnabled,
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
      window.removeEventListener('pointerdown', onFirstUserGesture, { capture: true });
      window.removeEventListener('keydown', onFirstUserGesture, { capture: true });
      delete window.__pfAudioProbe;
      if (rafId !== 0) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      soundEngine.dispose();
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
