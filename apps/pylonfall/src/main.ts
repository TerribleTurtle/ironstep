import {
  HapticController,
  PresentationDriver,
  WorkerHost,
} from '@terribleturtles/ironstep/runtime';
import { FX_STRIDE_I32 } from '@terribleturtles/ironstep/sim';
import { SoundEngine } from './game/audio/soundEngine.ts';
import {
  applyLocalPausedBlueprint,
  computeReservedBlueprintCredits,
} from './game/net/blueprintPlanner.ts';
import type { PendingBlueprint } from './game/net/overlayTypes.ts';
import {
  createLockstepHostBridge,
  resolveP2pPreference,
} from '@terribleturtles/ironstep/net';
import { isValidRoomId } from '@terribleturtles/ironstep/protocol';
import {
  PYLONFALL_P2P_STORAGE_KEY,
  RoomClient,
} from './game/net/roomClient.ts';
import type { PeerLinkState, TabBroadcastChannel } from './game/net/roomClient.ts';
import { PixiSwarmRenderer } from './game/render/pixiRenderer.ts';
import type { CanvasToolMode, PaintToolMode } from './game/render/pixiRenderer.ts';
import { JUICE_THEME } from './game/render/theme.ts';
import {
  decodeSwmrReplay,
  inspectSwmrHeader,
} from './game/sim/codec.ts';
import {
  FX_KIND_CORE_HIT,
  FX_KIND_PYLON_SEVERED,
  MAP_LAYOUT_CANYON,
  MATCH_STATUS_ACTIVE,
  PRESET_LARGE,
  PRESET_STANDARD,
  PRESET_STRESS,
  SIM_VERSION,
  UNIT_KIND_BREAKER,
  UNIT_KIND_RUNNER,
  UNIT_KIND_SWARMER,
  coalesceWorldDelta,
  createClearUnitsCmd,
  createPlaceBuildingCmd,
  createRemoveBuildingCmd,
  createSpawnSwarmCmd,
  getPresetConfig,
} from './game/sim/config.ts';
import type {
  MapLayoutId,
  MatchStatus,
  PlaceableBuildingId,
  PresetId,
  SwarmCommand,
  SwarmHudTelemetry,
  SwarmSimConfig,
  SwarmWorldDelta,
} from './game/sim/config.ts';
import { createInitialHudTelemetry } from './game/sim/hudFormat.ts';
import type {
  SwarmQueryRequest,
  SwarmQueryResponse,
} from './game/sim/inspect.ts';
import { exportSwmrReplayFromState } from './game/sim/replay.ts';
import { DevHud } from './ui/DevHud.ts';
import type { CoopJoinIntent } from './ui/DevHud.ts';

const APP_CONFIG = {
  localPlayerId: 1,
  breakerMixPct: 15,
  runnerMixPct: 15,
  pctScale: 100,
  seedStepXor: 0x9e3779b9,
  seedStepMul: 1664525,
  seedStepAdd: 1013904223,
  roomTokenStoragePrefix: 'pylonfall.room.token.',
} as const;

function generateRandomSeed(excludeSeed?: number): number {
  const excluded = excludeSeed !== undefined ? excludeSeed >>> 0 : 0;
  const hasCrypto =
    typeof globalThis.crypto !== 'undefined' &&
    typeof globalThis.crypto.getRandomValues === 'function';
  if (hasCrypto) {
    const buf = new Uint32Array(1);
    for (let attempt = 0; attempt < 8; attempt++) {
      globalThis.crypto.getRandomValues(buf);
      const candidate = (buf[0] ?? 0) >>> 0;
      if (candidate !== 0 && candidate !== excluded) {
        return candidate;
      }
    }
  }
  let fallback =
    (Math.imul(
      ((Date.now() >>> 0) ^ excluded ^ APP_CONFIG.seedStepXor) >>> 0,
      APP_CONFIG.seedStepMul,
    ) +
      APP_CONFIG.seedStepAdd) >>>
    0;
  if (fallback === 0 || fallback === excluded) {
    fallback = ((excluded + 1) >>> 0) || 1;
  }
  return fallback;
}

function resolvePresetId(raw: number): PresetId {
  if (raw === PRESET_LARGE) return PRESET_LARGE;
  if (raw === PRESET_STRESS) return PRESET_STRESS;
  return PRESET_STANDARD;
}

function parseInitialSeedParam(raw: string | null): number | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 0xffffffff) {
    return null;
  }
  return parsed >>> 0;
}

function readStoredRoomToken(roomId: string): string | null {
  try {
    return window.sessionStorage.getItem(`${APP_CONFIG.roomTokenStoragePrefix}${roomId}`);
  } catch {
    return null;
  }
}

function writeStoredRoomToken(roomId: string, token: string): void {
  try {
    window.sessionStorage.setItem(
      `${APP_CONFIG.roomTokenStoragePrefix}${roomId}`,
      token,
    );
  } catch {
    // Ignore restricted sessionStorage cleanly
  }
}

function createBrowserTabChannel(channelName: string): TabBroadcastChannel | null {
  if (typeof BroadcastChannel === 'undefined') {
    return null;
  }
  try {
    return new BroadcastChannel(channelName);
  } catch {
    return null;
  }
}

