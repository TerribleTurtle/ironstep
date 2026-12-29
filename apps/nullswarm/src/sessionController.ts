import { HapticController, WorkerHost } from '@terribleturtles/ironstep/runtime';
import { FX_STRIDE_I32 } from '@terribleturtles/ironstep/sim';
import {
  createLockstepHostBridge,
  resolveP2pPreference,
} from '@terribleturtles/ironstep/net';
import type { NullSwarmSoundEngine } from './game/audio/soundEngine.ts';
import { isValidRoomId } from './game/net/protocol.ts';
import {
  NULLSWARM_P2P_STORAGE_KEY,
  NullSwarmRoomClient,
} from './game/net/roomClient.ts';
import type {
  NullSwarmRoomState,
  PeerLinkState,
  TabBroadcastChannel,
} from './game/net/roomClient.ts';
import type { PixiNullSwarmRenderer } from './game/render/pixiRenderer.ts';
import { BUILTIN_THEME_PACKS } from './game/render/theme.ts';
import {
  FX_KIND_DASH,
  FX_KIND_REBOOT_EMP,
  FX_KIND_RUNNER_HIT,
  MATCH_STATUS_ACTIVE,
  SIM_TICK_HZ,
  STAGE_LAYOUT_CORRIDOR_H,
  STAGE_LAYOUT_LABELS,
  createDefaultNullSwarmConfig,
  createInputDeltaCmd,
} from './game/sim/config.ts';
import type {
  MatchStatus,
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
import type { NullSwarmInputController } from './inputController.ts';
import type { NullSwarmHud } from './ui/Hud.ts';
import {
  normalizeLastSeenCrateTick,
  parseStageQueryParam,
  shouldTriggerCrateReveal,
} from './ui/hudHelpers.ts';

const ROOM_TOKEN_STORAGE_PREFIX = 'nullswarm.room.token.' as const;

export function generateSeed(): number {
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

export function parseQuerySeed(search: string = window.location.search): number | null {
  try {
    const raw = new URLSearchParams(search).get('seed');
    if (raw === null || raw.trim() === '') return null;
    const parsed = Number.parseInt(raw.trim(), 10);
    if (!Number.isFinite(parsed) || parsed <= 0) return null;
    return parsed >>> 0;
  } catch {
    return null;
  }
}

export function parseQueryRoom(search: string = window.location.search): string | null {
  try {
    const raw = new URLSearchParams(search).get('room');
    if (raw === null) return null;
    const trimmed = raw.trim();
    return isValidRoomId(trimmed) ? trimmed : null;
  } catch {
    return null;
  }
}

export function parseQueryAutostart(search: string = window.location.search): boolean {
  try {
    return new URLSearchParams(search).get('autostart') === '1';
  } catch {
    return false;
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
    window.localStorage.setItem(
      NULLSWARM_P2P_STORAGE_KEY,
      enabled ? '1' : '0',
    );
  } catch {
    // Ignore storage access errors
  }
}

function readStoredToken(roomId: string): string | null {
  try {
    return window.sessionStorage.getItem(
      `${ROOM_TOKEN_STORAGE_PREFIX}${roomId}`,
    );
  } catch {
    return null;
  }
}

function writeStoredToken(roomId: string, token: string): void {
  try {
    window.sessionStorage.setItem(
      `${ROOM_TOKEN_STORAGE_PREFIX}${roomId}`,
      token,
    );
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

function downloadBlob(filename: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function downloadNswm(filename: string, bytes: Uint8Array): void {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  downloadBlob(filename, new Blob([copy], { type: 'application/octet-stream' }));
}

function downloadDiagnosticJson(filename: string, jsonText: string): void {
  downloadBlob(filename, new Blob([jsonText], { type: 'application/json' }));
}

export interface NullSwarmSessionControllerDeps {
  readonly worker: Worker;
  readonly hud: NullSwarmHud;
  readonly renderer: PixiNullSwarmRenderer;
  readonly sound: NullSwarmSoundEngine;
  readonly input: NullSwarmInputController;
}

/**
 * Orchestrates Null Swarm's simulation worker, lockstep/rollback co-op room client,
 * match lifecycle (solo/co-op start, pause, draft, crate reveals, replay export/verify,
 * diagnostics), and session-scoped audio/haptics/HUD synchronization.
 */
export class NullSwarmSessionController {
  public readonly host: WorkerHost<
    NullSwarmConfig,
    NullSwarmCommand,
    NullSwarmWorldDelta,
    NullSwarmHudTelemetry
  >;

  private readonly worker: Worker;
  private readonly hud: NullSwarmHud;
  private readonly renderer: PixiNullSwarmRenderer;
  private readonly sound: NullSwarmSoundEngine;
  private readonly input: NullSwarmInputController;
  private readonly haptics: HapticController;
  private readonly hostBridge: ReturnType<
    typeof createLockstepHostBridge<MatchStatus, NullSwarmHudTelemetry>
  >;
  private readonly roomClient: NullSwarmRoomClient;

  private latestHud: NullSwarmHudTelemetry | undefined;
  private latestRoomState: NullSwarmRoomState | null = null;
  private latestPeerLinks: readonly PeerLinkState[] = [];
  private readonly lastPeerStatuses = new Map<number, PeerLinkState['status']>();
  private currentSeed: number;
  private currentStageLayout: StageLayoutId;
  private p2pEnabled: boolean;
  private themeIndex = 0;

  private paused = false;
  private lastSeenCrateTick = -1;
  private lastRollbackCount = 0;
  private lastSpeculativeHapticTick = -1;
  private pendingMatchEndTick = -1;
  private pendingConfirmedRebootHapticTick = -1;
  private wasInLobby = false;
  private lastRoomPhase: NullSwarmRoomState['phase'] = 'disconnected';
  private localSeq = 1;
  private disposed = false;

  public constructor(deps: NullSwarmSessionControllerDeps) {
    this.worker = deps.worker;
    this.hud = deps.hud;
    this.renderer = deps.renderer;
    this.sound = deps.sound;
    this.input = deps.input;

    this.currentSeed = parseQuerySeed() ?? generateSeed();
    this.currentStageLayout =
      parseStageQueryParam(window.location.search) ?? STAGE_LAYOUT_CORRIDOR_H;
    this.p2pEnabled = resolveP2pPreference(
      window.location.search,
      readStoredP2pRaw(),
    );

    this.haptics = new HapticController({
      isMuted: () => this.sound.isMuted(),
    });

    this.hostBridge = createLockstepHostBridge<
      MatchStatus,
      NullSwarmHudTelemetry
    >({
      defaultMatchStatus: MATCH_STATUS_ACTIVE,
      resolveMatchStatus: (h) => h?.matchStatus ?? MATCH_STATUS_ACTIVE,
    });

    this.host = new WorkerHost<
      NullSwarmConfig,
      NullSwarmCommand,
      NullSwarmWorldDelta,
      NullSwarmHudTelemetry
    >(this.worker, {
      tickHz: SIM_TICK_HZ,
      onFrame: (frame, telemetry, frameKind) => {
        this.latestHud = frame.meta.hud;
        const coop = this.isCoopActive();
        const isRollback = telemetry.clockMode === 'rollback';
        const effectiveConfirmedTick = isRollback
          ? (telemetry.confirmedTick ?? 0)
          : frame.meta.tick;
        this.paused = coop
          ? telemetry.paused
          : telemetry.paused || this.hud.isAnyModalOpen();
        const localSlot = this.getLocalSlot();

        if (isRollback) {
          const rbCount = telemetry.rollback?.rollbackCount ?? 0;
          if (rbCount > this.lastRollbackCount) {
            this.lastRollbackCount = rbCount;
            this.renderer.markRollbackCorrection();
            this.sound.invalidateSpeculativeAfter(effectiveConfirmedTick);
            if (this.pendingConfirmedRebootHapticTick > effectiveConfirmedTick) {
              this.pendingConfirmedRebootHapticTick = -1;
            }
          }
        }

        if (frameKind !== 'live') {
          this.lastSpeculativeHapticTick = frame.meta.tick;
          this.pendingMatchEndTick = -1;
          this.pendingConfirmedRebootHapticTick = -1;
          this.sound.syncWatermark(
            frame.meta.tick,
            this.latestHud?.matchStatus ?? MATCH_STATUS_ACTIVE,
          );
        }

        if (this.latestHud !== undefined) {
          // Clamp crate reveal watermark after System Reboot rewinds so past crates never re-pop
          this.lastSeenCrateTick = normalizeLastSeenCrateTick(
            this.lastSeenCrateTick,
            this.latestHud.tick,
            this.latestHud.lastCrateReveal,
          );

          // Gate Supply Crate reveals to confirmed ticks in rollback mode so mispredicted pickups never pop phantom modals
          if (
            this.latestHud.matchStatus === MATCH_STATUS_ACTIVE &&
            shouldTriggerCrateReveal(
              this.latestHud.lastCrateReveal,
              localSlot,
              this.lastSeenCrateTick,
            ) &&
            this.latestHud.lastCrateReveal !== null &&
            this.latestHud.lastCrateReveal.tick <= effectiveConfirmedTick
          ) {
            this.lastSeenCrateTick = this.latestHud.lastCrateReveal.tick;
            if (!coop && this.latestHud.runners.length === 1) {
              this.input.clearAllMoveInputs();
              this.hud.openCrateReveal(this.latestHud.lastCrateReveal, false);
              this.paused = true;
              this.host.setPaused(true);
            } else {
              this.hud.openCrateReveal(this.latestHud.lastCrateReveal, true);
            }
          }
        }

        if (
          this.latestHud === undefined ||
          this.latestHud.matchStatus === MATCH_STATUS_ACTIVE
        ) {
          this.pendingMatchEndTick = -1;
        } else if (
          this.pendingMatchEndTick < 0 ||
          this.latestHud.tick < this.pendingMatchEndTick
        ) {
          this.pendingMatchEndTick = this.latestHud.tick;
        }

        const isMatchEndConfirmed =
          this.latestHud === undefined ||
          this.latestHud.matchStatus === MATCH_STATUS_ACTIVE ||
          (this.pendingMatchEndTick >= 0 &&
            effectiveConfirmedTick >= this.pendingMatchEndTick);

        this.refreshHud({ localSlot, isMatchEndConfirmed });

        // 1P solo: pause immediately whenever a modal (such as Level-Up Draft or Scorecard) opens
        if (this.latestHud !== undefined && !coop) {
          const localRunner =
            this.latestHud.runners.find((r) => r.slot === localSlot) ??
            this.latestHud.runners[0];
          const wantsDraftPause =
            this.hud.isSoloDraftOpen() &&
            shouldAutoPauseForDraft(
              this.latestHud.runners.length,
              coop,
              localRunner?.pendingDrafts ?? 0,
            );
          if ((wantsDraftPause || this.hud.isAnyModalOpen()) && !this.paused) {
            this.input.clearAllMoveInputs();
            this.paused = true;
            this.host.setPaused(true);
            this.refreshHud({ localSlot, isMatchEndConfirmed });
          }
        }

        this.hostBridge.onFrame(frame, telemetry);
      },
      onConfirmedTick: (event, telemetry) => {
        const matchStatus = this.isCoopActive()
          ? (event.hud?.matchStatus ?? MATCH_STATUS_ACTIVE)
          : (event.hud?.matchStatus ??
            this.latestHud?.matchStatus ??
            MATCH_STATUS_ACTIVE);
        const targetMatchEndTick =
          matchStatus !== MATCH_STATUS_ACTIVE && this.pendingMatchEndTick >= 0
            ? this.pendingMatchEndTick
            : event.tick;
        this.sound.flushConfirmedTick(event.tick, matchStatus, targetMatchEndTick);
        if (
          this.pendingConfirmedRebootHapticTick >= 0 &&
          event.tick >= this.pendingConfirmedRebootHapticTick
        ) {
          this.pendingConfirmedRebootHapticTick = -1;
          this.haptics.trigger('heavy');
        }
        this.hostBridge.onConfirmedTick(event, telemetry);
      },
      onLiveTick: (frame, telemetry) => {
        const fxEvents = frame.meta.fxEvents;
        const isRollback = telemetry.clockMode === 'rollback';
        this.sound.processSimFrame(
          frame.meta.tick,
          fxEvents,
          frame.meta.hud?.matchStatus ?? MATCH_STATUS_ACTIVE,
          isRollback ? (telemetry.confirmedTick ?? 0) : undefined,
        );
        const isFreshHapticTick =
          !isRollback || frame.meta.tick > this.lastSpeculativeHapticTick;
        if (isFreshHapticTick) {
          this.lastSpeculativeHapticTick = frame.meta.tick;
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
          for (
            let off = 0;
            off + FX_STRIDE_I32 <= fxEvents.length;
            off += FX_STRIDE_I32
          ) {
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
              this.haptics.trigger('heavy');
            } else {
              this.pendingConfirmedRebootHapticTick = frame.meta.tick;
            }
          } else if (runnerHit) {
            this.haptics.trigger('warning');
          } else if (dash) {
            this.haptics.trigger('light');
          }
        }
      },
      onStatus: (telemetry) => {
        this.paused = this.isCoopActive()
          ? telemetry.paused
          : this.hud.isAnyModalOpen();
        this.refreshHud();
      },
      onError: (msg) => {
        if (this.roomClient.notifySimError(msg)) {
          return;
        }
        this.hud.setStatusMessage(`Sim error: ${msg}`);
      },
    });

    this.roomClient = new NullSwarmRoomClient(this.host, {
      tickHz: SIM_TICK_HZ,
      p2p: this.p2pEnabled,
      readStoredToken,
      writeStoredToken,
      createTabChannel,
      onSessionConfig: (seed, config) => {
        this.currentSeed = seed >>> 0;
        this.currentStageLayout = config.stageLayout;
        this.hud.setSelectedStageLayout(config.stageLayout);
      },
      onPeerLinkStateChange: (peer, allPeers) => {
        this.latestPeerLinks = allPeers;
        const prevStatus = this.lastPeerStatuses.get(peer.slot);
        this.lastPeerStatuses.set(peer.slot, peer.status);
        if (
          peer.status !== prevStatus &&
          (peer.status === 'stalled' || peer.status === 'disconnected')
        ) {
          this.hud.setStatusMessage(
            `P${peer.slot} link ${peer.status} — Lag-Shield active`,
          );
        } else if (
          peer.status === 'nominal' &&
          (prevStatus === 'degraded' ||
            prevStatus === 'stalled' ||
            prevStatus === 'disconnected')
        ) {
          this.hud.setStatusMessage(`P${peer.slot} link restored`);
        }
        this.refreshHud({
          isMatchEndConfirmed:
            this.latestHud === undefined ||
            this.latestHud.matchStatus === MATCH_STATUS_ACTIVE,
        });
      },
      onStateChange: (state) => {
        const prevInLobby = this.wasInLobby;
        const prevPhase = this.lastRoomPhase;
        const nextInLobby = state.phase === 'connected' && state.lobby.inLobby;
        this.wasInLobby = nextInLobby;
        this.lastRoomPhase = state.phase;
        this.latestRoomState = state;
        if (state.phase === 'connected') {
          this.latestPeerLinks =
            this.roomClient.getPeerLinkStates() ?? this.latestPeerLinks;
          this.renderer.setFocusSlot(state.slot);
          this.currentSeed = state.seed >>> 0;
          this.currentStageLayout = state.config.stageLayout;
          this.hud.setSelectedStageLayout(state.config.stageLayout);
        } else {
          this.latestPeerLinks = [];
          this.lastPeerStatuses.clear();
        }
        if (
          state.phase === 'connected' &&
          !nextInLobby &&
          (prevInLobby || prevPhase !== 'connected')
        ) {
          this.hud.closeStagePickerForLaunch();
          const canvas = this.hud.stageEl.querySelector('canvas');
          if (canvas instanceof HTMLCanvasElement) {
            canvas.focus({ preventScroll: true });
          }
          if (prevInLobby) {
            this.hud.setStatusMessage(
              `Squad deployed on ${STAGE_LAYOUT_LABELS[state.config.stageLayout]} (30 Hz)`,
            );
          }
        } else if (!prevInLobby && nextInLobby) {
          this.input.clearAllMoveInputs();
          this.resetSessionFeedbackState();
          this.hud.closePauseMenuForHandoff();
        }
        this.refreshHud({
          paused: state.phase === 'connected' ? state.paused : this.paused,
          localSlot: state.phase === 'connected' ? state.slot : 1,
          roomState: state,
          isMatchEndConfirmed:
            this.latestHud === undefined ||
            this.latestHud.matchStatus === MATCH_STATUS_ACTIVE,
        });
      },
      onError: (message) => {
        this.hud.setStatusMessage(message);
      },
    });
    this.hostBridge.attach(this.roomClient);
  }

  public isPaused(): boolean {
    return this.paused;
  }

  public isCoopActive(): boolean {
    return this.roomClient.isActiveOrConnecting();
  }

  public isCoopConnected(): boolean {
    return this.roomClient.isConnected();
  }

  public isInCoopLobby(): boolean {
    return (
      this.latestRoomState !== null &&
      this.latestRoomState.phase === 'connected' &&
      this.latestRoomState.lobby.inLobby
    );
  }

  public sendCoopInputByte(byte: number): void {
    this.roomClient.sendInputByte(byte);
  }

  public enqueueSoloInputByte(byte: number): void {
    const telemetry = this.host.getTelemetry();
    const nextTick = ((telemetry?.tick ?? 0) + 1) >>> 0;
    this.host.enqueue(createInputDeltaCmd(nextTick, this.localSeq++, 1, byte));
  }

  public boot(): void {
    this.hud.setAudioMutePressed(this.sound.isMuted());
    this.hud.setShakePressed(this.renderer.isShakeEnabled());
    this.hud.setMouseSteerPressed(this.input.isMouseSteerEnabled());
    this.hud.setThemeName(this.renderer.getThemePack().name);
    this.hud.setP2pEnabled(this.p2pEnabled);

    const queryRoom = parseQueryRoom();
    if (queryRoom !== null) {
      this.hud.setDefaultRoomId(queryRoom);
    }

    // Boot into paused Stage Picker preview unless `?autostart=1`; auto-join `?room=<id>` into unified Waiting Room
    const autostart = parseQueryAutostart();
    this.startSoloSession(this.currentSeed, this.currentStageLayout, !autostart);
    if (!autostart) {
      this.hud.openStagePicker(this.currentStageLayout, this.currentSeed, true);
      if (queryRoom !== null) {
        this.connectToRoom(queryRoom, 2, this.currentStageLayout, this.currentSeed);
      }
    }
  }

  public deployStage(stageLayout: StageLayoutId, seed: number): void {
    this.sound.unlock();
    this.disconnectRoomState();
    this.currentStageLayout = stageLayout;
    this.startSoloSession(seed, stageLayout, false);
  }

  public handlePauseMenuOpenChange(open: boolean): void {
    if (open) {
      this.input.clearAllMoveInputs();
    }
    this.syncSoloPauseState();
  }

  public syncSoloPauseState(): void {
    if (this.isCoopActive()) {
      this.refreshHud();
      return;
    }
    // First allow hud.update to surface any queued solo draft now that a higher modal closed
    this.refreshHud({ localSlot: 1 });
    const shouldPause = this.hud.isAnyModalOpen();
    if (this.paused !== shouldPause) {
      this.paused = shouldPause;
      this.host.setPaused(shouldPause);
      this.refreshHud({ localSlot: 1 });
    }
  }

  public togglePause(allowCloseSoloMenu = true): void {
    this.sound.unlock();
    if (this.isInCoopLobby()) {
      return;
    }
    if (this.isCoopActive()) {
      if (this.roomClient.isConnected()) {
        this.roomClient.sendPause(!this.paused);
      }
    } else if (allowCloseSoloMenu && this.hud.isPauseMenuOpen()) {
      this.hud.closePauseMenu();
    } else {
      this.hud.openPauseMenu(false);
    }
  }

  public toggleMute(): void {
    this.sound.unlock();
    const nextMuted = this.sound.toggleMute();
    this.hud.setAudioMutePressed(nextMuted);
  }

  public toggleShake(): void {
    this.sound.unlock();
    const nextShake = this.renderer.toggleShake();
    this.hud.setShakePressed(nextShake);
  }

  public toggleMouseSteer(): void {
    this.sound.unlock();
    const enabled = this.input.toggleMouseSteer();
    this.hud.setMouseSteerPressed(enabled);
  }

  public cycleTheme(): void {
    this.sound.unlock();
    this.themeIndex = (this.themeIndex + 1) % BUILTIN_THEME_PACKS.length;
    const nextPack =
      BUILTIN_THEME_PACKS[this.themeIndex] ?? BUILTIN_THEME_PACKS[0];
    if (nextPack !== undefined) {
      this.renderer.setThemePack(nextPack);
      this.hud.setThemeName(nextPack.name);
      this.hud.setStatusMessage(`Theme: ${nextPack.name}`);
    }
  }

  public openScorecard(): void {
    this.sound.unlock();
    if (this.latestHud === undefined) return;
    const coop = this.isCoopActive();
    const isHost =
      this.latestRoomState !== null &&
      this.latestRoomState.phase === 'connected' &&
      this.latestRoomState.role === 'host';
    this.input.clearAllMoveInputs();
    this.hud.scorecardDialog.openManual({
      hud: this.latestHud,
      localSlot: this.getLocalSlot(),
      seed: this.currentSeed,
      isCoop: coop,
      isHost,
    });
    this.syncSoloPauseState();
  }

  public retrySameSeed(): void {
    this.sound.unlock();
    this.disconnectRoomState();
    this.startSoloSession(this.currentSeed, this.currentStageLayout, false);
  }

  public restartSolo(): void {
    this.sound.unlock();
    this.disconnectRoomState();
    this.startSoloSession(generateSeed(), this.currentStageLayout, false);
  }

  public joinRoom(
    roomId: string,
    playerCount: number,
    stageLayout: StageLayoutId,
  ): void {
    this.connectToRoom(roomId, playerCount, stageLayout, this.currentSeed);
  }

  public inviteFriends(
    roomId: string,
    playerCount: number,
    stageLayout: StageLayoutId,
    seed: number,
  ): void {
    this.connectToRoom(roomId, playerCount, stageLayout, seed);
  }

  public sendLobbyConfig(input: {
    readonly stageLayout: StageLayoutId;
    readonly playerCount: number;
    readonly seed: number;
  }): void {
    this.sound.unlock();
    if (this.roomClient.isConnected()) {
      this.roomClient.sendLobbyConfig(input);
    }
  }

  public sendLobbyReady(ready: boolean): void {
    this.sound.unlock();
    if (this.roomClient.isConnected()) {
      this.roomClient.sendLobbyReady(ready);
    }
  }

  public sendLobbyStart(): void {
    this.sound.unlock();
    if (this.roomClient.isConnected()) {
      this.roomClient.sendLobbyStart();
    }
  }

  public leaveLobby(): void {
    this.sound.unlock();
    this.disconnectRoomState();
    this.startSoloSession(this.currentSeed, this.currentStageLayout, true);
    this.hud.openStagePicker(this.currentStageLayout, this.currentSeed, true);
    this.hud.setStatusMessage('Returned to Solo staging');
  }

  public returnToLobby(): void {
    this.sound.unlock();
    if (this.roomClient.isConnected()) {
      this.roomClient.sendReturnToLobby();
    }
  }

  public leaveRoom(): void {
    this.disconnectRoomState();
    this.startSoloSession(generateSeed(), this.currentStageLayout, false);
    this.hud.setStatusMessage('Returned to 1P solo');
  }

  public toggleP2p(enabled: boolean): void {
    this.sound.unlock();
    this.p2pEnabled = enabled;
    writeStoredP2p(enabled);
    this.hud.setP2pEnabled(enabled);
    this.roomClient.setP2pEnabled(enabled);
    this.latestPeerLinks = this.roomClient.getPeerLinkStates();
    this.refreshHud();
  }

  public rewindSafeSpot(tick: number): void {
    if (this.roomClient.isConnected()) {
      this.roomClient.requestRewind(tick, false, 'safe_spot');
      this.hud.setStatusMessage(`Proposed Safe-Spot rewind to tick ${tick}`);
    }
  }

  public submitDraftPick(choice: 1 | 2 | 3): void {
    if (this.latestHud === undefined) return;
    const localSlot = this.getLocalSlot();
    const localRunner =
      this.latestHud.runners.find((r) => r.slot === localSlot) ??
      this.latestHud.runners[0];
    if (localRunner === undefined || localRunner.pendingDrafts <= 0) {
      return;
    }
    this.sound.unlock();
    this.sound.play('draft_pick');
    this.haptics.trigger('medium');
    this.input.triggerDraftChoice(choice);
    if (!this.isCoopActive()) {
      this.hud.closeSoloDraftForPick(this.latestHud.tick);
      this.syncSoloPauseState();
    }
  }

  public exportCurrentReplay(): void {
    this.sound.unlock();
    void (async () => {
      try {
        if (this.roomClient.isConnected()) {
          const exported = await this.roomClient.exportFullReplay();
          downloadNswm(`nullswarm-room-t${exported.tick}.nswm`, exported.bytes);
          const msg = `Exported room .nswm (${exported.bytes.byteLength} B · t=${exported.tick})`;
          this.hud.setStatusMessage(msg);
          this.hud.scorecardDialog.setReplayStatus(msg, true);
          return;
        }
        const exported = await this.host.exportState({ includeCommands: true });
        const executedCommands = (exported.commands ?? []).filter(
          (cmd) => cmd.tick <= exported.tick,
        );
        const bytes = exportNswmReplayFromState({
          ...exported,
          commands: executedCommands,
        });
        downloadNswm(`nullswarm-solo-t${exported.tick}.nswm`, bytes);
        const msg = `Exported solo .nswm (${bytes.byteLength} B · t=${exported.tick})`;
        this.hud.setStatusMessage(msg);
        this.hud.scorecardDialog.setReplayStatus(msg, true);
      } catch (err: unknown) {
        const msg = `Export failed: ${err instanceof Error ? err.message : String(err)}`;
        this.hud.setStatusMessage(msg);
        this.hud.scorecardDialog.setReplayStatus(msg, false);
      }
    })();
  }

  public exportCurrentDiagnostics(): void {
    this.sound.unlock();
    if (!this.roomClient.isConnected()) {
      this.hud.setStatusMessage('Join a co-op room to export diagnostics');
      return;
    }
    void (async () => {
      try {
        const bundle = await this.roomClient.exportDesyncBugBundle();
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
        this.hud.setStatusMessage(
          `Exported diagnostics (${roomLabel} · t=${bundle.clientTick} · ${sub})`,
        );
      } catch (err: unknown) {
        this.hud.setStatusMessage(
          `Diagnostics export failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    })();
  }

  public verifyReplayBytes(bytes: Uint8Array, filename: string): void {
    try {
      const result = verifyNswmReplay(bytes);
      const hex = `0x${(result.actualHash >>> 0).toString(16).padStart(8, '0')}`;
      if (result.verified) {
        const msg = `VERIFIED ${filename} · t=${result.finalTick} · ${result.totalKills} kills · Lvl ${result.teamLevel} · ${result.totalReboots} reboots · ${hex}`;
        this.hud.setStatusMessage(msg);
        this.hud.scorecardDialog.setReplayStatus(msg, true);
      } else {
        const expHex = `0x${(result.expectedHash >>> 0).toString(16).padStart(8, '0')}`;
        const msg = `MISMATCH ${filename} · expected ${expHex} got ${hex}`;
        this.hud.setStatusMessage(msg);
        this.hud.scorecardDialog.setReplayStatus(msg, false);
      }
    } catch (err: unknown) {
      const msg = `Invalid .nswm (${filename}): ${err instanceof Error ? err.message : String(err)}`;
      this.hud.setStatusMessage(msg);
      this.hud.scorecardDialog.setReplayStatus(msg, false);
    }
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.hostBridge.detach();
    this.roomClient.dispose();
    this.host.dispose();
    this.worker.terminate();
  }

  private getLocalSlot(): number {
    return this.latestRoomState !== null &&
      this.latestRoomState.phase === 'connected'
      ? this.latestRoomState.slot
      : 1;
  }

  private disconnectRoomState(): void {
    this.roomClient.disconnect();
    this.latestRoomState = null;
    this.latestPeerLinks = [];
    this.lastPeerStatuses.clear();
    this.wasInLobby = false;
    this.lastRoomPhase = 'disconnected';
  }

  private resetSessionFeedbackState(): void {
    this.lastSeenCrateTick = -1;
    this.lastRollbackCount = 0;
    this.lastSpeculativeHapticTick = -1;
    this.pendingMatchEndTick = -1;
    this.pendingConfirmedRebootHapticTick = -1;
    this.hud.scorecardDialog.reset();
    this.hud.resetCrateBanner();
    this.hud.resetDraftSuppression();
    this.renderer.resetVisualEffects();
    this.sound.resetSession();
  }

  private refreshHud(options?: {
    readonly paused?: boolean;
    readonly localSlot?: number;
    readonly roomState?: NullSwarmRoomState | null;
    readonly isMatchEndConfirmed?: boolean;
  }): void {
    this.hud.update(
      this.latestHud,
      options?.paused ?? this.paused,
      options?.localSlot ?? this.getLocalSlot(),
      options?.roomState !== undefined
        ? options.roomState
        : this.latestRoomState,
      this.currentSeed,
      options?.isMatchEndConfirmed ?? true,
      this.latestPeerLinks,
    );
  }

  private connectToRoom(
    roomId: string,
    playerCount: number,
    stageLayout: StageLayoutId,
    seed?: number,
  ): void {
    this.sound.unlock();
    if (!isValidRoomId(roomId)) {
      this.hud.setStatusMessage(
        'Invalid room ID (use 3-32 letters, numbers, - or _)',
      );
      this.syncSoloPauseState();
      return;
    }
    this.latestPeerLinks = [];
    this.lastPeerStatuses.clear();
    this.input.clearAllMoveInputs();
    this.input.resetTracker();
    this.resetSessionFeedbackState();
    this.hud.setDefaultRoomId(roomId);
    this.hud.setStatusMessage(`Joining room ${roomId}...`);
    void this.roomClient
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
        this.renderer.setFocusSlot(state.slot);
        this.hud.setStatusMessage(
          `Connected to ${roomId} as P${state.slot} (${STAGE_LAYOUT_LABELS[state.config.stageLayout]})`,
        );
      })
      .catch((err: unknown) => {
        this.hud.setStatusMessage(
          `Room error: ${err instanceof Error ? err.message : String(err)}`,
        );
        this.syncSoloPauseState();
      });
  }

  private startSoloSession(
    seed: number,
    stageLayout: StageLayoutId,
    startPaused: boolean,
  ): void {
    this.currentSeed = seed >>> 0;
    this.currentStageLayout = stageLayout;
    this.hud.setSelectedStageLayout(stageLayout);
    const cfg = createDefaultNullSwarmConfig({
      playerCount: 1,
      stageLayout,
    });
    this.input.resetForSession();
    this.localSeq = 1;
    this.resetSessionFeedbackState();
    this.paused = startPaused;
    this.renderer.setFocusSlot(1);
    this.host.init(this.currentSeed, cfg, {
      clockMode: 'local',
      paused: startPaused,
    });
    if (!startPaused) {
      const stageName = STAGE_LAYOUT_LABELS[stageLayout];
      this.hud.setStatusMessage(
        `${stageName} deployed (Seed ${this.currentSeed} · 30 Hz)`,
      );
    }
  }
}
