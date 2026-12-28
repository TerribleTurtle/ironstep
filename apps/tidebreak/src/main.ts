import { lz4CompressBlock } from '@terribleturtles/ironstep/protocol';
import { PresentationDriver, WorkerHost } from '@terribleturtles/ironstep/runtime';
import type { WorkerTelemetry } from '@terribleturtles/ironstep/runtime';
import type { StateDigest } from '@terribleturtles/ironstep/sim';
import workerEntryUrl from './game/worker.ts?worker&url';
import { TidebreakSoundEngine } from './game/audio/soundEngine.ts';
import type { TidebreakSfxCueId } from './game/audio/sfxConfig.ts';
import { parseTidebreakNetworkProfileId } from './game/net/impairment.ts';
import type {
  CatchupTransferMetrics,
  TidebreakNetworkProfileId,
} from './game/net/impairment.ts';
import { TidebreakRoomClient } from './game/net/tidebreakRoomClient.ts';
import type { TidebreakRoomState } from './game/net/tidebreakRoomClient.ts';
import { PixiTidebreakRenderer } from './game/render/tidebreakRenderer.ts';
import {
  CMD_DROP_BOMB,
  CMD_DROP_LURE,
  CMD_ERASE_WALL,
  CMD_PAINT_WALL,
  CMD_PLACE_SPAWNER,
  CMD_PLACE_TURRET,
  CMD_SET_BEACON,
  DEFAULT_COOP_PLAYERS,
  DEFAULT_GRID_SIZE,
  DEFAULT_UNIT_CAP,
  MATCH_ACTIVE,
  MAX_UNIT_CAP,
  MIN_UNIT_CAP,
  TIDEBREAK_TICK_HZ,
  TIDEBREAK_TUNING,
  createDefaultTidebreakConfig,
} from './game/sim/config.ts';
import type {
  TidebreakCommand,
  TidebreakConfig,
  TidebreakHudState,
  TidebreakQueryReq,
  TidebreakQueryRes,
  TidebreakWorldDelta,
} from './game/sim/config.ts';
import { BreakingPointHud } from './ui/breakingPointHud.ts';
import type { TidebreakTool } from './ui/breakingPointHud.ts';

type TidebreakHost = WorkerHost<
  TidebreakConfig,
  TidebreakCommand,
  TidebreakWorldDelta,
  TidebreakHudState,
  TidebreakQueryReq,
  TidebreakQueryRes
>;

export interface TidebreakDebugSnapshot {
  readonly mode: 'solo' | 'coop';
  readonly requestedEngine: 'wasm' | 'js';
  readonly runtimeEngine: 'wasm' | 'js' | null;
  readonly tick: number;
  readonly totalUnits: number;
  readonly visibleUnits: number;
  readonly wallCount: number;
  readonly beaconX: number;
  readonly beaconY: number;
  readonly coreHp: number;
  readonly hivesAlive: number;
  readonly paused: boolean;
  readonly muted: boolean;
  readonly audioPeak: number;
  readonly renderedFrame: boolean;
  readonly digest: StateDigest | null;
  readonly room: {
    readonly phase: TidebreakRoomState['phase'];
    readonly roomId: string | null;
    readonly slot: number;
    readonly connectedPlayerCount: number;
    readonly serverTick: number;
    readonly appliedTick: number;
    readonly hydratedSnapshotTick: number | null;
    readonly desyncAlert: TidebreakRoomState['desyncAlert'];
    readonly lastError: string | null;
  } | null;
  readonly catchup: CatchupTransferMetrics | null;
  readonly networkProfile: TidebreakNetworkProfileId;
  readonly lz4Enabled: boolean;
}