function downloadBlob(filename: string, blob: Blob): void {
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => {
    URL.revokeObjectURL(objectUrl);
  }, 1000);
}

function downloadJsonFile(filename: string, data: unknown): void {
  downloadBlob(
    filename,
    new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }),
  );
}

function downloadBinaryFile(filename: string, bytes: Uint8Array): void {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  downloadBlob(
    filename,
    new Blob([copy.buffer], { type: 'application/octet-stream' }),
  );
}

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
  if (target instanceof HTMLInputElement) {
    const t = target.type.toLowerCase();
    if (
      t === 'range' ||
      t === 'checkbox' ||
      t === 'radio' ||
      t === 'button' ||
      t === 'submit' ||
      t === 'reset'
    ) {
      return false;
    }
    return true;
  }
  const tag = target.tagName;
  return tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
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
    return window.localStorage.getItem(JUICE_THEME.shakeStorageKey) !== '0';
  } catch {
    return true;
  }
}

function writePersistedShakeEnabled(enabled: boolean): void {
  try {
    window.localStorage.setItem(
      JUICE_THEME.shakeStorageKey,
      enabled ? '1' : '0',
    );
  } catch {
    // Ignore restricted storage cleanly
  }
}

function readPersistedP2pRaw(): string | null {
  try {
    return window.localStorage.getItem(PYLONFALL_P2P_STORAGE_KEY);
  } catch {
    return null;
  }
}

function writePersistedP2pEnabled(enabled: boolean): void {
  try {
    window.localStorage.setItem(PYLONFALL_P2P_STORAGE_KEY, enabled ? '1' : '0');
  } catch {
    // Ignore restricted storage cleanly
  }
}

interface AppRuntimeHandle {
  dispose(): void;
}

export type InitialCoopJoinResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: string };

export interface BootstrapInitialSessionOptions {
  readonly initialRoomParam: string | null;
  readonly initialSpectator: boolean;
  readonly setCoopRoomDraft: (roomId: string) => void;
  readonly joinCoopRoom: (
    roomId: string,
    spectator: boolean,
  ) => Promise<InitialCoopJoinResult>;
  readonly startSoloSession: () => void;
  readonly showError: (message: string) => void;
  readonly isDisposed: () => boolean;
  readonly isRoomActiveOrConnecting: () => boolean;
}

/**
 * Boot into a `?room=<id>` deep-link when valid, or start a paused local solo session.
 * If the initial deep-link join fails, fall back cleanly to an interactive solo session
 * while preserving the failure message on the HUD.
 */
export async function bootstrapInitialSession(
  options: BootstrapInitialSessionOptions,
): Promise<void> {
  const rawRoom = options.initialRoomParam?.trim() ?? '';
  if (rawRoom !== '' && isValidRoomId(rawRoom)) {
    options.setCoopRoomDraft(rawRoom);
    const result = await options.joinCoopRoom(rawRoom, options.initialSpectator);
    if (
      !result.ok &&
      !options.isDisposed() &&
      !options.isRoomActiveOrConnecting()
    ) {
      options.startSoloSession();
      options.showError(result.error);
    }
    return;
  }
  options.startSoloSession();
}

