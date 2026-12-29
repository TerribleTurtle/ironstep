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

export interface TidebreakBootOptions {
  readonly initialEngine: 'wasm' | 'js';
  readonly initialUnitCap: number;
  readonly initialSeed: number;
  readonly initialLz4: boolean;
  readonly initialProfile: TidebreakNetworkProfileId;
  readonly initialRoomId: string;
  readonly initialCoop: boolean;
  readonly initialDisplayName: string | undefined;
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

export function parseTidebreakBootOptions(search: string): TidebreakBootOptions {
  const urlParams = new URLSearchParams(search);
  const initialRoomParam = urlParams.get('room')?.trim() ?? '';
  return {
    initialEngine: urlParams.get('engine') === 'js' ? 'js' : 'wasm',
    initialUnitCap: parseIntParam(
      urlParams,
      'units',
      DEFAULT_UNIT_CAP,
      MIN_UNIT_CAP,
      MAX_UNIT_CAP,
    ),
    initialSeed: parseIntParam(urlParams, 'seed', 0x20261226, 1, 0x7fffffff),
    initialLz4: urlParams.get('lz4') !== '0',
    initialProfile: parseTidebreakNetworkProfileId(urlParams.get('net')),
    initialRoomId: initialRoomParam || 'tide-coop-1',
    initialCoop: urlParams.get('mode') === 'coop' || initialRoomParam.length > 0,
    initialDisplayName: urlParams.get('name')?.trim() || undefined,
  };
}

export function toolToCommandKind(tool: TidebreakTool): number {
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

function toolColor(t: TidebreakTool): number {
  return t === 'erase'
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
}

const KEY_TO_TOOL: Readonly<Record<string, TidebreakTool>> = {
  Digit1: 'wall',
  Digit2: 'erase',
  Digit3: 'beacon',
  Digit4: 'spawner',
  Digit5: 'turret',
  Digit6: 'bomb',
  Digit7: 'lure',
};

export class TidebreakSessionController {
  private readonly canvasHost: HTMLDivElement;
  private readonly renderer: PixiTidebreakRenderer;
  private readonly soundEngine: TidebreakSoundEngine;
  private readonly hud: BreakingPointHud;
  private readonly listenersAc = new AbortController();
  private readonly initialCoop: boolean;
  private readonly initialDisplayName: string | undefined;

  private selectedTool: TidebreakTool = 'wall';
  private brushRadius = 3;
  private activeUnitCap: number;
  private activeEngine: 'wasm' | 'js';
  private lz4Enabled: boolean;
  private networkProfile: TidebreakNetworkProfileId;
  private activeMode: 'solo' | 'coop' = 'solo';
  private activeRoomId: string;
  private paused = false;
  private matchSeed: number;
  private seq = 0;

  private lastHud: TidebreakHudState | null = null;
  private lastTelemetry: WorkerTelemetry | null = null;
  private lastDigest: StateDigest | null = null;
  private lastFps = 60;
  private host: TidebreakHost | null = null;
  private roomClient: TidebreakRoomClient | null = null;
  private driver: PresentationDriver<TidebreakWorldDelta, TidebreakHudState> | null = null;
  private lastVpSyncMs = 0;
  private lastHudUpdateMs = 0;
  private hasProbedOnce = false;
  private probeInFlight = false;
  private sessionEpoch = 0;
  private disposed = false;

  private readonly keys = new Set<string>();
  private painting = false;
  private panning = false;
  private panX = 0;
  private panY = 0;
  private lastPaintTileX = -1;
  private lastPaintTileY = -1;

  public constructor(appEl: HTMLElement, options: TidebreakBootOptions) {
    this.activeUnitCap = options.initialUnitCap;
    this.activeEngine = options.initialEngine;
    this.lz4Enabled = options.initialLz4;
    this.networkProfile = options.initialProfile;
    this.activeRoomId = options.initialRoomId;
    this.matchSeed = options.initialSeed >>> 0;
    this.initialCoop = options.initialCoop;
    this.initialDisplayName = options.initialDisplayName;

    this.canvasHost = document.createElement('div');
    this.canvasHost.className = 'tb-canvas-host';
    appEl.appendChild(this.canvasHost);
    this.renderer = new PixiTidebreakRenderer(this.canvasHost);
    this.soundEngine = new TidebreakSoundEngine();

    this.hud = new BreakingPointHud(appEl, {
      onSelectTool: (t) => {
        this.selectedTool = t;
        this.hud.setTool(t);
      },
      onChangeBrush: (r) => {
        this.brushRadius = r;
      },
      onSelectUnitCap: (cap) => {
        if (this.activeMode === 'coop') {
          void this.startCoopSession(this.activeRoomId, this.activeEngine, cap).catch(() => {});
        } else {
          this.startSoloSession(this.activeEngine, cap, this.matchSeed);
        }
      },
      onSelectEngine: (eng) => {
        if (this.activeMode === 'coop') {
          void this.startCoopSession(this.activeRoomId, eng, this.activeUnitCap).catch(() => {});
        } else {
          this.startSoloSession(eng, this.activeUnitCap, this.matchSeed);
        }
      },
      onToggleLz4: (enabled) => {
        this.lz4Enabled = enabled;
        if (this.activeMode === 'coop') {
          void this.startCoopSession(
            this.activeRoomId,
            this.activeEngine,
            this.activeUnitCap,
          ).catch(() => {});
        } else if (this.lastHud !== null) {
          this.hud.update(this.lastHud, this.lastTelemetry, this.lastFps, this.lastDigest?.root ?? 0);
        }
      },
      onProbeSnapshot: () => this.runProbe(),
      onTogglePause: () => this.setPausedState(!this.paused),
      onToggleMute: () => {
        this.soundEngine.unlock();
        this.hud.setMuted(this.soundEngine.toggleMute());
      },
      onRestart: () => {
        if (this.activeMode === 'coop') {
          void this.startCoopSession(
            this.activeRoomId,
            this.activeEngine,
            this.activeUnitCap,
          ).catch(() => {});
        } else {
          this.startSoloSession(this.activeEngine, this.activeUnitCap, (this.matchSeed + 1) >>> 0);
        }
      },
      onFitCamera: () => {
        this.renderer.fitWholeArena();
        this.syncViewport(true);
      },
      onJoinCoop: (roomId) => {
        void this.startCoopSession(roomId, this.activeEngine, this.activeUnitCap).catch(() => {});
      },
      onLeaveCoop: () => {
        this.startSoloSession(this.activeEngine, this.activeUnitCap, this.matchSeed);
      },
      onSelectNetworkProfile: (profileId) => {
        this.networkProfile = profileId;
        this.roomClient?.setNetworkProfile(profileId);
      },
    });

    this.hud.setConfigControls({
      unitCap: this.activeUnitCap,
      engine: this.activeEngine,
      lz4Enabled: this.lz4Enabled,
      roomId: this.activeRoomId,
      networkProfile: this.networkProfile,
    });
    this.hud.setMuted(this.soundEngine.isMuted());

    this.bindInputListeners();
  }

  public start(): void {
    if (this.initialCoop) {
      void this.startCoopSession(this.activeRoomId, this.activeEngine, this.activeUnitCap).catch(
        () => {},
      );
    } else {
      this.startSoloSession(this.activeEngine, this.activeUnitCap, this.matchSeed);
    }
  }

  public getDebugHandle(): TidebreakDebugHandle {
    return {
      getSnapshot: (): TidebreakDebugSnapshot => {
        const rs = this.roomClient?.getState() ?? null;
        return {
          mode: this.activeMode,
          requestedEngine: this.activeEngine,
          runtimeEngine: this.lastHud?.runtimeEngine ?? null,
          tick: this.lastHud?.tick ?? 0,
          totalUnits: this.lastHud?.totalUnits ?? 0,
          visibleUnits: this.lastHud?.visibleUnits ?? 0,
          wallCount: this.lastHud?.wallCount ?? 0,
          beaconX: this.lastHud?.beaconX ?? 0,
          beaconY: this.lastHud?.beaconY ?? 0,
          coreHp: this.lastHud?.coreHp ?? 0,
          hivesAlive: this.lastHud?.hivesAlive ?? 0,
          paused: this.paused,
          muted: this.soundEngine.isMuted(),
          audioPeak: this.soundEngine.sampleOutputPeak(),
          renderedFrame: this.renderer.hasRenderedFrame(),
          digest: this.lastDigest,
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
          catchup: this.roomClient?.getLastCatchupMetrics() ?? null,
          networkProfile: this.networkProfile,
          lz4Enabled: this.lz4Enabled,
        };
      },
      joinCoop: (roomId) =>
        this.startCoopSession(roomId, this.activeEngine, this.activeUnitCap),
      leaveCoop: () =>
        this.startSoloSession(this.activeEngine, this.activeUnitCap, this.matchSeed),
      sendAction: (tool, tileX, tileY, radius) =>
        this.enqueueAt(tool, tileX, tileY, radius ?? this.brushRadius),
      setPaused: (p) => this.setPausedState(p),
      setNetworkProfile: (profileId) => {
        this.networkProfile = profileId;
        this.hud.setConfigControls({ networkProfile: profileId });
        this.roomClient?.setNetworkProfile(profileId);
      },
      uploadSnapshotNow: async () =>
        this.roomClient !== null ? this.roomClient.uploadSnapshotNow() : false,
      unlockAudio: () => this.soundEngine.unlock(),
      setMuted: (muted) => {
        this.soundEngine.setMuted(muted);
        this.hud.setMuted(this.soundEngine.isMuted());
      },
      playCue: (cueId) => this.soundEngine.play(cueId),
      getAudioPeak: () => this.soundEngine.sampleOutputPeak(),
    };
  }

  private toolHoverRadius(t: TidebreakTool): number {
    return t === 'wall' || t === 'erase'
      ? this.brushRadius
      : t === 'beacon'
        ? TIDEBREAK_TUNING.beaconOrbitRadiusTiles
        : t === 'turret'
          ? 24
          : t === 'bomb'
            ? TIDEBREAK_TUNING.bombKillRadiusTiles
            : t === 'lure'
              ? TIDEBREAK_TUNING.lureRangeTiles
              : 3;
  }

  private enqueueAt(
    tool: TidebreakTool,
    tileX: number,
    tileY: number,
    radius: number = this.brushRadius,
  ): void {
    const kind = toolToCommandKind(tool);
    if (this.activeMode === 'coop' && this.roomClient !== null) {
      this.roomClient.sendCommand(kind, tileX, tileY, radius);
      return;
    }
    if (this.host === null) return;
    this.seq = (this.seq + 1) >>> 0;
    this.host.enqueue({
      tick: (this.lastHud?.tick ?? 0) + 1,
      seq: this.seq,
      playerId: 1,
      kind,
      argA: tileX,
      argB: tileY,
      argC: radius,
    });
  }

  private syncViewport(force = false): void {
    if (this.host === null || this.host.isDisposed()) return;
    const now = performance.now();
    if (!force && now - this.lastVpSyncMs < 80) return;
    this.lastVpSyncMs = now;
    void this.host
      .query({ type: 'setViewport', viewport: this.renderer.getViewportRectQ10() })
      .catch(() => {});
  }

  private runProbe(): void {
    if (this.host === null || this.host.isDisposed() || this.probeInFlight) return;
    this.probeInFlight = true;
    this.hasProbedOnce = true;
    void this.host
      .exportState()
      .then((exp) => {
        const t0 = performance.now();
        const compressed = lz4CompressBlock(exp.snapshot);
        this.hud.setProbeStats({
          rawBytes: exp.snapshot.byteLength,
          lz4Bytes: compressed.byteLength,
          lz4Ms: Math.max(0, performance.now() - t0),
        });
        if (this.lastHud !== null) {
          this.lastHudUpdateMs = performance.now();
          this.hud.update(
            this.lastHud,
            this.lastTelemetry,
            this.lastFps,
            this.lastDigest?.root ?? 0,
          );
        }
      })
      .catch(() => {})
      .finally(() => {
        this.probeInFlight = false;
      });
  }

  private teardownSession(): void {
    this.sessionEpoch += 1;
    this.driver?.dispose();
    this.driver = null;
    this.roomClient?.dispose();
    this.roomClient = null;
    this.host?.dispose();
    this.host = null;
    this.soundEngine.resetSession();
    this.paused = false;
    this.lastHud = null;
    this.lastTelemetry = null;
    this.lastDigest = null;
    this.lastHudUpdateMs = 0;
    this.hasProbedOnce = false;
    this.hud.setPaused(false);
    this.hud.setProbeStats(null);
    this.hud.setCoopState(null, null);
  }

  private createHostAndDriver(engine: 'wasm' | 'js', epoch: number): TidebreakHost {
    const workerUrl = new URL(workerEntryUrl, window.location.href);
    workerUrl.searchParams.set('engine', engine);
    const nextHost: TidebreakHost = new WorkerHost(
      new Worker(workerUrl, { type: 'module' }),
      {
        tickHz: TIDEBREAK_TICK_HZ,
        onFrame: (frame, telemetry, frameKind) => {
          if (epoch !== this.sessionEpoch) return;
          this.lastTelemetry = telemetry;
          this.lastDigest = frame.meta.hashes;
          const nextHud = frame.meta.hud;
          if (nextHud !== undefined) {
            this.lastHud = nextHud;
            if (frameKind === 'live') {
              const audioRes = this.soundEngine.processSimFrame(
                nextHud,
                frame.meta.fxEvents,
              );
              if (audioRes.traumaPulse > 0) {
                this.renderer.addTrauma(audioRes.traumaPulse);
              }
              if (audioRes.coreBreached) {
                this.hud.flashCoreBreach();
              }
            } else {
              this.soundEngine.syncWatermark(nextHud);
            }
          }
          this.roomClient?.notifySimFrame(
            telemetry.sessionId,
            frame.meta.tick,
            frame.meta.branchId,
            frame.meta.hashes,
            nextHud?.matchStatus ?? MATCH_ACTIVE,
          );
        },
        onConfirmedTick: (ev) => {
          if (epoch !== this.sessionEpoch) return;
          this.roomClient?.notifyConfirmedTick(
            ev.sessionId,
            ev.tick,
            ev.branchId,
            ev.hashes,
            ev.hud?.matchStatus ?? MATCH_ACTIVE,
          );
        },
        onStatus: (t) => {
          if (epoch !== this.sessionEpoch) return;
          this.lastTelemetry = t;
        },
        onError: (msg) => {
          if (epoch !== this.sessionEpoch) return;
          this.roomClient?.notifySimError(msg);
        },
      },
    );
    this.host = nextHost;

    const nextDriver = new PresentationDriver<TidebreakWorldDelta, TidebreakHudState>({
      source: nextHost,
      onRender: (frame, alpha, info) => this.renderer.render(frame, alpha, info.dtSec),
      onAfterRender: (info) => {
        if (epoch !== this.sessionEpoch) return;
        this.lastFps = info.fps;
        const speed = (info.dtMs / 16.67) * 14;
        let dx = 0;
        let dy = 0;
        if (this.keys.has('KeyA') || this.keys.has('ArrowLeft')) dx += speed;
        if (this.keys.has('KeyD') || this.keys.has('ArrowRight')) dx -= speed;
        if (this.keys.has('KeyW') || this.keys.has('ArrowUp')) dy += speed;
        if (this.keys.has('KeyS') || this.keys.has('ArrowDown')) dy -= speed;
        if (dx !== 0 || dy !== 0) {
          this.renderer.panByScreenDelta(dx, dy);
          this.syncViewport(false);
        }
        if (this.lastHud !== null) {
          const now = performance.now();
          if (
            this.lastHud.matchStatus !== MATCH_ACTIVE ||
            now - this.lastHudUpdateMs >= 160
          ) {
            this.lastHudUpdateMs = now;
            this.hud.update(
              this.lastHud,
              this.lastTelemetry,
              info.fps,
              this.lastDigest?.root ?? 0,
            );
          }
        }
        if (
          this.activeMode === 'solo' &&
          !this.hasProbedOnce &&
          this.lastHud !== null &&
          this.lastHud.tick >= 10
        ) {
          this.runProbe();
        }
      },
    });
    this.driver = nextDriver;
    nextDriver.start();
    return nextHost;
  }

  public startSoloSession(
    engine: 'wasm' | 'js',
    unitCap: number,
    seed: number,
    preserveCoopError = false,
  ): void {
    this.teardownSession();
    if (!preserveCoopError) this.hud.setCoopError(null);
    this.activeMode = 'solo';
    this.activeEngine = engine;
    this.activeUnitCap = unitCap;
    this.matchSeed = seed >>> 0;
    const epoch = this.sessionEpoch;
    const nextHost = this.createHostAndDriver(engine, epoch);
    nextHost.init(
      this.matchSeed,
      createDefaultTidebreakConfig(unitCap, DEFAULT_GRID_SIZE),
      { clockMode: 'local', paused: false },
    );
    this.syncViewport(true);
  }

  public async startCoopSession(
    roomId: string,
    engine: 'wasm' | 'js' = this.activeEngine,
    unitCap: number = this.activeUnitCap,
  ): Promise<TidebreakRoomState> {
    this.teardownSession();
    this.hud.setCoopError(null);
    this.activeMode = 'coop';
    this.activeEngine = engine;
    this.activeUnitCap = unitCap;
    this.activeRoomId = roomId;
    const epoch = this.sessionEpoch;
    const nextHost = this.createHostAndDriver(engine, epoch);

    const client = new TidebreakRoomClient(nextHost, {
      lz4Enabled: this.lz4Enabled,
      networkProfile: this.networkProfile,
      onStateChange: (state) => {
        if (epoch !== this.sessionEpoch) return;
        this.paused = state.paused;
        this.hud.setPaused(this.paused);
        this.hud.setCoopState(state, client.getLastCatchupMetrics());
      },
      onSessionConfig: (_seed, cfg) => {
        if (epoch !== this.sessionEpoch) return;
        this.activeUnitCap = cfg.maxUnits;
        this.hud.setConfigControls({ unitCap: cfg.maxUnits });
        this.syncViewport(true);
      },
      onCatchupMeasured: (metrics) => {
        if (epoch !== this.sessionEpoch) return;
        this.hud.setCoopState(client.getState(), metrics);
      },
      onError: () => {
        if (epoch !== this.sessionEpoch) return;
        this.hud.setCoopState(client.getState(), client.getLastCatchupMetrics());
      },
    });
    this.roomClient = client;
    this.hud.setCoopState(client.getState(), null);
    this.syncViewport(true);

    try {
      const state = await client.connect(roomId, {
        seed: this.matchSeed,
        playerCount: DEFAULT_COOP_PLAYERS,
        gridSize: DEFAULT_GRID_SIZE,
        maxUnits: unitCap,
        initialUnits: unitCap,
        tickHz: TIDEBREAK_TICK_HZ,
        ...(this.initialDisplayName !== undefined
          ? { displayName: this.initialDisplayName }
          : {}),
      });
      if (epoch === this.sessionEpoch) {
        this.hud.setCoopState(state, client.getLastCatchupMetrics());
        this.syncViewport(true);
      }
      return state;
    } catch (err: unknown) {
      if (epoch === this.sessionEpoch) {
        const msg = err instanceof Error ? err.message : String(err);
        this.startSoloSession(engine, unitCap, this.matchSeed, true);
        this.hud.setCoopError(msg);
      }
      throw err;
    }
  }

  private setPausedState(nextPaused: boolean): void {
    if (this.activeMode === 'coop' && this.roomClient !== null) {
      this.roomClient.sendPause(nextPaused);
      return;
    }
    this.paused = nextPaused;
    this.host?.setPaused(this.paused);
    this.hud.setPaused(this.paused);
  }

  private bindInputListeners(): void {
    const listenerOpts = { signal: this.listenersAc.signal };
    this.canvasHost.addEventListener(
      'contextmenu',
      (e) => e.preventDefault(),
      listenerOpts,
    );
    this.canvasHost.addEventListener(
      'pointerdown',
      (e) => {
        this.soundEngine.unlock();
        const rect = this.canvasHost.getBoundingClientRect();
        if (e.button === 1 || (e.button === 0 && e.shiftKey)) {
          this.panning = true;
          this.panX = e.clientX;
          this.panY = e.clientY;
          return;
        }
        const { tileX, tileY } = this.renderer.screenToTile(
          e.clientX - rect.left,
          e.clientY - rect.top,
        );
        if (e.button === 2) {
          this.enqueueAt('beacon', tileX, tileY);
        } else if (e.button === 0) {
          this.painting = this.selectedTool === 'wall' || this.selectedTool === 'erase';
          this.lastPaintTileX = tileX;
          this.lastPaintTileY = tileY;
          this.enqueueAt(this.selectedTool, tileX, tileY);
        }
      },
      listenerOpts,
    );
    window.addEventListener(
      'pointermove',
      (e) => {
        const rect = this.canvasHost.getBoundingClientRect();
        if (this.panning) {
          this.renderer.panByScreenDelta(e.clientX - this.panX, e.clientY - this.panY);
          this.panX = e.clientX;
          this.panY = e.clientY;
          this.syncViewport(false);
          return;
        }
        const { tileX, tileY } = this.renderer.screenToTile(
          e.clientX - rect.left,
          e.clientY - rect.top,
        );
        this.renderer.setBrushHover(
          tileX,
          tileY,
          this.toolHoverRadius(this.selectedTool),
          toolColor(this.selectedTool),
        );
        if (
          this.painting &&
          (tileX !== this.lastPaintTileX || tileY !== this.lastPaintTileY)
        ) {
          const dx = tileX - this.lastPaintTileX;
          const dy = tileY - this.lastPaintTileY;
          const dist = Math.hypot(dx, dy);
          const stepSize = Math.max(1, this.brushRadius * 0.75);
          const steps = Math.min(24, Math.max(1, Math.ceil(dist / stepSize)));
          for (let s = 1; s <= steps; s += 1) {
            const ix = Math.round(this.lastPaintTileX + (dx * s) / steps);
            const iy = Math.round(this.lastPaintTileY + (dy * s) / steps);
            this.enqueueAt(this.selectedTool, ix, iy);
          }
          this.lastPaintTileX = tileX;
          this.lastPaintTileY = tileY;
        }
      },
      listenerOpts,
    );
    window.addEventListener(
      'pointerup',
      () => {
        this.painting = false;
        this.panning = false;
      },
      listenerOpts,
    );
    this.canvasHost.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const rect = this.canvasHost.getBoundingClientRect();
        this.renderer.zoomAtScreenPoint(
          e.deltaY < 0 ? 1.15 : 1 / 1.15,
          e.clientX - rect.left,
          e.clientY - rect.top,
        );
        this.syncViewport(false);
      },
      { passive: false, signal: this.listenersAc.signal },
    );
    window.addEventListener(
      'keydown',
      (e) => {
        if (isEditableElement(e.target)) return;
        this.soundEngine.unlock();
        this.keys.add(e.code);
        const mapped = KEY_TO_TOOL[e.code];
        if (mapped !== undefined) {
          this.selectedTool = mapped;
          this.hud.setTool(mapped);
        } else if (e.code === 'Space') {
          e.preventDefault();
          this.setPausedState(!this.paused);
        } else if (e.code === 'KeyM') {
          this.hud.setMuted(this.soundEngine.toggleMute());
        } else if (e.code === 'KeyR') {
          if (this.activeMode === 'coop') {
            void this.startCoopSession(
              this.activeRoomId,
              this.activeEngine,
              this.activeUnitCap,
            ).catch(() => {});
          } else {
            this.startSoloSession(
              this.activeEngine,
              this.activeUnitCap,
              (this.matchSeed + 1) >>> 0,
            );
          }
        } else if (e.code === 'KeyH') {
          this.hud.toggleDrawer();
        }
      },
      listenerOpts,
    );
    window.addEventListener(
      'keyup',
      (e) => {
        this.keys.delete(e.code);
      },
      listenerOpts,
    );
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.listenersAc.abort();
    this.teardownSession();
    this.soundEngine.dispose();
    this.hud.dispose();
    this.renderer.dispose();
    this.canvasHost.remove();
  }
}