export interface TidebreakDebugHandle {
  readonly getSnapshot: () => TidebreakDebugSnapshot;
  readonly joinCoop: (roomId: string) => Promise<TidebreakRoomState>;
  readonly leaveCoop: () => void;
  readonly sendAction: (
    tool: TidebreakTool,
    tileX: number,
    tileY: number,
    radius?: number,
  ) => void;
  readonly setPaused: (paused: boolean) => void;
  readonly setNetworkProfile: (profileId: TidebreakNetworkProfileId) => void;
  readonly uploadSnapshotNow: () => Promise<boolean>;
  readonly unlockAudio: () => boolean;
  readonly setMuted: (muted: boolean) => void;
  readonly playCue: (cueId: TidebreakSfxCueId) => boolean;
  readonly getAudioPeak: () => number;
}

declare global {
  interface Window {
    __TIDEBREAK__?: TidebreakDebugHandle;
  }
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

function parseIntParam(
  params: URLSearchParams,
  key: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = params.get(key);
  if (raw === null) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isInteger(parsed) && parsed >= min && parsed <= max
    ? parsed
    : fallback;
}

function toolToCommandKind(tool: TidebreakTool): number {
  switch (tool) {
    case 'wall':
      return CMD_PAINT_WALL;
    case 'erase':
      return CMD_ERASE_WALL;
    case 'beacon':
      return CMD_SET_BEACON;
    case 'spawner':
      return CMD_PLACE_SPAWNER;
    case 'turret':
      return CMD_PLACE_TURRET;
    case 'bomb':
      return CMD_DROP_BOMB;
    case 'lure':
      return CMD_DROP_LURE;
  }
}

function mountTidebreak(): void {
  const appEl = document.getElementById('app');
  if (appEl === null) return;

  const urlParams = new URLSearchParams(window.location.search);
  const initialEngine: 'wasm' | 'js' =
    urlParams.get('engine') === 'js' ? 'js' : 'wasm';
  const initialUnitCap = parseIntParam(
    urlParams,
    'units',
    DEFAULT_UNIT_CAP,
    MIN_UNIT_CAP,
    MAX_UNIT_CAP,
  );
  const initialSeed = parseIntParam(
    urlParams,
    'seed',
    0x20261226,
    1,
    0x7fffffff,
  );
  const initialLz4 = urlParams.get('lz4') !== '0';
  const initialProfile = parseTidebreakNetworkProfileId(urlParams.get('net'));
  const initialRoomParam = urlParams.get('room')?.trim() ?? '';
  const initialCoop =
    urlParams.get('mode') === 'coop' || initialRoomParam.length > 0;
  const initialDisplayName = urlParams.get('name')?.trim() || undefined;

  const canvasHost = document.createElement('div');
  canvasHost.className = 'tb-canvas-host';
  appEl.appendChild(canvasHost);
  const renderer = new PixiTidebreakRenderer(canvasHost);
  const soundEngine = new TidebreakSoundEngine();
  const listenersAc = new AbortController();
  const listenerOpts = { signal: listenersAc.signal };

  let selectedTool: TidebreakTool = 'wall';
  let brushRadius = 3;
  let activeUnitCap = initialUnitCap;
  let activeEngine: 'wasm' | 'js' = initialEngine;
  let lz4Enabled = initialLz4;
  let networkProfile: TidebreakNetworkProfileId = initialProfile;
  let activeMode: 'solo' | 'coop' = 'solo';
  let activeRoomId = initialRoomParam || 'tide-coop-1';
  let paused = false;
  let matchSeed = initialSeed >>> 0;
  let seq = 0;
  let lastHud: TidebreakHudState | null = null;
  let lastTelemetry: WorkerTelemetry | null = null;
  let lastDigest: StateDigest | null = null;
  let lastFps = 60;
  let host: TidebreakHost | null = null;
  let roomClient: TidebreakRoomClient | null = null;
  let driver: PresentationDriver<TidebreakWorldDelta, TidebreakHudState> | null =
    null;
  let lastVpSyncMs = 0;
  let lastHudUpdateMs = 0;
  let hasProbedOnce = false;
  let probeInFlight = false;
  let sessionEpoch = 0;

  const keys = new Set<string>();
  let painting = false;
  let panning = false;
  let panX = 0;
  let panY = 0;
  let lastPaintTileX = -1;
  let lastPaintTileY = -1;

  const toolColor = (t: TidebreakTool): number =>
    t === 'erase'
      ? 0xf43f5e
      : t === 'beacon'
        ? 0x22d3ee
        : t === 'turret'
          ? 0xf59e0b
          : t === 'bomb'
            ? 0xf97316
            : t === 'lure'
              ? 0x34d399
              : 0x38bdf8;

  const toolHoverRadius = (t: TidebreakTool): number =>
    t === 'wall' || t === 'erase'
      ? brushRadius
      : t === 'beacon'
        ? TIDEBREAK_TUNING.beaconOrbitRadiusTiles
        : t === 'turret'
          ? 24
          : t === 'bomb'
            ? TIDEBREAK_TUNING.bombKillRadiusTiles
            : t === 'lure'
              ? TIDEBREAK_TUNING.lureRangeTiles
              : 3;

  const enqueueAt = (
    tool: TidebreakTool,
    tileX: number,
    tileY: number,
    radius: number = brushRadius,
  ): void => {
    const kind = toolToCommandKind(tool);
    if (activeMode === 'coop' && roomClient !== null) {
      roomClient.sendCommand(kind, tileX, tileY, radius);
      return;
    }
    if (host === null) return;
    seq = (seq + 1) >>> 0;
    host.enqueue({
      tick: (lastHud?.tick ?? 0) + 1,
      seq,
      playerId: 1,
      kind,
      argA: tileX,
      argB: tileY,
      argC: radius,
    });
  };

  const syncViewport = (force = false): void => {
    if (host === null || host.isDisposed()) return;
    const now = performance.now();
    if (!force && now - lastVpSyncMs < 80) return;
    lastVpSyncMs = now;
    void host
      .query({ type: 'setViewport', viewport: renderer.getViewportRectQ10() })
      .catch(() => {});
  };

  const runProbe = (): void => {
    if (host === null || host.isDisposed() || probeInFlight) return;
    probeInFlight = true;
    hasProbedOnce = true;
    void host
      .exportState()
      .then((exp) => {
        const t0 = performance.now();
        const compressed = lz4CompressBlock(exp.snapshot);
        hud.setProbeStats({
          rawBytes: exp.snapshot.byteLength,
          lz4Bytes: compressed.byteLength,
          lz4Ms: Math.max(0, performance.now() - t0),
        });
        if (lastHud !== null) {
          lastHudUpdateMs = performance.now();
          hud.update(lastHud, lastTelemetry, lastFps, lastDigest?.root ?? 0);
        }
      })
      .catch(() => {})
      .finally(() => {
        probeInFlight = false;
      });
  };

  const teardownSession = (): void => {
    sessionEpoch += 1;
    driver?.dispose();
    driver = null;
    roomClient?.dispose();
    roomClient = null;
    host?.dispose();
    host = null;
    soundEngine.resetSession();
    paused = false;
    lastHud = null;
    lastTelemetry = null;
    lastDigest = null;
    lastHudUpdateMs = 0;
    hasProbedOnce = false;
    hud.setPaused(false);
    hud.setProbeStats(null);
    hud.setCoopState(null, null);
  };

  const createHostAndDriver = (
    engine: 'wasm' | 'js',
    epoch: number,
  ): TidebreakHost => {
    const workerUrl = new URL(workerEntryUrl, window.location.href);
    workerUrl.searchParams.set('engine', engine);
    const nextHost: TidebreakHost = new WorkerHost(
      new Worker(workerUrl, { type: 'module' }),
      {
        tickHz: TIDEBREAK_TICK_HZ,
        onFrame: (frame, telemetry, frameKind) => {
          if (epoch !== sessionEpoch) return;
          lastTelemetry = telemetry;
          lastDigest = frame.meta.hashes;
          const nextHud = frame.meta.hud;
          if (nextHud !== undefined) {
            lastHud = nextHud;
            if (frameKind === 'live') {
              const audioRes = soundEngine.processSimFrame(
                nextHud,
                frame.meta.fxEvents,
              );
              if (audioRes.traumaPulse > 0) {
                renderer.addTrauma(audioRes.traumaPulse);
              }
              if (audioRes.coreBreached) {
                hud.flashCoreBreach();
              }
            } else {
              soundEngine.syncWatermark(nextHud);
            }
          }
          roomClient?.notifySimFrame(
            telemetry.sessionId,
            frame.meta.tick,
            frame.meta.branchId,
            frame.meta.hashes,
            nextHud?.matchStatus ?? MATCH_ACTIVE,
          );
        },
        onConfirmedTick: (ev) => {
          if (epoch !== sessionEpoch) return;
          roomClient?.notifyConfirmedTick(
            ev.sessionId,
            ev.tick,
            ev.branchId,
            ev.hashes,
            ev.hud?.matchStatus ?? MATCH_ACTIVE,
          );
        },
        onStatus: (t) => {
          if (epoch !== sessionEpoch) return;
          lastTelemetry = t;
        },
        onError: (msg) => {
          if (epoch !== sessionEpoch) return;
          roomClient?.notifySimError(msg);
        },
      },
    );
    host = nextHost;

    const nextDriver = new PresentationDriver<
      TidebreakWorldDelta,
      TidebreakHudState
    >({
      source: nextHost,
      onRender: (frame, alpha) => renderer.render(frame, alpha),
      onAfterRender: (info) => {
        if (epoch !== sessionEpoch) return;
        lastFps = info.fps;
        const speed = (info.dtMs / 16.67) * 14;
        let dx = 0;
        let dy = 0;
        if (keys.has('KeyA') || keys.has('ArrowLeft')) dx += speed;
        if (keys.has('KeyD') || keys.has('ArrowRight')) dx -= speed;
        if (keys.has('KeyW') || keys.has('ArrowUp')) dy += speed;
        if (keys.has('KeyS') || keys.has('ArrowDown')) dy -= speed;
        if (dx !== 0 || dy !== 0) {
          renderer.panByScreenDelta(dx, dy);
          syncViewport(false);
        }
        if (lastHud !== null) {
          const now = performance.now();
          if (
            lastHud.matchStatus !== MATCH_ACTIVE ||
            now - lastHudUpdateMs >= 160
          ) {
            lastHudUpdateMs = now;
            hud.update(lastHud, lastTelemetry, info.fps, lastDigest?.root ?? 0);
          }
        }
        if (
          activeMode === 'solo' &&
          !hasProbedOnce &&
          lastHud !== null &&
          lastHud.tick >= 10
        ) {
          runProbe();
        }
      },
    });
    driver = nextDriver;
    nextDriver.start();
    return nextHost;
  };

  const startSoloSession = (
    engine: 'wasm' | 'js',
    unitCap: number,
    seed: number,
    preserveCoopError = false,
  ): void => {
    teardownSession();
    if (!preserveCoopError) hud.setCoopError(null);
    activeMode = 'solo';
    activeEngine = engine;
    activeUnitCap = unitCap;
    matchSeed = seed >>> 0;
    const epoch = sessionEpoch;
    const nextHost = createHostAndDriver(engine, epoch);
    nextHost.init(
      matchSeed,
      createDefaultTidebreakConfig(unitCap, DEFAULT_GRID_SIZE),
      { clockMode: 'local', paused: false },
    );
    syncViewport(true);
  };

  const startCoopSession = async (
    roomId: string,
    engine: 'wasm' | 'js' = activeEngine,
    unitCap: number = activeUnitCap,
  ): Promise<TidebreakRoomState> => {
    teardownSession();
    hud.setCoopError(null);
    activeMode = 'coop';
    activeEngine = engine;
    activeUnitCap = unitCap;
    activeRoomId = roomId;
    const epoch = sessionEpoch;
    const nextHost = createHostAndDriver(engine, epoch);

    const client = new TidebreakRoomClient(nextHost, {
      lz4Enabled,
      networkProfile,
      onStateChange: (state) => {
        if (epoch !== sessionEpoch) return;
        paused = state.paused;
        hud.setPaused(paused);
        hud.setCoopState(state, client.getLastCatchupMetrics());
      },
      onSessionConfig: (_seed, cfg) => {
        if (epoch !== sessionEpoch) return;
        activeUnitCap = cfg.maxUnits;
        hud.setConfigControls({ unitCap: cfg.maxUnits });
        syncViewport(true);
      },
      onCatchupMeasured: (metrics) => {
        if (epoch !== sessionEpoch) return;
        hud.setCoopState(client.getState(), metrics);
      },
      onError: () => {
        if (epoch !== sessionEpoch) return;
        hud.setCoopState(client.getState(), client.getLastCatchupMetrics());
      },
    });
    roomClient = client;
    hud.setCoopState(client.getState(), null);
    syncViewport(true);

    try {
      const state = await client.connect(roomId, {
        seed: matchSeed,
        playerCount: DEFAULT_COOP_PLAYERS,
        gridSize: DEFAULT_GRID_SIZE,
        maxUnits: unitCap,
        initialUnits: unitCap,
        tickHz: TIDEBREAK_TICK_HZ,
        ...(initialDisplayName !== undefined
          ? { displayName: initialDisplayName }
          : {}),
      });
      if (epoch === sessionEpoch) {
        hud.setCoopState(state, client.getLastCatchupMetrics());
        syncViewport(true);
      }
      return state;
    } catch (err: unknown) {
      if (epoch === sessionEpoch) {
        const msg = err instanceof Error ? err.message : String(err);
        startSoloSession(engine, unitCap, matchSeed, true);
        hud.setCoopError(msg);
      }
      throw err;
    }
  };

  const setPausedState = (nextPaused: boolean): void => {
    if (activeMode === 'coop' && roomClient !== null) {
      roomClient.sendPause(nextPaused);
      return;
    }
    paused = nextPaused;
    host?.setPaused(paused);
    hud.setPaused(paused);
  };

  const hud = new BreakingPointHud(appEl, {
    onSelectTool: (t) => {
      selectedTool = t;
      hud.setTool(t);
    },
    onChangeBrush: (r) => {
      brushRadius = r;
    },
    onSelectUnitCap: (cap) => {
      if (activeMode === 'coop') {
        void startCoopSession(activeRoomId, activeEngine, cap).catch(() => {});
      } else {
        startSoloSession(activeEngine, cap, matchSeed);
      }
    },
    onSelectEngine: (eng) => {
      if (activeMode === 'coop') {
        void startCoopSession(activeRoomId, eng, activeUnitCap).catch(() => {});
      } else {
        startSoloSession(eng, activeUnitCap, matchSeed);
      }
    },
    onToggleLz4: (enabled) => {
      lz4Enabled = enabled;
      if (activeMode === 'coop') {
        void startCoopSession(activeRoomId, activeEngine, activeUnitCap).catch(
          () => {},
        );
      } else if (lastHud !== null) {
        hud.update(lastHud, lastTelemetry, lastFps, lastDigest?.root ?? 0);
      }
    },
    onProbeSnapshot: runProbe,
    onTogglePause: () => setPausedState(!paused),
    onToggleMute: () => {
      soundEngine.unlock();
      hud.setMuted(soundEngine.toggleMute());
    },
    onRestart: () => {
      if (activeMode === 'coop') {
        void startCoopSession(activeRoomId, activeEngine, activeUnitCap).catch(
          () => {},
        );
      } else {
        startSoloSession(activeEngine, activeUnitCap, (matchSeed + 1) >>> 0);
      }
    },
    onFitCamera: () => {
      renderer.fitWholeArena();
      syncViewport(true);
    },
    onJoinCoop: (roomId) => {
      void startCoopSession(roomId, activeEngine, activeUnitCap).catch(() => {});
    },
    onLeaveCoop: () => {
      startSoloSession(activeEngine, activeUnitCap, matchSeed);
    },
    onSelectNetworkProfile: (profileId) => {
      networkProfile = profileId;
      roomClient?.setNetworkProfile(profileId);
    },
  });

  hud.setConfigControls({
    unitCap: activeUnitCap,
    engine: activeEngine,
    lz4Enabled,
    roomId: activeRoomId,
    networkProfile,
  });
  hud.setMuted(soundEngine.isMuted());

  canvasHost.addEventListener(
    'contextmenu',
    (e) => e.preventDefault(),
    listenerOpts,
  );
  canvasHost.addEventListener(
    'pointerdown',
    (e) => {
      soundEngine.unlock();
      const rect = canvasHost.getBoundingClientRect();
      if (e.button === 1 || (e.button === 0 && e.shiftKey)) {
        panning = true;
        panX = e.clientX;
        panY = e.clientY;
        return;
      }
      const { tileX, tileY } = renderer.screenToTile(
        e.clientX - rect.left,
        e.clientY - rect.top,
      );
      if (e.button === 2) {
        enqueueAt('beacon', tileX, tileY);
      } else if (e.button === 0) {
        painting = selectedTool === 'wall' || selectedTool === 'erase';
        lastPaintTileX = tileX;
        lastPaintTileY = tileY;
        enqueueAt(selectedTool, tileX, tileY);
      }
    },
    listenerOpts,
  );
  window.addEventListener(
    'pointermove',
    (e) => {
      const rect = canvasHost.getBoundingClientRect();
      if (panning) {
        renderer.panByScreenDelta(e.clientX - panX, e.clientY - panY);
        panX = e.clientX;
        panY = e.clientY;
        syncViewport(false);
        return;
      }
      const { tileX, tileY } = renderer.screenToTile(
        e.clientX - rect.left,
        e.clientY - rect.top,
      );
      renderer.setBrushHover(
        tileX,
        tileY,
        toolHoverRadius(selectedTool),
        toolColor(selectedTool),
      );
      if (painting && (tileX !== lastPaintTileX || tileY !== lastPaintTileY)) {
        const dx = tileX - lastPaintTileX;
        const dy = tileY - lastPaintTileY;
        const dist = Math.hypot(dx, dy);
        const stepSize = Math.max(1, brushRadius * 0.75);
        const steps = Math.min(24, Math.max(1, Math.ceil(dist / stepSize)));
        for (let s = 1; s <= steps; s += 1) {
          const ix = Math.round(lastPaintTileX + (dx * s) / steps);
          const iy = Math.round(lastPaintTileY + (dy * s) / steps);
          enqueueAt(selectedTool, ix, iy);
        }
        lastPaintTileX = tileX;
        lastPaintTileY = tileY;
      }
    },
    listenerOpts,
  );
  window.addEventListener(
    'pointerup',
    () => {
      painting = false;
      panning = false;
    },
    listenerOpts,
  );
  canvasHost.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      const rect = canvasHost.getBoundingClientRect();
      renderer.zoomAtScreenPoint(
        e.deltaY < 0 ? 1.15 : 1 / 1.15,
        e.clientX - rect.left,
        e.clientY - rect.top,
      );
      syncViewport(false);
    },
    { passive: false, signal: listenersAc.signal },
  );
  window.addEventListener(
    'keydown',
    (e) => {
      if (isEditableElement(e.target)) return;
      soundEngine.unlock();
      keys.add(e.code);
      const toolMap: Record<string, TidebreakTool> = {
        Digit1: 'wall',
        Digit2: 'erase',
        Digit3: 'beacon',
        Digit4: 'spawner',
        Digit5: 'turret',
        Digit6: 'bomb',
        Digit7: 'lure',
      };
      const mapped = toolMap[e.code];
      if (mapped !== undefined) {
        selectedTool = mapped;
        hud.setTool(mapped);
      } else if (e.code === 'Space') {
        e.preventDefault();
        setPausedState(!paused);
      } else if (e.code === 'KeyM') {
        hud.setMuted(soundEngine.toggleMute());
      } else if (e.code === 'KeyR') {
        if (activeMode === 'coop') {
          void startCoopSession(activeRoomId, activeEngine, activeUnitCap).catch(
            () => {},
          );
        } else {
          startSoloSession(activeEngine, activeUnitCap, (matchSeed + 1) >>> 0);
        }
      } else if (e.code === 'KeyH') {
        hud.toggleDrawer();
      }
    },
    listenerOpts,
  );
  window.addEventListener(
    'keyup',
    (e) => {
      keys.delete(e.code);
    },
    listenerOpts,
  );

  window.__TIDEBREAK__ = {
    getSnapshot: (): TidebreakDebugSnapshot => {
      const rs = roomClient?.getState() ?? null;
      return {
        mode: activeMode,
        requestedEngine: activeEngine,
        runtimeEngine: lastHud?.runtimeEngine ?? null,
        tick: lastHud?.tick ?? 0,
        totalUnits: lastHud?.totalUnits ?? 0,
        visibleUnits: lastHud?.visibleUnits ?? 0,
        wallCount: lastHud?.wallCount ?? 0,
        beaconX: lastHud?.beaconX ?? 0,
        beaconY: lastHud?.beaconY ?? 0,
        coreHp: lastHud?.coreHp ?? 0,
        hivesAlive: lastHud?.hivesAlive ?? 0,
        paused,
        muted: soundEngine.isMuted(),
        audioPeak: soundEngine.sampleOutputPeak(),
        renderedFrame: renderer.hasRenderedFrame(),
        digest: lastDigest,
        room:
          rs === null
            ? null
            : {
                phase: rs.phase,
                roomId: rs.roomId,
                slot: rs.slot,
                connectedPlayerCount: rs.connectedPlayerCount,
                serverTick: rs.serverTick,
                appliedTick: rs.appliedTick,
                hydratedSnapshotTick: rs.hydratedSnapshotTick,
                desyncAlert: rs.desyncAlert,
                lastError: rs.lastError,
              },
        catchup: roomClient?.getLastCatchupMetrics() ?? null,
        networkProfile,
        lz4Enabled,
      };
    },
    joinCoop: (roomId) => startCoopSession(roomId, activeEngine, activeUnitCap),
    leaveCoop: () => startSoloSession(activeEngine, activeUnitCap, matchSeed),
    sendAction: (tool, tileX, tileY, radius) =>
      enqueueAt(tool, tileX, tileY, radius ?? brushRadius),
    setPaused: (p) => setPausedState(p),
    setNetworkProfile: (profileId) => {
      networkProfile = profileId;
      hud.setConfigControls({ networkProfile: profileId });
      roomClient?.setNetworkProfile(profileId);
    },
    uploadSnapshotNow: async () =>
      roomClient !== null ? roomClient.uploadSnapshotNow() : false,
    unlockAudio: () => soundEngine.unlock(),
    setMuted: (muted) => {
      soundEngine.setMuted(muted);
      hud.setMuted(soundEngine.isMuted());
    },
    playCue: (cueId) => soundEngine.play(cueId),
    getAudioPeak: () => soundEngine.sampleOutputPeak(),
  };

  if (initialCoop) {
    void startCoopSession(activeRoomId, activeEngine, activeUnitCap).catch(
      () => {},
    );
  } else {
    startSoloSession(activeEngine, activeUnitCap, matchSeed);
  }

  if (import.meta.hot !== undefined) {
    import.meta.hot.dispose(() => {
      listenersAc.abort();
      delete window.__TIDEBREAK__;
      teardownSession();
      soundEngine.dispose();
      hud.dispose();
      renderer.dispose();
      canvasHost.remove();
    });
  }
}

mountTidebreak();