async function mountApp(
  root: HTMLElement,
  isCancelled?: () => boolean,
): Promise<AppRuntimeHandle> {
  root.replaceChildren();

  const shell = document.createElement('div');
  shell.className = 'pf-shell';

  const stageHost = document.createElement('div');
  stageHost.className = 'pf-stage';

  shell.appendChild(stageHost);
  root.appendChild(shell);

  const initialSearchParams = new URLSearchParams(window.location.search);
  let currentPresetId: PresetId = PRESET_STANDARD;
  let currentMapLayoutId: MapLayoutId = MAP_LAYOUT_CANYON;
  let currentSeed: number =
    parseInitialSeedParam(initialSearchParams.get('seed')) ?? generateRandomSeed();
  let currentConfig: SwarmSimConfig = {
    ...getPresetConfig(currentPresetId),
    mapLayoutId: currentMapLayoutId,
  };

  let latestHud: SwarmHudTelemetry = createInitialHudTelemetry(currentConfig);
  let latestRootHash = 0;

  let pendingSeekTick: number | null = null;
  let pendingWorldDelta: SwarmWorldDelta | null = null;
  let disposed = false;
  let hudRef: DevHud | null = null;
  let roomClientRef: RoomClient | null = null;
  let shakeEnabled = readPersistedShakeEnabled();
  let p2pEnabled = resolveP2pPreference(
    window.location.search,
    readPersistedP2pRaw(),
  );
  let latestPeerLinks: readonly PeerLinkState[] = [];
  let soloReadyPending = false;
  let pausedByLegend = false;
  let soloPendingBlueprints: readonly PendingBlueprint[] = [];
  let lastHoveredTileX = -1;
  let lastHoveredTileY = -1;
  let inspectQuerySeq = 0;

  const soundEngine = new SoundEngine();
  const haptics = new HapticController({
    isMuted: () => soundEngine.isMuted(),
  });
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

  const hostBridge = createLockstepHostBridge<MatchStatus, SwarmHudTelemetry>({
    defaultMatchStatus: MATCH_STATUS_ACTIVE,
    resolveMatchStatus: (hudData) => hudData?.matchStatus ?? latestHud.matchStatus,
  });

  const host = new WorkerHost<
    SwarmSimConfig,
    SwarmCommand,
    SwarmWorldDelta,
    SwarmHudTelemetry,
    SwarmQueryRequest,
    SwarmQueryResponse
  >(worker, {
    onFrame(frame, telemetry, frameKind) {
      latestRootHash = frame.meta.hashes.root;
      const incomingDelta = frame.meta.worldDelta;
      if (incomingDelta !== null) {
        pendingWorldDelta = coalesceWorldDelta(pendingWorldDelta, incomingDelta);
      }
      const hudData = frame.meta.hud;
      const currentStatus = hudData?.matchStatus ?? latestHud.matchStatus;
      hostBridge.onFrame(frame, telemetry);

      if (hudData !== undefined) {
        const prevStatus = latestHud.matchStatus;
        latestHud = hudData;

        // Auto-pause cleanly on live transition into Victory or Defeat in local clock mode;
        // in remote co-op mode, RoomDO broadcasts authoritative pauseState on consensus.
        if (
          telemetry.clockMode === 'local' &&
          prevStatus === MATCH_STATUS_ACTIVE &&
          hudData.matchStatus !== MATCH_STATUS_ACTIVE
        ) {
          soloReadyPending = false;
          pausedByLegend = false;
          clearSoloPendingBlueprints();
          host.setPaused(true);
        }
      }
      if (frameKind !== 'live') {
        soundEngine.syncWatermark(frame.meta.tick, currentStatus);
      }
    },
    onConfirmedTick(event, telemetry) {
      hostBridge.onConfirmedTick(event, telemetry);
    },
    onLiveTick(frame) {
      const hudData = frame.meta.hud;
      const fxEvents = frame.meta.fxEvents;
      soundEngine.processSimFrame(
        frame.meta.tick,
        fxEvents,
        hudData?.nextBurstIndex ?? -1,
        hudData?.matchStatus ?? MATCH_STATUS_ACTIVE,
      );
      if (fxEvents !== undefined && fxEvents !== null && fxEvents.length >= FX_STRIDE_I32) {
        let coreHit = false;
        let pylonSevered = false;
        for (let off = 0; off + FX_STRIDE_I32 <= fxEvents.length; off += FX_STRIDE_I32) {
          const kind = fxEvents[off];
          if (kind === FX_KIND_CORE_HIT) {
            coreHit = true;
            break;
          }
          if (kind === FX_KIND_PYLON_SEVERED) {
            pylonSevered = true;
          }
        }
        if (coreHit) {
          haptics.trigger('heavy');
        } else if (pylonSevered) {
          haptics.trigger('warning');
        }
      }
    },
    onError(message) {
      if (roomClientRef?.notifySimError(message) === true) {
        return;
      }
      hudRef?.showError(`Worker error: ${message}`);
    },
  });

  const renderer = new PixiSwarmRenderer({
    container: stageHost,
    initialMaxUnits: currentConfig.maxUnits,
    onTileAction(
      tool: PaintToolMode,
      tileX: number,
      tileY: number,
      buildingId: PlaceableBuildingId,
    ) {
      if (hudRef?.isMatchDialogOpen() === true) {
        return;
      }
      if (roomClient.isActiveOrConnecting()) {
        const coopState = roomClient.getState();
        if (coopState.role === 'spectator' || coopState.lobby.inLobby) {
          return;
        }
        if (roomClient.sendTileAction(tool, tileX, tileY, buildingId)) {
          soundEngine.play(tool === 'place' ? 'place' : 'erase');
        }
        return;
      }
      const tel = host.getTelemetry();
      if (tel?.clockMode === 'remote') {
        hudRef?.showError(
          roomClient.getState().lastError ??
            'Co-op disconnected — Rejoin room or Return to Solo.',
        );
        return;
      }
      if (soloReadyPending || tel?.paused === true) {
        const next = applyLocalPausedBlueprint(soloPendingBlueprints, {
          tool,
          tileX,
          tileY,
          buildingId,
          playerId: APP_CONFIG.localPlayerId,
          plannerName: 'You',
          currentTick: tel?.tick ?? 0,
          canQueueRemove: renderer.hasRemovableBuildingAt(tileX, tileY),
        });
        if (next.changed) {
          soloPendingBlueprints = next.blueprints;
          syncSoloPendingBlueprints();
          soundEngine.play(tool === 'place' ? 'place' : 'erase');
        }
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
    onHoverTileChange(tileX, tileY) {
      lastHoveredTileX = tileX;
      lastHoveredTileY = tileY;
      emitHoveredCursor(renderer.getTool(), renderer.getSelectedBuilding(), true);
    },
    onSelectionChange(tool, buildingId) {
      emitHoveredCursor(tool, buildingId);
    },
    onTogglePause() {
      if (hudRef?.isMatchDialogOpen() === true) {
        return;
      }
      togglePause();
    },
    onPlacementFeedback(feedback) {
      hudRef?.setPlacementFeedback(feedback);
    },
    onTileInspectRequest(request, source) {
      inspectQuerySeq++;
      const seq = inspectQuerySeq;
      if (request === null) {
        hudRef?.setTileInspection(null, source);
        return;
      }
      void host
        .query(request)
        .then((inspection) => {
          if (disposed || seq !== inspectQuerySeq) {
            return;
          }
          hudRef?.setTileInspection(inspection, source);
        })
        .catch(() => {
          if (!disposed && seq === inspectQuerySeq) {
            hudRef?.setTileInspection(null, source);
          }
        });
    },
    onPlacementRejected() {
      soundEngine.play('invalid');
      haptics.trigger('warning');
    },
    onRelaySevered() {
      hudRef?.triggerRelaySeveredAlert();
    },
    isReadOnly() {
      if (!roomClient.isActiveOrConnecting()) {
        return false;
      }
      const coopState = roomClient.getState();
      return coopState.role === 'spectator' || coopState.lobby.inLobby;
    },
    isInputBlocked() {
      return hudRef?.isMatchDialogOpen() === true;
    },
  });
  renderer.setShakeEnabled(shakeEnabled);

  const syncSoloPendingBlueprints = (): void => {
    if (roomClientRef?.isActiveOrConnecting() !== true) {
      renderer.setPendingBlueprints(soloPendingBlueprints);
    }
  };

  const clearSoloPendingBlueprints = (): void => {
    if (soloPendingBlueprints.length === 0) return;
    soloPendingBlueprints = [];
    syncSoloPendingBlueprints();
  };

  const flushSoloPendingBlueprints = (): void => {
    if (soloPendingBlueprints.length === 0) return;
    const cmds: SwarmCommand[] = [];
    for (let i = 0; i < soloPendingBlueprints.length; i++) {
      const bp = soloPendingBlueprints[i];
      if (bp === undefined) continue;
      cmds.push(
        bp.tool === 'place'
          ? createPlaceBuildingCmd(
              0,
              0,
              APP_CONFIG.localPlayerId,
              bp.tileX,
              bp.tileY,
              bp.buildingId,
            )
          : createRemoveBuildingCmd(
              0,
              0,
              APP_CONFIG.localPlayerId,
              bp.tileX,
              bp.tileY,
            ),
      );
    }
    soloPendingBlueprints = [];
    syncSoloPendingBlueprints();
    if (cmds.length > 0 && host.getTelemetry()?.clockMode === 'local') {
      host.enqueueBatch(cmds);
    }
  };

  const emitHoveredCursor = (
    tool: CanvasToolMode = renderer.getTool(),
    buildingId: PlaceableBuildingId = renderer.getSelectedBuilding(),
    allowOffMap = false,
  ): void => {
    if (roomClientRef?.isConnected() !== true) return;
    if (!allowOffMap && (lastHoveredTileX < 0 || lastHoveredTileY < 0)) return;
    roomClientRef.sendCursorHover(
      lastHoveredTileX,
      lastHoveredTileY,
      tool,
      buildingId,
    );
  };

  const togglePause = (): void => {
    if (roomClientRef?.isConnected() === true) {
      if (roomClientRef.getState().lobby.inLobby) {
        return;
      }
      const paused = host.getTelemetry()?.paused ?? false;
      roomClientRef.sendPause(!paused);
      return;
    }
    if (host.getTelemetry()?.clockMode === 'remote') {
      return;
    }
    if (soloReadyPending) {
      soundEngine.unlock();
      soloReadyPending = false;
      pausedByLegend = false;
      flushSoloPendingBlueprints();
      host.setPaused(false);
      return;
    }
    pausedByLegend = false;
    const paused = host.getTelemetry()?.paused ?? false;
    if (paused) {
      flushSoloPendingBlueprints();
    }
    host.setPaused(!paused);
  };

  const applySessionConfig = (
    seed: number,
    config: SwarmSimConfig,
    readyGate = false,
  ): void => {
    currentSeed = seed >>> 0;
    currentPresetId = resolvePresetId(config.presetId);
    currentMapLayoutId = config.mapLayoutId;
    currentConfig = config;
    latestHud = createInitialHudTelemetry(config);
    latestRootHash = 0;
    pendingSeekTick = null;
    pendingWorldDelta = null;
    soloReadyPending = readyGate;
    pausedByLegend = false;
    soloPendingBlueprints = [];
    inspectQuerySeq++;
    soundEngine.resetSession();
    hudRef?.showError(null);
    hudRef?.setPlacementFeedback(null);
    hudRef?.setTileInspection(null);
    hudRef?.resetMatchOverlay();
    hudRef?.clearTimelineBookmarks();
    renderer.setSessionConfig(config);
  };

  const roomClient = new RoomClient(host, {
    p2p: p2pEnabled,
    readStoredToken: readStoredRoomToken,
    writeStoredToken: writeStoredRoomToken,
    createTabChannel: createBrowserTabChannel,
    onPendingBlueprintsChange(blueprints) {
      renderer.setPendingBlueprints(blueprints);
    },
    onTeammateCursorsChange(cursors) {
      renderer.setTeammateCursors(cursors);
    },
    onPlacementFlashes(flashes) {
      renderer.addPlacementFlashes(flashes);
    },
    onSessionConfig(seed, config) {
      applySessionConfig(seed, config, false);
    },
    onPeerLinkStateChange(_peer, allPeers) {
      latestPeerLinks = allPeers;
    },
    onError(message) {
      hudRef?.showError(message);
    },
  });
  roomClientRef = roomClient;
  hostBridge.attach(roomClient);

  const computeNextSeed = (): number => generateRandomSeed(currentSeed);

  const startSession = (
    presetId: number,
    seed: number,
    readyGate: boolean,
    mapLayoutId: MapLayoutId = currentMapLayoutId,
  ): void => {
    if (roomClient.getState().phase !== 'disconnected') {
      roomClient.disconnect();
    }
    latestPeerLinks = [];
    applySessionConfig(
      seed,
      {
        ...getPresetConfig(presetId),
        mapLayoutId,
      },
      readyGate,
    );
    host.init(currentSeed, currentConfig, { clockMode: 'local', paused: readyGate });
  };

  const requestSessionChange = (options: {
    readonly presetId?: number;
    readonly mapLayoutId?: MapLayoutId;
    readonly seed?: number;
    readonly readyGate?: boolean;
    readonly onlyIfChanged?: boolean;
  }): void => {
    const presetId = resolvePresetId(options.presetId ?? currentPresetId);
    const mapLayoutId = options.mapLayoutId ?? currentMapLayoutId;
    const seed = options.seed ?? currentSeed;
    if (roomClient.isConnected()) {
      const coopState = roomClient.getState();
      if (coopState.role === 'host') {
        if (coopState.lobby.inLobby) {
          roomClient.sendLobbyConfig({
            presetId,
            mapLayoutId,
            playerCount: coopState.config.playerCount,
            seed,
          });
        } else {
          roomClient.sendHostReset({
            presetId,
            mapLayoutId,
            paused: true,
            seed,
          });
        }
      }
      return;
    }
    if (
      roomClient.isActiveOrConnecting() ||
      host.getTelemetry()?.clockMode === 'remote'
    ) {
      return;
    }
    if (
      options.onlyIfChanged === true &&
      presetId === currentPresetId &&
      mapLayoutId === currentMapLayoutId &&
      seed === currentSeed
    ) {
      return;
    }
    startSession(presetId, seed, options.readyGate ?? true, mapLayoutId);
  };

  const showCaughtError = (err: unknown): void => {
    hudRef?.showError(err instanceof Error ? err.message : String(err));
  };

  const joinCoopRoom = async (
    intent: CoopJoinIntent,
  ): Promise<InitialCoopJoinResult> => {
    soloReadyPending = false;
    pausedByLegend = false;
    clearSoloPendingBlueprints();
    hud.showError(null);
    try {
      await roomClient.connect(intent.roomId, {
        presetId: currentPresetId,
        mapLayoutId: currentMapLayoutId,
        seed: currentSeed,
        playerCount: intent.playerCount,
        waitingRoom: true,
        ...(intent.spectator ? { spectator: true } : {}),
        ...(intent.displayName !== undefined
          ? { displayName: intent.displayName }
          : {}),
      });
      if (roomClient.getState().role === 'spectator') {
        renderer.setTool('inspect');
      }
      return { ok: true };
    } catch (err: unknown) {
      const error = err instanceof Error ? err.message : String(err);
      hudRef?.showError(error);
      return { ok: false, error };
    }
  };

  const hud = new DevHud(shell, {
    onStartMatch() {
      if (roomClient.isActiveOrConnecting()) {
        return;
      }
      soundEngine.unlock();
      if (soloReadyPending) {
        soloReadyPending = false;
        pausedByLegend = false;
        flushSoloPendingBlueprints();
        host.setPaused(false);
      }
    },
    onTogglePause: togglePause,
    onLegendOpenChange(open) {
      if (open) {
        const tel = host.getTelemetry();
        const wasPaused = tel?.paused ?? false;
        if (
          !roomClient.isActiveOrConnecting() &&
          tel?.clockMode === 'local' &&
          !wasPaused &&
          latestHud.matchStatus === MATCH_STATUS_ACTIVE
        ) {
          pausedByLegend = true;
          host.setPaused(true);
        }
        return;
      }
      if (pausedByLegend) {
        pausedByLegend = false;
        const tel = host.getTelemetry();
        if (
          !roomClient.isActiveOrConnecting() &&
          tel?.clockMode === 'local' &&
          !soloReadyPending &&
          latestHud.matchStatus === MATCH_STATUS_ACTIVE
        ) {
          flushSoloPendingBlueprints();
          host.setPaused(false);
        }
      }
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
      if (
        roomClient.isActiveOrConnecting() ||
        host.getTelemetry()?.clockMode === 'remote'
      ) {
        return;
      }
      if (soloReadyPending) {
        soloReadyPending = false;
        pausedByLegend = false;
      }
      flushSoloPendingBlueprints();
      host.stepOnce();
    },
    onSelectPreset(presetId) {
      requestSessionChange({ presetId, onlyIfChanged: true });
    },
    onSelectMapLayout(layoutId) {
      requestSessionChange({ mapLayoutId: layoutId, onlyIfChanged: true });
    },
    onSetSeed(seed) {
      requestSessionChange({ seed: (seed >>> 0) || 1, onlyIfChanged: true });
    },
    onResetMap() {
      requestSessionChange({ seed: computeNextSeed() });
    },
    onRestartMatch() {
      requestSessionChange({ readyGate: false });
    },
    onNewSeedMatch() {
      requestSessionChange({ seed: computeNextSeed() });
    },
    onRewindRetry(targetTick) {
      pendingSeekTick = null;
      soloReadyPending = false;
      pausedByLegend = false;
      clearSoloPendingBlueprints();
      if (roomClient.isConnected()) {
        roomClient.requestRewind(targetTick, true, 'manual');
        return;
      }
      if (host.getTelemetry()?.clockMode === 'remote') {
        return;
      }
      host.branch(targetTick, true);
    },
    onContinueSandbox() {
      if (roomClient.isConnected()) {
        roomClient.sendContinueSandbox();
      }
    },
    onSpawnUnits(count) {
      const slot = roomClient.isConnected()
        ? roomClient.getState().slot
        : APP_CONFIG.localPlayerId;
      const cmds = buildMixedSpawnCommands(0, slot, count);
      if (roomClient.isConnected()) {
        roomClient.sendCommands(cmds);
        return;
      }
      if (host.getTelemetry()?.clockMode === 'remote') {
        return;
      }
      if (soloReadyPending) {
        soloReadyPending = false;
        pausedByLegend = false;
        flushSoloPendingBlueprints();
        host.setPaused(false);
      }
      host.enqueueBatch(cmds);
    },
    onClearUnits() {
      if (roomClient.isConnected()) {
        const slot = roomClient.getState().slot;
        roomClient.sendCommands([createClearUnitsCmd(0, 0, slot)]);
        return;
      }
      if (host.getTelemetry()?.clockMode === 'remote') {
        return;
      }
      host.enqueue(createClearUnitsCmd(0, 0, APP_CONFIG.localPlayerId));
    },
    onSelectTool(tool: CanvasToolMode) {
      if (roomClient.isConnected() && roomClient.getState().role === 'spectator') {
        return;
      }
      renderer.setTool(tool);
      emitHoveredCursor(tool, renderer.getSelectedBuilding());
    },
    onSelectBuilding(buildingId) {
      if (roomClient.isConnected() && roomClient.getState().role === 'spectator') {
        return;
      }
      renderer.setSelectedBuilding(buildingId);
      emitHoveredCursor('place', buildingId);
    },
    onCenterCamera() {
      renderer.centerOnCore();
    },
    onSeekTick(targetTick) {
      if (
        roomClient.isActiveOrConnecting() ||
        host.getTelemetry()?.clockMode === 'remote'
      ) {
        pendingSeekTick = null;
        return;
      }
      clearSoloPendingBlueprints();
      pendingSeekTick = targetTick;
    },
    onBranchAtTick(targetTick, reason) {
      pendingSeekTick = null;
      soloReadyPending = false;
      pausedByLegend = false;
      clearSoloPendingBlueprints();
      if (roomClient.isConnected()) {
        const effectiveReason =
          roomClient.getState().desyncAlert !== null
            ? 'desync'
            : (reason ?? 'manual');
        roomClient.requestRewind(targetTick, true, effectiveReason);
        return;
      }
      if (host.getTelemetry()?.clockMode === 'remote') {
        return;
      }
      host.branch(targetTick, true);
    },
    onJumpLive() {
      pendingSeekTick = null;
      soloReadyPending = false;
      pausedByLegend = false;
      clearSoloPendingBlueprints();
      if (host.getTelemetry()?.clockMode === 'remote') {
        return;
      }
      const maxTick = host.getTelemetry()?.maxRecordedTick ?? 0;
      host.seek(maxTick, false);
    },
    onJoinCoopRoom(intent) {
      void joinCoopRoom(intent);
    },
    onInviteFriends(intent) {
      void joinCoopRoom(intent);
    },
    onLobbyConfigChange(input) {
      if (roomClient.isConnected()) {
        roomClient.sendLobbyConfig(input);
      }
    },
    onLobbyReadyToggle(ready) {
      if (roomClient.isConnected()) {
        soundEngine.unlock();
        roomClient.sendLobbyReady(ready);
      }
    },
    onLobbyStart() {
      if (roomClient.isConnected()) {
        soundEngine.unlock();
        roomClient.sendLobbyStart();
      }
    },
    onReturnToLobby() {
      if (roomClient.isConnected()) {
        roomClient.sendReturnToLobby();
      }
    },
    onLeaveCoopRoom() {
      roomClient.disconnect();
      latestPeerLinks = [];
      startSession(currentPresetId, currentSeed, true);
    },
    onToggleP2p(enabled) {
      p2pEnabled = enabled;
      writePersistedP2pEnabled(enabled);
      roomClient.setP2pEnabled(enabled);
      latestPeerLinks = roomClient.getPeerLinkStates();
    },
    onApproveCoopRewind() {
      roomClient.approvePendingRewind();
    },
    onCancelOrDeclineCoopRewind() {
      roomClient.cancelOrDeclineRewind();
    },
    onDismissSafeSpot(safeSpotId) {
      roomClient.dismissSafeSpot(safeSpotId);
    },
    onExportBugBundle() {
      void roomClient
        .exportDesyncBugBundle()
        .then((bundle) => {
          const roomLabel = bundle.serverBundle.roomId || 'room';
          downloadJsonFile(
            `pylonfall-bug-bundle-${roomLabel}-t${bundle.clientTick}.json`,
            bundle,
          );
        })
        .catch(showCaughtError);
    },
    onExportReplay() {
      hud.showError(null);
      if (
        roomClient.isConnected() ||
        (host.getTelemetry()?.clockMode === 'remote' &&
          roomClient.getState().roomId !== null)
      ) {
        void roomClient
          .exportFullSwmrReplay()
          .then((result) => {
            downloadBinaryFile(
              `pylonfall-replay-s${result.seed}-t${result.tick}.swmr`,
              result.bytes,
            );
          })
          .catch(showCaughtError);
        return;
      }
      void host
        .exportState({ includeCommands: true })
        .then((exported) => {
          const replayBytes = exportSwmrReplayFromState(exported);
          downloadBinaryFile(
            `pylonfall-replay-s${currentSeed}-t${exported.tick}.swmr`,
            replayBytes,
          );
        })
        .catch(showCaughtError);
    },
    onImportReplayBytes(bytes) {
      hud.showError(null);
      try {
        const header = inspectSwmrHeader(bytes);
        if (header.simVersion !== SIM_VERSION) {
          hud.showError(
            `Replay uses archived sim v${header.simVersion} (active UI is v${SIM_VERSION}); archived sim bundles run headlessly only`,
          );
          return;
        }
        const replay = decodeSwmrReplay(bytes);
        if (roomClient.isActiveOrConnecting()) {
          roomClient.disconnect();
        }

        applySessionConfig(replay.seed, replay.config, false);
        hud.setTimelineOpen(true);

        host.init(currentSeed, currentConfig, {
          clockMode: 'local',
          paused: true,
        });
        if (replay.finalTick > 0) {
          host.pushRemoteCatchup(0, [
            {
              tick: replay.finalTick,
              commands: replay.commands,
            },
          ]);
        }
        void host
          .exportState()
          .then((exported) => {
            if ((exported.hashes.root >>> 0) !== (replay.claimedRootHash >>> 0)) {
              const actualHex = (exported.hashes.root >>> 0)
                .toString(16)
                .padStart(8, '0');
              const claimedHex = (replay.claimedRootHash >>> 0)
                .toString(16)
                .padStart(8, '0');
              hud.showError(
                `Imported replay rootHash mismatch at tick ${replay.finalTick} (got 0x${actualHex}, claimed 0x${claimedHex})`,
              );
            }
          })
          .catch(showCaughtError);
      } catch (err: unknown) {
        showCaughtError(err);
      }
    },
  });
  hudRef = hud;

  const onWindowKeyDown = (event: KeyboardEvent): void => {
    if (isEditableKeyTarget(event.target)) {
      if (event.code === 'Escape') {
        event.stopImmediatePropagation();
      }
      return;
    }
    if (event.repeat || event.ctrlKey || event.metaKey || event.altKey) {
      return;
    }
    if (event.code === 'KeyM') {
      event.preventDefault();
      soundEngine.unlock();
      soundEngine.toggleMute();
      return;
    }
    if (event.code === 'KeyL' && !hud.isMatchDialogOpen()) {
      event.preventDefault();
      hud.toggleLegendDrawer();
      return;
    }
    if (event.code === 'Escape' && !hud.isMatchDialogOpen()) {
      if (hud.isAnyPopoverOpen()) {
        event.stopImmediatePropagation();
        return;
      }
      if (hud.isHotbarCardVisible()) {
        event.preventDefault();
        event.stopImmediatePropagation();
        hud.hideHotbarCard();
        return;
      }
      if (hud.isLegendDrawerOpen()) {
        event.preventDefault();
        event.stopImmediatePropagation();
        hud.setLegendDrawerOpen(false);
        return;
      }
      if (hud.isTimelineOpen()) {
        event.preventDefault();
        event.stopImmediatePropagation();
        hud.setTimelineOpen(false);
        return;
      }
      if (hud.isDevDrawerOpen()) {
        event.preventDefault();
        event.stopImmediatePropagation();
        hud.setDevDrawerOpen(false);
        return;
      }
      const cancelled = renderer.cancelActiveInteraction();
      if (renderer.getTool() !== 'inspect') {
        event.preventDefault();
        event.stopImmediatePropagation();
        renderer.setTool('inspect');
        return;
      }
      if (cancelled) {
        event.preventDefault();
      }
      event.stopImmediatePropagation();
      return;
    }
    if (event.code === 'Backquote' && !hud.isMatchDialogOpen()) {
      event.preventDefault();
      hud.toggleDevDrawer();
    }
  };
  let stopObservingChrome: (() => void) | null = null;
  let resizeListenerAttached = false;
  let viewportSyncRafId = 0;

  const syncHudSafeInsets = (): void => {
    if (disposed) return;
    renderer.setHudSafeInsets(hud.getHudSafeInsets());
  };

  const onViewportOrOrientationChange = (): void => {
    if (disposed) return;
    syncHudSafeInsets();
    if (viewportSyncRafId !== 0) {
      window.cancelAnimationFrame(viewportSyncRafId);
    }
    viewportSyncRafId = window.requestAnimationFrame(() => {
      viewportSyncRafId = 0;
      syncHudSafeInsets();
    });
  };

  const onVisibilityChange = (): void => {
    if (disposed || document.visibilityState !== 'hidden') return;
    if (roomClient.isActiveOrConnecting()) return;
    const tel = host.getTelemetry();
    if (
      tel?.clockMode !== 'local' ||
      tel.paused ||
      soloReadyPending ||
      latestHud.matchStatus !== MATCH_STATUS_ACTIVE
    ) {
      return;
    }
    pausedByLegend = false;
    host.setPaused(true);
  };

  const presentationDriver = new PresentationDriver<
    SwarmWorldDelta,
    SwarmHudTelemetry
  >({
    source: host,
    onBeforeRender(info) {
      // Coalesce rapid scrubber drags to at most 1 seek message per animation frame
      if (pendingSeekTick !== null) {
        const target = pendingSeekTick;
        pendingSeekTick = null;
        if (!roomClient.isActiveOrConnecting()) {
          host.seek(target, true);
        }
      }
      renderer.updateCamera(info.dtSec);
    },
    onRender(frame, alpha) {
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
    },
    onIdle() {
      renderer.renderIdle();
    },
    onRenderError(err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error('Render loop error:', err);
      hud.showError(`Renderer error: ${message}`);
    },
    onAfterRender(info, telemetry) {
      hud.update({
        fps: info.fps,
        backendName: renderer.getBackendName(),
        presetId: currentPresetId,
        mapLayoutId: currentMapLayoutId,
        playerCount: currentConfig.playerCount,
        maxUnits: currentConfig.maxUnits,
        seed: currentSeed,
        activeTool: renderer.getTool(),
        selectedBuildingId: renderer.getSelectedBuilding(),
        credits: latestHud.credits,
        reservedCredits: computeReservedBlueprintCredits(
          roomClient.isActiveOrConnecting()
            ? roomClient.getPendingBlueprints()
            : soloPendingBlueprints,
          currentConfig,
        ),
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
        nextBurstIndex: latestHud.nextBurstIndex,
        muted: soundEngine.isMuted(),
        shakeEnabled,
        soloReadyPending,
        pausedByLegend,
        rootHash: latestRootHash,
        telemetry,
        coopState: roomClient.getState(),
        p2pEnabled,
        peerLinks: latestPeerLinks,
      });
    },
  });

  const disposeApp = (): void => {
    if (disposed) return;
    disposed = true;
    inspectQuerySeq++;
    stopObservingChrome?.();
    stopObservingChrome = null;
    if (viewportSyncRafId !== 0) {
      window.cancelAnimationFrame(viewportSyncRafId);
      viewportSyncRafId = 0;
    }
    if (resizeListenerAttached) {
      window.removeEventListener('resize', onViewportOrOrientationChange);
      window.removeEventListener('orientationchange', onViewportOrOrientationChange);
      window.visualViewport?.removeEventListener('resize', onViewportOrOrientationChange);
      resizeListenerAttached = false;
    }
    document.removeEventListener('visibilitychange', onVisibilityChange);
    window.removeEventListener('keydown', onWindowKeyDown);
    window.removeEventListener('pointerdown', onFirstUserGesture, { capture: true });
    window.removeEventListener('keydown', onFirstUserGesture, { capture: true });
    delete window.__pfAudioProbe;
    presentationDriver.dispose();
    hostBridge.detach();
    roomClient.dispose();
    soundEngine.dispose();
    hud.dispose();
    renderer.dispose();
    host.dispose();
    shell.remove();
  };

  window.addEventListener('keydown', onWindowKeyDown);
  document.addEventListener('visibilitychange', onVisibilityChange);

  try {
    await renderer.init();
  } catch (err: unknown) {
    disposeApp();
    throw err;
  }
  if (isCancelled?.() === true) {
    disposeApp();
    return { dispose: () => undefined };
  }

  syncHudSafeInsets();
  stopObservingChrome = hud.observeChromeLayout(syncHudSafeInsets);
  window.addEventListener('resize', onViewportOrOrientationChange);
  window.addEventListener('orientationchange', onViewportOrOrientationChange);
  window.visualViewport?.addEventListener('resize', onViewportOrOrientationChange);
  resizeListenerAttached = true;

  const initialRoomParam = initialSearchParams.get('room');
  const rawSpectatorParam = initialSearchParams.get('spectator');
  const initialSpectator =
    rawSpectatorParam === '1' || rawSpectatorParam === 'true';
  if (initialSpectator) {
    hud.setCoopSpectatorDraft(true);
  }
  void bootstrapInitialSession({
    initialRoomParam,
    initialSpectator,
    setCoopRoomDraft: (roomId) => hud.setCoopRoomDraft(roomId),
    joinCoopRoom: (roomId, spectator) =>
      joinCoopRoom(hud.buildCoopJoinIntent(roomId, spectator)),
    startSoloSession: () => startSession(currentPresetId, currentSeed, true),
    showError: (message) => hud.showError(message),
    isDisposed: () => disposed,
    isRoomActiveOrConnecting: () => roomClient.isActiveOrConnecting(),
  });

  presentationDriver.start();

  return { dispose: disposeApp };
}

const appRoot =
  typeof document !== 'undefined' ? document.getElementById('app') : null;
let activeHandle: AppRuntimeHandle | null = null;
let mountCancelled = false;

if (appRoot !== null) {
  void mountApp(appRoot, () => mountCancelled)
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
