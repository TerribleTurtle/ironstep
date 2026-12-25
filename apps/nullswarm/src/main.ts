import {
  HapticController,
  PresentationDriver,
  WorkerHost,
  isPrimaryPointerButton,
  tryReleasePointerCapture,
  trySetPointerCapture,
} from '@terribleturtles/ironstep/runtime';
import { FX_STRIDE_I32, InputDeltaTracker } from '@terribleturtles/ironstep/sim';
import { NullSwarmSoundEngine } from './game/audio/soundEngine.ts';
import { isValidRoomId } from './game/net/protocol.ts';
import {
  NULLSWARM_P2P_STORAGE_KEY,
  NullSwarmRoomClient,
  resolveNullSwarmP2pPreference,
} from './game/net/roomClient.ts';
import type {
  NullSwarmRoomState,
  PeerLinkState,
  TabBroadcastChannel,
} from './game/net/roomClient.ts';
import { PixiNullSwarmRenderer } from './game/render/pixiRenderer.ts';
import { BUILTIN_THEME_PACKS } from './game/render/theme.ts';
import {
  ACTION_DASH,
  ACTION_DRAFT_MASK,
  ACTION_DRAFT_SHIFT,
  ACTION_SYSTEM_REBOOT,
  FX_KIND_DASH,
  FX_KIND_REBOOT_EMP,
  FX_KIND_RUNNER_HIT,
  INPUT_DOWN,
  INPUT_EDGE_MASK,
  INPUT_LEFT,
  INPUT_MOVE_MASK,
  INPUT_RIGHT,
  INPUT_UP,
  MATCH_STATUS_ACTIVE,
  SIM_TICK_HZ,
  STAGE_LAYOUT_CORRIDOR_H,
  STAGE_LAYOUT_LABELS,
  createDefaultNullSwarmConfig,
  createInputDeltaCmd,
} from './game/sim/config.ts';
import type {
  NullSwarmCommand,
  NullSwarmConfig,
  NullSwarmHudTelemetry,
  NullSwarmWorldDelta,
  StageLayoutId,
} from './game/sim/config.ts';
import { shouldAutoPauseForDraft } from './game/sim/draft.ts';
import {
  exportNswmReplayFromState,
  verifyNswmReplay,
} from './game/sim/replay.ts';
import { NullSwarmHud } from './ui/Hud.ts';
import {
  normalizeLastSeenCrateTick,
  parseStageQueryParam,
  shouldTriggerCrateReveal,
} from './ui/hudHelpers.ts';
import {
  combineMoveMasks,
  computeMouseSteerMoveMask,
} from './ui/TouchControls.ts';

interface NullSwarmAudioProbe {
  readonly getState: () => 'uninitialized' | 'suspended' | 'running' | 'closed';
  readonly triggerProbeCue: () => boolean;
  readonly samplePeak: () => number;
}

declare global {
  interface Window {
    __nsAudioProbe?: NullSwarmAudioProbe;
  }
}

const ROOM_TOKEN_STORAGE_PREFIX = 'nullswarm.room.token.' as const;
const MOUSE_STEER_STORAGE_KEY = 'nullswarm.input.mouseSteer' as const;

function generateSeed(): number {
  if (
    typeof globalThis.crypto !== 'undefined' &&
    typeof globalThis.crypto.getRandomValues === 'function'
  ) {
    const buf = new Uint32Array(1);
    globalThis.crypto.getRandomValues(buf);
    const value = (buf[0] ?? 0) >>> 0;
    if (value !== 0) return value;
  }
  return ((Date.now() >>> 0) ^ 0x9e3779b9) >>> 0 || 1;
}

function parseQuerySeed(): number | null {
  try {
    const raw = new URLSearchParams(window.location.search).get('seed');
    if (raw === null || raw.trim() === '') return null;
    const parsed = Number.parseInt(raw.trim(), 10);
    if (!Number.isFinite(parsed) || parsed <= 0) return null;
    return parsed >>> 0;
  } catch {
    return null;
  }
}

function parseQueryRoom(): string | null {
  try {
    const raw = new URLSearchParams(window.location.search).get('room');
    if (raw === null) return null;
    const trimmed = raw.trim();
    return isValidRoomId(trimmed) ? trimmed : null;
  } catch {
    return null;
  }
}

function parseQueryAutostart(): boolean {
  try {
    return new URLSearchParams(window.location.search).get('autostart') === '1';
  } catch {
    return false;
  }
}

function readStoredMouseSteer(): boolean {
  try {
    const raw = window.localStorage.getItem(MOUSE_STEER_STORAGE_KEY);
    if (raw === '0') return false;
    if (raw === '1') return true;
  } catch {
    // Ignore storage access errors
  }
  return true;
}

function writeStoredMouseSteer(enabled: boolean): void {
  try {
    window.localStorage.setItem(MOUSE_STEER_STORAGE_KEY, enabled ? '1' : '0');
  } catch {
    // Ignore storage access errors
  }
}

function readStoredP2pRaw(): string | null {
  try {
    return window.localStorage.getItem(NULLSWARM_P2P_STORAGE_KEY);
  } catch {
    return null;
  }
}

function writeStoredP2p(enabled: boolean): void {
  try {
    window.localStorage.setItem(NULLSWARM_P2P_STORAGE_KEY, enabled ? '1' : '0');
  } catch {
    // Ignore storage access errors
  }
}

function readStoredToken(roomId: string): string | null {
  try {
    return window.sessionStorage.getItem(`${ROOM_TOKEN_STORAGE_PREFIX}${roomId}`);
  } catch {
    return null;
  }
}

function writeStoredToken(roomId: string, token: string): void {
  try {
    window.sessionStorage.setItem(`${ROOM_TOKEN_STORAGE_PREFIX}${roomId}`, token);
  } catch {
    // Ignore restricted storage cleanly
  }
}

function createTabChannel(channelName: string): TabBroadcastChannel | null {
  if (typeof BroadcastChannel === 'undefined') {
    return null;
  }
  try {
    return new BroadcastChannel(channelName);
  } catch {
    return null;
  }
}

function isEditableElement(target: EventTarget | null): boolean {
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

function downloadNswm(filename: string, bytes: Uint8Array): void {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy], { type: 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function downloadDiagnosticJson(filename: string, jsonText: string): void {
  const blob = new Blob([jsonText], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function mapKeyToMoveBit(code: string): number {
  switch (code) {
    case 'KeyW':
    case 'ArrowUp':
      return INPUT_UP;
    case 'KeyS':
    case 'ArrowDown':
      return INPUT_DOWN;
    case 'KeyA':
    case 'ArrowLeft':
      return INPUT_LEFT;
    case 'KeyD':
    case 'ArrowRight':
      return INPUT_RIGHT;
    default:
      return 0;
  }
}

export function mountApp(mountEl: HTMLElement): () => void {
  let latestHud: NullSwarmHudTelemetry | undefined;
  let latestRoomState: NullSwarmRoomState | null = null;
  let latestPeerLinks: readonly PeerLinkState[] = [];
  const lastPeerStatuses = new Map<number, PeerLinkState['status']>();
  let currentSeed = parseQuerySeed() ?? generateSeed();
  let currentStageLayout: StageLayoutId =
    parseStageQueryParam(window.location.search) ?? STAGE_LAYOUT_CORRIDOR_H;
  let mouseSteerEnabled = readStoredMouseSteer();
  let p2pEnabled = resolveNullSwarmP2pPreference(
    window.location.search,
    readStoredP2pRaw(),
  );
  let themeIndex = 0;

  let paused = false;
  let lastSeenCrateTick = -1;
  let lastRollbackCount = 0;
  let lastSpeculativeHapticTick = -1;
  let pendingMatchEndTick = -1;
  let pendingConfirmedRebootHapticTick = -1;
  let wasInLobby = false;
  let lastRoomPhase: NullSwarmRoomState['phase'] = 'disconnected';

  let keyMoveMask = 0;
  let touchMoveMask = 0;
  let mouseMoveMask = 0;
  let activeMousePointerId: number | null = null;

  let localSeq = 1;
  let disposed = false;

  const sound = new NullSwarmSoundEngine();
  const haptics = new HapticController({
    isMuted: () => sound.isMuted(),
  });
  const inputTracker = new InputDeltaTracker({
    heldMask: INPUT_MOVE_MASK,
    edgeMask: INPUT_EDGE_MASK,
  });

  const worker = new Worker(new URL('./game/worker.ts', import.meta.url), {
    type: 'module',
  });

  let roomClient: NullSwarmRoomClient | null = null;

  function isCoopActive(): boolean {
    return roomClient !== null && roomClient.isActiveOrConnecting();
  }

  function getLocalSlot(): number {
    return latestRoomState !== null && latestRoomState.phase === 'connected'
      ? latestRoomState.slot
      : 1;
  }

  function isInCoopLobby(): boolean {
    return (
      latestRoomState !== null &&
      latestRoomState.phase === 'connected' &&
      latestRoomState.lobby.inLobby
    );
  }

  function connectToRoom(
    roomId: string,
    playerCount: number,
    stageLayout: StageLayoutId,
    seed?: number,
  ): void {
    sound.unlock();
    if (!isValidRoomId(roomId)) {
      hud.setStatusMessage('Invalid room ID (use 3-32 letters, numbers, - or _)');
      syncSoloPauseState();
      return;
    }
    if (roomClient === null) return;
    lastSeenCrateTick = -1;
    lastRollbackCount = 0;
    lastSpeculativeHapticTick = -1;
    pendingMatchEndTick = -1;
    pendingConfirmedRebootHapticTick = -1;
    latestPeerLinks = [];
    lastPeerStatuses.clear();
    clearAllMoveInputs();
    inputTracker.reset(0);
    hud.scorecardDialog.reset();
    hud.resetCrateBanner();
    hud.resetDraftSuppression();
    renderer.resetVisualEffects();
    sound.resetSession();
    hud.setDefaultRoomId(roomId);
    hud.setStatusMessage(`Joining room ${roomId}...`);
    void roomClient
      .connect(roomId, {
        waitingRoom: true,
        playerCount,
        stageLayout,
        ...(seed !== undefined ? { seed: seed >>> 0 } : {}),
      })
      .then((state) => {
        if (state.phase !== 'connected') {
          return;
        }
        renderer.setFocusSlot(state.slot);
        hud.setStatusMessage(
          `Connected to ${roomId} as P${state.slot} (${STAGE_LAYOUT_LABELS[state.config.stageLayout]})`,
        );
      })
      .catch((err: unknown) => {
        hud.setStatusMessage(
          `Room error: ${err instanceof Error ? err.message : String(err)}`,
        );
        syncSoloPauseState();
      });
  }

  function syncHeldMoveMask(): void {
    const combined = combineMoveMasks(keyMoveMask, touchMoveMask, mouseMoveMask);
    inputTracker.setHeld(combined);
    flushInputDelta();
  }

  function releaseMouseSteer(): void {
    if (activeMousePointerId !== null) {
      tryReleasePointerCapture(hud.stageEl, activeMousePointerId);
      activeMousePointerId = null;
    }
    hud.stageEl.removeAttribute('data-mouse-steering');
    if (mouseMoveMask !== 0) {
      mouseMoveMask = 0;
      syncHeldMoveMask();
    }
  }

  function clearAllMoveInputs(): void {
    keyMoveMask = 0;
    touchMoveMask = 0;
    releaseMouseSteer();
    hud.touchControls.reset();
    inputTracker.setHeld(0);
    flushInputDelta();
  }

  function syncSoloPauseState(): void {
    if (isCoopActive()) {
      hud.update(
        latestHud,
        paused,
        getLocalSlot(),
        latestRoomState,
        currentSeed,
        true,
        latestPeerLinks,
      );
      return;
    }
    // First allow hud.update to surface any queued solo draft now that a higher modal closed
    hud.update(
      latestHud,
      paused,
      1,
      latestRoomState,
      currentSeed,
      true,
      latestPeerLinks,
    );
    const shouldPause = hud.isAnyModalOpen();
    if (paused !== shouldPause) {
      paused = shouldPause;
      host.setPaused(shouldPause);
      hud.update(
        latestHud,
        paused,
        1,
        latestRoomState,
        currentSeed,
        true,
        latestPeerLinks,
      );
    }
  }

  function submitDraftPick(choice: 1 | 2 | 3): void {
    if (latestHud === undefined) return;
    const localSlot = getLocalSlot();
    const localRunner =
      latestHud.runners.find((r) => r.slot === localSlot) ?? latestHud.runners[0];
    if (localRunner === undefined || localRunner.pendingDrafts <= 0) {
      return;
    }
    sound.unlock();
    sound.play('draft_pick');
    haptics.trigger('medium');
    inputTracker.setEdgeField(ACTION_DRAFT_MASK, choice << ACTION_DRAFT_SHIFT);
    flushInputDelta();
    if (!isCoopActive()) {
      hud.closeSoloDraftForPick(latestHud.tick);
      syncSoloPauseState();
    }
  }

  function exportCurrentReplay(): void {
    void (async () => {
      try {
        if (roomClient !== null && roomClient.isConnected()) {
          const exported = await roomClient.exportFullReplay();
          downloadNswm(`nullswarm-room-t${exported.tick}.nswm`, exported.bytes);
          const msg = `Exported room .nswm (${exported.bytes.byteLength} B · t=${exported.tick})`;
          hud.setStatusMessage(msg);
          hud.scorecardDialog.setReplayStatus(msg, true);
          return;
        }
        const exported = await host.exportState({ includeCommands: true });
        const executedCommands = (exported.commands ?? []).filter(
          (cmd) => cmd.tick <= exported.tick,
        );
        const bytes = exportNswmReplayFromState({
          ...exported,
          commands: executedCommands,
        });
        downloadNswm(`nullswarm-solo-t${exported.tick}.nswm`, bytes);
        const msg = `Exported solo .nswm (${bytes.byteLength} B · t=${exported.tick})`;
        hud.setStatusMessage(msg);
        hud.scorecardDialog.setReplayStatus(msg, true);
      } catch (err: unknown) {
        const msg = `Export failed: ${err instanceof Error ? err.message : String(err)}`;
        hud.setStatusMessage(msg);
        hud.scorecardDialog.setReplayStatus(msg, false);
      }
    })();
  }

  function exportCurrentDiagnostics(): void {
    if (roomClient === null || !roomClient.isConnected()) {
      hud.setStatusMessage('Join a co-op room to export diagnostics');
      return;
    }
    const activeClient = roomClient;
    void (async () => {
      try {
        const bundle = await activeClient.exportDesyncBugBundle();
        const jsonText = JSON.stringify(bundle, null, 2);
        const roomLabel = bundle.serverBundle.roomId || 'room';
        downloadDiagnosticJson(
          `nullswarm-diag-${roomLabel}-t${bundle.clientTick}.json`,
          jsonText,
        );
        if (
          typeof navigator !== 'undefined' &&
          navigator.clipboard !== undefined &&
          typeof navigator.clipboard.writeText === 'function'
        ) {
          void navigator.clipboard.writeText(jsonText).catch(() => {});
        }
        const sub = bundle.desyncSubsystem ?? 'nominal';
        hud.setStatusMessage(
          `Exported diagnostics (${roomLabel} · t=${bundle.clientTick} · ${sub})`,
        );
      } catch (err: unknown) {
        hud.setStatusMessage(
          `Diagnostics export failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    })();
  }

  function handleVerifyReplayBytes(bytes: Uint8Array, filename: string): void {
    try {
      const result = verifyNswmReplay(bytes);
      const hex = `0x${(result.actualHash >>> 0).toString(16).padStart(8, '0')}`;
      if (result.verified) {
        const msg = `VERIFIED ${filename} · t=${result.finalTick} · ${result.totalKills} kills · Lvl ${result.teamLevel} · ${result.totalReboots} reboots · ${hex}`;
        hud.setStatusMessage(msg);
        hud.scorecardDialog.setReplayStatus(msg, true);
      } else {
        const expHex = `0x${(result.expectedHash >>> 0).toString(16).padStart(8, '0')}`;
        const msg = `MISMATCH ${filename} · expected ${expHex} got ${hex}`;
        hud.setStatusMessage(msg);
        hud.scorecardDialog.setReplayStatus(msg, false);
      }
    } catch (err: unknown) {
      const msg = `Invalid .nswm (${filename}): ${err instanceof Error ? err.message : String(err)}`;
      hud.setStatusMessage(msg);
      hud.scorecardDialog.setReplayStatus(msg, false);
    }
  }

  const hud = new NullSwarmHud(mountEl, {
    onDeployStage: (stageLayout, seed) => {
      sound.unlock();
      roomClient?.disconnect();
      latestRoomState = null;
      latestPeerLinks = [];
      lastPeerStatuses.clear();
      wasInLobby = false;
      lastRoomPhase = 'disconnected';
      currentStageLayout = stageLayout;
      startSoloSession(seed, stageLayout, false);
    },
    onStagePickerCancel: () => {
      syncSoloPauseState();
    },
    onPauseMenuOpenChange: (open) => {
      if (open) {
        clearAllMoveInputs();
      }
      syncSoloPauseState();
    },
    onCrateDialogClose: () => {
      syncSoloPauseState();
    },
    onReboot: () => {
      sound.unlock();
      inputTracker.triggerEdge(ACTION_SYSTEM_REBOOT);
      flushInputDelta();
    },
    onDash: () => {
      sound.unlock();
      inputTracker.triggerEdge(ACTION_DASH);
      flushInputDelta();
    },
    onTouchMoveMask: (moveMask) => {
      sound.unlock();
      touchMoveMask = moveMask & INPUT_MOVE_MASK;
      syncHeldMoveMask();
    },
    onTogglePause: () => {
      sound.unlock();
      if (isInCoopLobby()) {
        return;
      }
      if (isCoopActive()) {
        if (roomClient !== null && roomClient.isConnected()) {
          roomClient.sendPause(!paused);
        }
      } else if (hud.isPauseMenuOpen()) {
        hud.closePauseMenu();
      } else {
        hud.openPauseMenu(false);
      }
    },
    onToggleMute: () => {
      sound.unlock();
      const nextMuted = sound.toggleMute();
      hud.setAudioMutePressed(nextMuted);
    },
    onToggleShake: () => {
      sound.unlock();
      const nextShake = renderer.toggleShake();
      hud.setShakePressed(nextShake);
    },
    onToggleMouseSteer: () => {
      sound.unlock();
      mouseSteerEnabled = !mouseSteerEnabled;
      writeStoredMouseSteer(mouseSteerEnabled);
      if (!mouseSteerEnabled) {
        releaseMouseSteer();
      }
      hud.setMouseSteerPressed(mouseSteerEnabled);
    },
    onCycleTheme: () => {
      sound.unlock();
      themeIndex = (themeIndex + 1) % BUILTIN_THEME_PACKS.length;
      const nextPack = BUILTIN_THEME_PACKS[themeIndex] ?? BUILTIN_THEME_PACKS[0];
      if (nextPack !== undefined) {
        renderer.setThemePack(nextPack);
        hud.setThemeName(nextPack.name);
        hud.setStatusMessage(`Theme: ${nextPack.name}`);
      }
    },
    onOpenScorecard: () => {
      sound.unlock();
      if (latestHud === undefined) return;
      const coop = isCoopActive();
      const isHost =
        latestRoomState !== null &&
        latestRoomState.phase === 'connected' &&
        latestRoomState.role === 'host';
      clearAllMoveInputs();
      hud.scorecardDialog.openManual({
        hud: latestHud,
        localSlot: getLocalSlot(),
        seed: currentSeed,
        isCoop: coop,
        isHost,
      });
      syncSoloPauseState();
    },
    onResumeFromScorecard: () => {
      syncSoloPauseState();
    },
    onRetrySameSeed: () => {
      sound.unlock();
      roomClient?.disconnect();
      latestRoomState = null;
      latestPeerLinks = [];
      lastPeerStatuses.clear();
      wasInLobby = false;
      lastRoomPhase = 'disconnected';
      startSoloSession(currentSeed, currentStageLayout, false);
    },
    onRestartSolo: () => {
      sound.unlock();
      roomClient?.disconnect();
      latestRoomState = null;
      latestPeerLinks = [];
      lastPeerStatuses.clear();
      wasInLobby = false;
      lastRoomPhase = 'disconnected';
      startSoloSession(generateSeed(), currentStageLayout, false);
    },
    onExportReplay: () => {
      sound.unlock();
      exportCurrentReplay();
    },
    onVerifyReplayBytes: handleVerifyReplayBytes,
    onJoinRoom: (roomId, playerCount, stageLayout) => {
      connectToRoom(roomId, playerCount, stageLayout, currentSeed);
    },
    onInviteFriends: (roomId, playerCount, stageLayout, seed) => {
      connectToRoom(roomId, playerCount, stageLayout, seed);
    },
    onLobbyConfigChange: (input) => {
      sound.unlock();
      if (roomClient !== null && roomClient.isConnected()) {
        roomClient.sendLobbyConfig(input);
      }
    },
    onLobbyReadyToggle: (ready) => {
      sound.unlock();
      if (roomClient !== null && roomClient.isConnected()) {
        roomClient.sendLobbyReady(ready);
      }
    },
    onLobbyStart: () => {
      sound.unlock();
      if (roomClient !== null && roomClient.isConnected()) {
        roomClient.sendLobbyStart();
      }
    },
    onLeaveLobby: () => {
      sound.unlock();
      roomClient?.disconnect();
      latestRoomState = null;
      latestPeerLinks = [];
      lastPeerStatuses.clear();
      wasInLobby = false;
      lastRoomPhase = 'disconnected';
      startSoloSession(currentSeed, currentStageLayout, true);
      hud.openStagePicker(currentStageLayout, currentSeed, true);
      hud.setStatusMessage('Returned to Solo staging');
    },
    onReturnToLobby: () => {
      sound.unlock();
      if (roomClient !== null && roomClient.isConnected()) {
        roomClient.sendReturnToLobby();
      }
    },
    onLeaveRoom: () => {
      roomClient?.disconnect();
      latestRoomState = null;
      latestPeerLinks = [];
      lastPeerStatuses.clear();
      wasInLobby = false;
      lastRoomPhase = 'disconnected';
      startSoloSession(generateSeed(), currentStageLayout, false);
      hud.setStatusMessage('Returned to 1P solo');
    },
    onToggleP2p: (enabled) => {
      sound.unlock();
      p2pEnabled = enabled;
      writeStoredP2p(enabled);
      hud.setP2pEnabled(enabled);
      roomClient?.setP2pEnabled(enabled);
      latestPeerLinks = roomClient?.getPeerLinkStates() ?? [];
      hud.update(
        latestHud,
        paused,
        getLocalSlot(),
        latestRoomState,
        currentSeed,
        true,
        latestPeerLinks,
      );
    },
    onRewindSafeSpot: (tick) => {
      if (roomClient !== null && roomClient.isConnected()) {
        roomClient.requestRewind(tick, false, 'safe_spot');
        hud.setStatusMessage(`Proposed Safe-Spot rewind to tick ${tick}`);
      }
    },
    onExportDiagnostics: () => {
      sound.unlock();
      exportCurrentDiagnostics();
    },
    onPickDraft: (choice) => {
      submitDraftPick(choice);
    },
  });

  const renderer = new PixiNullSwarmRenderer(hud.stageEl);
  hud.setAudioMutePressed(sound.isMuted());
  hud.setShakePressed(renderer.isShakeEnabled());
  hud.setMouseSteerPressed(mouseSteerEnabled);
  hud.setThemeName(renderer.getThemePack().name);
  hud.setP2pEnabled(p2pEnabled);

  const queryRoom = parseQueryRoom();
  if (queryRoom !== null) {
    hud.setDefaultRoomId(queryRoom);
  }

  window.__nsAudioProbe = {
    getState: () => sound.getBackendState(),
    triggerProbeCue: () => sound.play('draft_pick'),
    samplePeak: () => sound.sampleOutputPeak(),
  };

  const host = new WorkerHost<
    NullSwarmConfig,
    NullSwarmCommand,
    NullSwarmWorldDelta,
    NullSwarmHudTelemetry
  >(worker, {
    tickHz: SIM_TICK_HZ,
    onFrame: (frame, telemetry, frameKind) => {
      latestHud = frame.meta.hud;
      const coop = isCoopActive();
      const isRollback = telemetry.clockMode === 'rollback';
      const effectiveConfirmedTick = isRollback
        ? (telemetry.confirmedTick ?? 0)
        : frame.meta.tick;
      paused = coop ? telemetry.paused : telemetry.paused || hud.isAnyModalOpen();
      const localSlot = getLocalSlot();

      if (isRollback) {
        const rbCount = telemetry.rollback?.rollbackCount ?? 0;
        if (rbCount > lastRollbackCount) {
          lastRollbackCount = rbCount;
          renderer.markRollbackCorrection();
          sound.invalidateSpeculativeAfter(effectiveConfirmedTick);
          if (pendingConfirmedRebootHapticTick > effectiveConfirmedTick) {
            pendingConfirmedRebootHapticTick = -1;
          }
        }
      }

      if (frameKind !== 'live') {
        lastSpeculativeHapticTick = frame.meta.tick;
        pendingMatchEndTick = -1;
        pendingConfirmedRebootHapticTick = -1;
        sound.syncWatermark(
          frame.meta.tick,
          latestHud?.matchStatus ?? MATCH_STATUS_ACTIVE,
        );
      }

      if (latestHud !== undefined) {
        // Clamp crate reveal watermark after System Reboot rewinds so past crates never re-pop
        lastSeenCrateTick = normalizeLastSeenCrateTick(
          lastSeenCrateTick,
          latestHud.tick,
          latestHud.lastCrateReveal,
        );

        // Gate Supply Crate reveals to confirmed ticks in rollback mode so mispredicted pickups never pop phantom modals
        if (
          latestHud.matchStatus === MATCH_STATUS_ACTIVE &&
          shouldTriggerCrateReveal(
            latestHud.lastCrateReveal,
            localSlot,
            lastSeenCrateTick,
          ) &&
          latestHud.lastCrateReveal !== null &&
          latestHud.lastCrateReveal.tick <= effectiveConfirmedTick
        ) {
          lastSeenCrateTick = latestHud.lastCrateReveal.tick;
          if (!coop && latestHud.runners.length === 1) {
            clearAllMoveInputs();
            hud.openCrateReveal(latestHud.lastCrateReveal, false);
            paused = true;
            host.setPaused(true);
          } else {
            hud.openCrateReveal(latestHud.lastCrateReveal, true);
          }
        }
      }

      if (latestHud === undefined || latestHud.matchStatus === MATCH_STATUS_ACTIVE) {
        pendingMatchEndTick = -1;
      } else if (pendingMatchEndTick < 0 || latestHud.tick < pendingMatchEndTick) {
        pendingMatchEndTick = latestHud.tick;
      }

      const isMatchEndConfirmed =
        latestHud === undefined ||
        latestHud.matchStatus === MATCH_STATUS_ACTIVE ||
        (pendingMatchEndTick >= 0 && effectiveConfirmedTick >= pendingMatchEndTick);

      hud.update(
        latestHud,
        paused,
        localSlot,
        latestRoomState,
        currentSeed,
        isMatchEndConfirmed,
        latestPeerLinks,
      );

      // 1P solo: pause immediately whenever a modal (such as Level-Up Draft or Scorecard) opens
      if (latestHud !== undefined && !coop) {
        const localRunner =
          latestHud.runners.find((r) => r.slot === localSlot) ??
          latestHud.runners[0];
        const wantsDraftPause =
          hud.isSoloDraftOpen() &&
          shouldAutoPauseForDraft(
            latestHud.runners.length,
            coop,
            localRunner?.pendingDrafts ?? 0,
          );
        if ((wantsDraftPause || hud.isAnyModalOpen()) && !paused) {
          clearAllMoveInputs();
          paused = true;
          host.setPaused(true);
          hud.update(
            latestHud,
            paused,
            localSlot,
            latestRoomState,
            currentSeed,
            isMatchEndConfirmed,
            latestPeerLinks,
          );
        }
      }

      if (coop && roomClient !== null) {
        roomClient.notifySimFrame(
          telemetry.sessionId,
          frame.meta.tick,
          frame.meta.branchId,
          frame.meta.hashes,
          latestHud?.matchStatus ?? MATCH_STATUS_ACTIVE,
        );
      }
    },
    onConfirmedTick: (event) => {
      const matchStatus = isCoopActive()
        ? (event.hud?.matchStatus ?? MATCH_STATUS_ACTIVE)
        : (event.hud?.matchStatus ?? latestHud?.matchStatus ?? MATCH_STATUS_ACTIVE);
      const targetMatchEndTick =
        matchStatus !== MATCH_STATUS_ACTIVE && pendingMatchEndTick >= 0
          ? pendingMatchEndTick
          : event.tick;
      sound.flushConfirmedTick(event.tick, matchStatus, targetMatchEndTick);
      if (
        pendingConfirmedRebootHapticTick >= 0 &&
        event.tick >= pendingConfirmedRebootHapticTick
      ) {
        pendingConfirmedRebootHapticTick = -1;
        haptics.trigger('heavy');
      }
      if (isCoopActive() && roomClient !== null) {
        roomClient.notifyConfirmedTick(
          event.sessionId,
          event.tick,
          event.branchId,
          event.hashes,
          matchStatus,
        );
      }
    },
    onLiveTick: (frame, telemetry) => {
      const fxEvents = frame.meta.fxEvents;
      const isRollback = telemetry.clockMode === 'rollback';
      sound.processSimFrame(
        frame.meta.tick,
        fxEvents,
        frame.meta.hud?.matchStatus ?? MATCH_STATUS_ACTIVE,
        isRollback ? (telemetry.confirmedTick ?? 0) : undefined,
      );
      const isFreshHapticTick =
        !isRollback || frame.meta.tick > lastSpeculativeHapticTick;
      if (isFreshHapticTick) {
        lastSpeculativeHapticTick = frame.meta.tick;
      }
      if (
        isFreshHapticTick &&
        fxEvents !== undefined &&
        fxEvents !== null &&
        fxEvents.length >= FX_STRIDE_I32
      ) {
        let rebootEmp = false;
        let runnerHit = false;
        let dash = false;
        for (let off = 0; off + FX_STRIDE_I32 <= fxEvents.length; off += FX_STRIDE_I32) {
          const kind = fxEvents[off];
          if (kind === FX_KIND_REBOOT_EMP) {
            rebootEmp = true;
            break;
          }
          if (kind === FX_KIND_RUNNER_HIT) {
            runnerHit = true;
          } else if (kind === FX_KIND_DASH) {
            dash = true;
          }
        }
        if (rebootEmp) {
          if (!isRollback || (telemetry.confirmedTick ?? 0) >= frame.meta.tick) {
            haptics.trigger('heavy');
          } else {
            pendingConfirmedRebootHapticTick = frame.meta.tick;
          }
        } else if (runnerHit) {
          haptics.trigger('warning');
        } else if (dash) {
          haptics.trigger('light');
        }
      }
    },
    onStatus: (telemetry) => {
      paused = isCoopActive() ? telemetry.paused : hud.isAnyModalOpen();
      hud.update(
        latestHud,
        paused,
        getLocalSlot(),
        latestRoomState,
        currentSeed,
        true,
        latestPeerLinks,
      );
    },
    onError: (msg) => {
      hud.setStatusMessage(`Sim error: ${msg}`);
    },
  });

  roomClient = new NullSwarmRoomClient(host, {
    tickHz: SIM_TICK_HZ,
    p2p: p2pEnabled,
    readStoredToken,
    writeStoredToken,
    createTabChannel,
    onSessionConfig: (seed, config) => {
      currentSeed = seed >>> 0;
      currentStageLayout = config.stageLayout;
      hud.setSelectedStageLayout(config.stageLayout);
    },
    onPeerLinkStateChange: (peer, allPeers) => {
      latestPeerLinks = allPeers;
      const prevStatus = lastPeerStatuses.get(peer.slot);
      lastPeerStatuses.set(peer.slot, peer.status);
      if (
        peer.status !== prevStatus &&
        (peer.status === 'stalled' || peer.status === 'disconnected')
      ) {
        hud.setStatusMessage(`P${peer.slot} link ${peer.status} — Lag-Shield active`);
      } else if (
        peer.status === 'nominal' &&
        (prevStatus === 'degraded' ||
          prevStatus === 'stalled' ||
          prevStatus === 'disconnected')
      ) {
        hud.setStatusMessage(`P${peer.slot} link restored`);
      }
      hud.update(
        latestHud,
        paused,
        getLocalSlot(),
        latestRoomState,
        currentSeed,
        latestHud === undefined || latestHud.matchStatus === MATCH_STATUS_ACTIVE,
        latestPeerLinks,
      );
    },
    onStateChange: (state) => {
      const prevInLobby = wasInLobby;
      const prevPhase = lastRoomPhase;
      const nextInLobby = state.phase === 'connected' && state.lobby.inLobby;
      wasInLobby = nextInLobby;
      lastRoomPhase = state.phase;
      latestRoomState = state;
      if (state.phase === 'connected') {
        latestPeerLinks = roomClient?.getPeerLinkStates() ?? latestPeerLinks;
        renderer.setFocusSlot(state.slot);
        currentSeed = state.seed >>> 0;
        currentStageLayout = state.config.stageLayout;
        hud.setSelectedStageLayout(state.config.stageLayout);
      } else {
        latestPeerLinks = [];
        lastPeerStatuses.clear();
      }
      if (
        state.phase === 'connected' &&
        !nextInLobby &&
        (prevInLobby || prevPhase !== 'connected')
      ) {
        hud.closeStagePickerForLaunch();
        const canvas = hud.stageEl.querySelector('canvas');
        if (canvas instanceof HTMLCanvasElement) {
          canvas.focus({ preventScroll: true });
        }
        if (prevInLobby) {
          hud.setStatusMessage(
            `Squad deployed on ${STAGE_LAYOUT_LABELS[state.config.stageLayout]} (30 Hz)`,
          );
        }
      } else if (!prevInLobby && nextInLobby) {
        clearAllMoveInputs();
        lastSeenCrateTick = -1;
        lastRollbackCount = 0;
        lastSpeculativeHapticTick = -1;
        pendingMatchEndTick = -1;
        pendingConfirmedRebootHapticTick = -1;
        hud.scorecardDialog.reset();
        hud.resetCrateBanner();
        hud.resetDraftSuppression();
        renderer.resetVisualEffects();
        sound.resetSession();
        hud.closePauseMenuForHandoff();
      }
      hud.update(
        latestHud,
        state.phase === 'connected' ? state.paused : paused,
        state.phase === 'connected' ? state.slot : 1,
        state,
        currentSeed,
        latestHud === undefined || latestHud.matchStatus === MATCH_STATUS_ACTIVE,
        latestPeerLinks,
      );
    },
    onError: (message) => {
      hud.setStatusMessage(message);
    },
  });

  function flushInputDelta(): void {
    const byte = inputTracker.flush();
    if (byte === null) return;
    if (isCoopActive()) {
      if (isInCoopLobby()) {
        return;
      }
      if (roomClient !== null && roomClient.isConnected()) {
        roomClient.sendInputByte(byte);
      }
      return;
    }
    const telemetry = host.getTelemetry();
    const nextTick = ((telemetry?.tick ?? 0) + 1) >>> 0;
    host.enqueue(createInputDeltaCmd(nextTick, localSeq++, 1, byte));
  }

  function startSoloSession(
    seed: number,
    stageLayout: StageLayoutId,
    startPaused: boolean,
  ): void {
    currentSeed = seed >>> 0;
    currentStageLayout = stageLayout;
    hud.setSelectedStageLayout(stageLayout);
    const cfg = createDefaultNullSwarmConfig({
      playerCount: 1,
      stageLayout,
    });
    keyMoveMask = 0;
    touchMoveMask = 0;
    mouseMoveMask = 0;
    activeMousePointerId = null;
    hud.stageEl.removeAttribute('data-mouse-steering');
    inputTracker.reset(0);
    hud.touchControls.reset();
    hud.scorecardDialog.reset();
    hud.resetCrateBanner();
    hud.resetDraftSuppression();
    renderer.resetVisualEffects();
    sound.resetSession();
    localSeq = 1;
    lastSeenCrateTick = -1;
    lastRollbackCount = 0;
    lastSpeculativeHapticTick = -1;
    pendingMatchEndTick = -1;
    pendingConfirmedRebootHapticTick = -1;
    paused = startPaused;
    renderer.setFocusSlot(1);
    host.init(currentSeed, cfg, { clockMode: 'local', paused: startPaused });
    if (!startPaused) {
      const stageName = STAGE_LAYOUT_LABELS[stageLayout];
      hud.setStatusMessage(
        `${stageName} deployed (Seed ${currentSeed} · 30 Hz)`,
      );
    }
  }

  const onFirstPointerUnlock = (): void => {
    sound.unlock();
  };

  // Hold-mouse-to-move steering on the full-bleed arena stage
  const onStagePointerDown = (evt: PointerEvent): void => {
    if (
      !mouseSteerEnabled ||
      evt.pointerType !== 'mouse' ||
      !isPrimaryPointerButton(evt) ||
      hud.isAnyModalOpen()
    ) {
      return;
    }
    sound.unlock();
    activeMousePointerId = evt.pointerId;
    hud.stageEl.setAttribute('data-mouse-steering', 'true');
    trySetPointerCapture(hud.stageEl, evt.pointerId);
    mouseMoveMask = computeMouseSteerMoveMask(
      evt.clientX,
      evt.clientY,
      hud.stageEl.getBoundingClientRect(),
    );
    syncHeldMoveMask();
  };

  const onStagePointerMove = (evt: PointerEvent): void => {
    if (activeMousePointerId !== evt.pointerId) return;
    if (hud.isAnyModalOpen() || (evt.buttons & 1) === 0) {
      releaseMouseSteer();
      return;
    }
    const nextMask = computeMouseSteerMoveMask(
      evt.clientX,
      evt.clientY,
      hud.stageEl.getBoundingClientRect(),
    );
    if (nextMask !== mouseMoveMask) {
      mouseMoveMask = nextMask;
      syncHeldMoveMask();
    }
  };

  const onStagePointerUp = (evt: PointerEvent): void => {
    if (activeMousePointerId !== evt.pointerId) return;
    releaseMouseSteer();
  };

  const onVisibilityChange = (): void => {
    if (document.visibilityState === 'hidden') {
      clearAllMoveInputs();
      if (!isCoopActive() && !hud.isAnyModalOpen()) {
        hud.openPauseMenu(false);
      }
    }
  };

  const onKeyDown = (evt: KeyboardEvent): void => {
    sound.unlock();

    if (evt.code === 'Escape') {
      if (hud.isAnyModalOpen()) {
        // Let native <dialog> handle Escape dismissal
        return;
      }
      evt.preventDefault();
      evt.stopImmediatePropagation();
      hud.openPauseMenu(false);
      return;
    }

    if (isEditableElement(evt.target)) {
      return;
    }

    if (!evt.repeat && evt.code === 'KeyM') {
      evt.preventDefault();
      const nextMuted = sound.toggleMute();
      hud.setAudioMutePressed(nextMuted);
      return;
    }

    if (
      hud.scorecardDialog.isOpen() ||
      hud.isStagePickerOpen() ||
      hud.isPauseMenuOpen() ||
      hud.isCrateRevealOpen()
    ) {
      return;
    }

    if (
      !evt.repeat &&
      (evt.code === 'Digit1' || evt.code === 'Digit2' || evt.code === 'Digit3')
    ) {
      evt.preventDefault();
      const choice: 1 | 2 | 3 =
        evt.code === 'Digit1' ? 1 : evt.code === 'Digit2' ? 2 : 3;
      submitDraftPick(choice);
      return;
    }

    if (hud.isSoloDraftOpen()) {
      return;
    }

    const moveBit = mapKeyToMoveBit(evt.code);
    if (moveBit !== 0) {
      evt.preventDefault();
      keyMoveMask |= moveBit;
      syncHeldMoveMask();
      return;
    }

    if (evt.repeat) return;

    if (evt.code === 'ShiftLeft' || evt.code === 'ShiftRight') {
      evt.preventDefault();
      inputTracker.triggerEdge(ACTION_DASH);
      flushInputDelta();
      return;
    }

    if (evt.code === 'KeyR') {
      evt.preventDefault();
      inputTracker.triggerEdge(ACTION_SYSTEM_REBOOT);
      flushInputDelta();
      return;
    }

    if (evt.code === 'Space') {
      evt.preventDefault();
      if (isInCoopLobby()) {
        return;
      }
      if (isCoopActive()) {
        if (roomClient !== null && roomClient.isConnected()) {
          roomClient.sendPause(!paused);
        }
      } else {
        hud.openPauseMenu(false);
      }
    }
  };

  const onKeyUp = (evt: KeyboardEvent): void => {
    const moveBit = mapKeyToMoveBit(evt.code);
    if (moveBit !== 0) {
      keyMoveMask &= ~moveBit;
      syncHeldMoveMask();
    }
  };

  const onWindowBlur = (): void => {
    clearAllMoveInputs();
  };

  window.addEventListener('pointerdown', onFirstPointerUnlock, { passive: true });
  hud.stageEl.addEventListener('pointerdown', onStagePointerDown);
  hud.stageEl.addEventListener('pointermove', onStagePointerMove);
  hud.stageEl.addEventListener('pointerup', onStagePointerUp);
  hud.stageEl.addEventListener('pointercancel', onStagePointerUp);
  hud.stageEl.addEventListener('lostpointercapture', onStagePointerUp);
  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('keyup', onKeyUp);
  window.addEventListener('blur', onWindowBlur);
  document.addEventListener('visibilitychange', onVisibilityChange);

  // Boot into paused Stage Picker preview unless `?autostart=1`; auto-join `?room=<id>` into unified Waiting Room
  const autostart = parseQueryAutostart();
  startSoloSession(currentSeed, currentStageLayout, !autostart);
  if (!autostart) {
    hud.openStagePicker(currentStageLayout, currentSeed, true);
    if (queryRoom !== null) {
      connectToRoom(queryRoom, 2, currentStageLayout, currentSeed);
    }
  }

  const presentationDriver = new PresentationDriver({
    source: host,
    onRender: (frame, alpha) => {
      renderer.render(frame, alpha);
    },
  });
  presentationDriver.start();

  const cleanup = (): void => {
    if (disposed) return;
    disposed = true;
    presentationDriver.dispose();
    window.removeEventListener('pointerdown', onFirstPointerUnlock);
    hud.stageEl.removeEventListener('pointerdown', onStagePointerDown);
    hud.stageEl.removeEventListener('pointermove', onStagePointerMove);
    hud.stageEl.removeEventListener('pointerup', onStagePointerUp);
    hud.stageEl.removeEventListener('pointercancel', onStagePointerUp);
    hud.stageEl.removeEventListener('lostpointercapture', onStagePointerUp);
    window.removeEventListener('keydown', onKeyDown);
    window.removeEventListener('keyup', onKeyUp);
    window.removeEventListener('blur', onWindowBlur);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    delete window.__nsAudioProbe;
    hud.dispose();
    sound.dispose();
    roomClient?.dispose();
    host.dispose();
    worker.terminate();
    renderer.dispose();
  };

  host.bindHmrDispose(import.meta.hot);
  import.meta.hot?.dispose(cleanup);

  return cleanup;
}

const rootEl = document.getElementById('app');
if (rootEl !== null) {
  mountApp(rootEl);
}
