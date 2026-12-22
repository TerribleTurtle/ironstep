import {
  WS_ERR_INVALID_LOBBY,
  WS_ERR_UNAUTHORIZED,
  countMaskBits,
} from '../protocol/index.ts';
import type {
  ServerLobbyConfigPayload,
  ServerLobbyStatePayload,
  ServerPeerRosterPayload,
} from '../protocol/index.ts';
import type { BaseSimConfig } from '../sim/types.ts';
import {
  DEFAULT_LOBBY_POLICY,
  evaluateLobbyLaunchPolicy,
} from './lobbyPolicy.ts';
import type {
  LobbyConfigValidationContext,
  LobbyLaunchPolicy,
  LobbyPolicyEvent,
} from './lobbyPolicy.ts';
import { generateSeedU32 } from './roomHelpers.ts';
import type { SocketAttachment } from './roomHelpers.ts';

const MAX_LOBBY_COUNTDOWN_MS = 3_600_000 as const;
const LOBBY_COUNTDOWN_EARLY_WAKE_TOLERANCE_MS = 25 as const;

export interface RoomLobbyControllerDeps<TConfig extends BaseSimConfig> {
  readonly isInitialized: () => boolean;
  readonly getBranchId: () => number;
  readonly getCurrentTick: () => number;
  readonly getRoomConfig: () => TConfig;
  readonly getPlayerCount: (config: TConfig) => number;
  readonly assertValidRoomPlayerCount: (config: TConfig) => number;
  readonly validateLobbyConfig?: (
    nextConfig: TConfig,
    ctx: LobbyConfigValidationContext<TConfig>,
  ) => TConfig;
  readonly getLobbyPolicy: () => LobbyLaunchPolicy<TConfig> | undefined;
  readonly getMaxClaimedPlayerSlot: () => number;
  readonly getConnectedPlayerMask: (excludeWs?: WebSocket) => number;
  readonly getConnectedPlayerCount: (excludeWs?: WebSocket) => number;
  readonly getDesignatedUploaderSlot: () => number;
  readonly nowMs: () => number;
  readonly requirePlayerRole: (
    ws: WebSocket,
    attachment: SocketAttachment,
    unauthorizedMessage: string,
  ) => boolean;
  readonly encodeConfig: (config: TConfig) => Uint8Array;
  readonly encodeErrorFrame: (errorCode: number, message: string) => Uint8Array;
  readonly encodeLobbyStateFrame: (
    payload: ServerLobbyStatePayload,
  ) => Uint8Array;
  readonly encodeLobbyConfigFrame: (
    payload: ServerLobbyConfigPayload<TConfig>,
  ) => Uint8Array;
  readonly encodePeerRosterFrame: (
    payload: ServerPeerRosterPayload,
  ) => Uint8Array;
  readonly encodePlayerDirectoryFrame: (connectedMask: number) => Uint8Array;
  readonly sendBinary: (ws: WebSocket, bytes: Uint8Array) => void;
  readonly broadcastBinary: (bytes: Uint8Array, excludeWs?: WebSocket) => void;
  readonly persistLobbyColumns: (
    inLobby: boolean,
    readyMask: number,
    launchAtMs: number,
  ) => void;
  readonly commitLobbyConfig: (
    nextSeed: number,
    validatedConfig: TConfig,
    nextConfigBlob: Uint8Array,
  ) => void;
  readonly onMatchLaunch: (actorSlot: number) => void;
  readonly onReturnToLobby: (actorSlot: number) => void;
  readonly setTimer?: (
    fn: () => void,
    delayMs: number,
  ) => ReturnType<typeof setTimeout>;
  readonly clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
}

/**
 * Coordinates pre-match waiting-room state, config edits, player readiness,
 * countdown timer scheduling, and match launch transitions, delegating pure
 * launch rules to `evaluateLobbyLaunchPolicy`.
 */
export class RoomLobbyController<TConfig extends BaseSimConfig> {
  private readonly deps: RoomLobbyControllerDeps<TConfig>;
  private readonly setTimer: (
    fn: () => void,
    delayMs: number,
  ) => ReturnType<typeof setTimeout>;
  private readonly clearTimerFn: (
    handle: ReturnType<typeof setTimeout>,
  ) => void;

  private _inLobby = false;
  private _readyMask = 0;
  private _launchAtMs = 0;
  private countdownTimer: ReturnType<typeof setTimeout> | null = null;

  public constructor(deps: RoomLobbyControllerDeps<TConfig>) {
    this.deps = deps;
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimerFn = deps.clearTimer ?? ((handle) => clearTimeout(handle));
  }

  public get inLobby(): boolean {
    return this._inLobby;
  }

  public get readyMask(): number {
    return this._readyMask;
  }

  public get launchAtMs(): number {
    return this._launchAtMs;
  }

  public get hasActiveTimer(): boolean {
    return this.countdownTimer !== null;
  }

  public hydrateFromMeta(
    inLobby: boolean,
    rawReadyMask: number,
    rawLaunchAtMs: number,
  ): void {
    this._inLobby = inLobby;
    this._readyMask = inLobby ? rawReadyMask & 0xff : 0;
    this._launchAtMs =
      inLobby && rawLaunchAtMs > 0 ? Math.trunc(rawLaunchAtMs) : 0;
  }

  public resetState(inLobby: boolean): void {
    this.clearCountdownTimer();
    this._inLobby = inLobby;
    this._readyMask = 0;
    this._launchAtMs = 0;
  }

  public getCountdownMs(): number {
    if (!this._inLobby || this._launchAtMs <= 0) {
      return 0;
    }
    return Math.max(0, Math.ceil(this._launchAtMs - this.deps.nowMs())) >>> 0;
  }

  public clearCountdownTimer(): void {
    if (this.countdownTimer !== null) {
      this.clearTimerFn(this.countdownTimer);
      this.countdownTimer = null;
    }
  }

  public encodeStateFrame(): Uint8Array {
    return this.deps.encodeLobbyStateFrame({
      branchId: this.deps.getBranchId(),
      inLobby: this._inLobby,
      readyMask: this._readyMask & 0xff,
      countdownMs: this.getCountdownMs(),
    });
  }

  public reconcileAfterRehydrate(): void {
    if (!this.deps.isInitialized() || !this._inLobby) {
      return;
    }
    const connectedMask = this.deps.getConnectedPlayerMask();
    const connectedCount = countMaskBits(connectedMask);
    const maskedReady = this._readyMask & connectedMask;
    if (connectedCount === 0) {
      if (this._launchAtMs > 0 || maskedReady !== this._readyMask) {
        this._readyMask = 0;
        this._launchAtMs = 0;
        this.persistLobbyColumnsSync();
      }
      return;
    }
    if (maskedReady !== this._readyMask) {
      this._readyMask = maskedReady;
      if (maskedReady === 0 && this._launchAtMs > 0) {
        this._launchAtMs = 0;
      }
      this.persistLobbyColumnsSync();
    }
    if (this._launchAtMs > 0) {
      const remainingMs = this._launchAtMs - this.deps.nowMs();
      if (remainingMs <= 0) {
        this.launchMatchSync(0);
      } else {
        this.scheduleCountdownTimer(remainingMs);
      }
    }
  }

  public onSocketConnected(ws: WebSocket, slot: number): void {
    if (this._inLobby) {
      if (slot >= 1) {
        this.applyPolicy('join', slot);
      } else {
        this.deps.sendBinary(ws, this.encodeStateFrame());
      }
    } else {
      this.deps.sendBinary(ws, this.encodeStateFrame());
    }
  }

  public onPlayerDisconnect(slot: number, excludeWs: WebSocket): void {
    if (!this._inLobby) {
      return;
    }
    const slotBit = 1 << (slot - 1);
    this._readyMask = this._readyMask & ~slotBit & 0xff;
    this.applyPolicy('disconnect', slot, excludeWs);
  }

  public handleReadyFrame(
    ws: WebSocket,
    attachment: SocketAttachment,
    branchId: number,
    ready: boolean,
  ): void {
    if (
      !this.deps.requirePlayerRole(
        ws,
        attachment,
        'Spectators cannot toggle waiting-room ready state',
      )
    ) {
      return;
    }
    if (!this._inLobby) {
      this.deps.sendBinary(
        ws,
        this.deps.encodeErrorFrame(
          WS_ERR_INVALID_LOBBY,
          'Room is not in waiting room',
        ),
      );
      return;
    }
    if (branchId !== this.deps.getBranchId()) {
      return;
    }
    const slotBit = 1 << (attachment.slot - 1);
    this._readyMask = ready
      ? (this._readyMask | slotBit) & 0xff
      : this._readyMask & ~slotBit & 0xff;
    this.applyPolicy('ready', attachment.slot);
  }

  public handleConfigFrame(
    ws: WebSocket,
    attachment: SocketAttachment,
    branchId: number,
    rawSeed: number,
    incomingConfig: TConfig,
  ): void {
    if (attachment.slot !== 1 || attachment.role !== 'host') {
      this.deps.sendBinary(
        ws,
        this.deps.encodeErrorFrame(
          WS_ERR_UNAUTHORIZED,
          'Only the room host can update waiting-room settings',
        ),
      );
      return;
    }
    if (!this._inLobby) {
      this.deps.sendBinary(
        ws,
        this.deps.encodeErrorFrame(
          WS_ERR_INVALID_LOBBY,
          'Waiting-room settings can only be edited before launch',
        ),
      );
      return;
    }
    if (branchId !== this.deps.getBranchId()) {
      return;
    }
    this.updateConfigSync(ws, attachment.slot, rawSeed, incomingConfig);
  }

  public handleStartFrame(
    ws: WebSocket,
    attachment: SocketAttachment,
    branchId: number,
  ): void {
    if (attachment.slot !== 1 || attachment.role !== 'host') {
      this.deps.sendBinary(
        ws,
        this.deps.encodeErrorFrame(
          WS_ERR_UNAUTHORIZED,
          'Only the room host can launch the match',
        ),
      );
      return;
    }
    if (!this._inLobby) {
      this.deps.sendBinary(
        ws,
        this.deps.encodeErrorFrame(
          WS_ERR_INVALID_LOBBY,
          'Room is not in waiting room',
        ),
      );
      return;
    }
    if (branchId !== this.deps.getBranchId()) {
      return;
    }
    const launched = this.applyPolicy('host_start', attachment.slot);
    if (!launched) {
      this.deps.sendBinary(
        ws,
        this.deps.encodeErrorFrame(
          WS_ERR_INVALID_LOBBY,
          'Waiting for players to ready up before launching',
        ),
      );
    }
  }

  public handleReturnToLobbyFrame(
    ws: WebSocket,
    attachment: SocketAttachment,
    branchId: number,
  ): void {
    if (attachment.slot !== 1 || attachment.role !== 'host') {
      this.deps.sendBinary(
        ws,
        this.deps.encodeErrorFrame(
          WS_ERR_UNAUTHORIZED,
          'Only the room host can return to the waiting room',
        ),
      );
      return;
    }
    if (this._inLobby) {
      return;
    }
    if (branchId !== this.deps.getBranchId()) {
      return;
    }
    this.deps.onReturnToLobby(attachment.slot);
  }

  /**
   * Evaluates the adapter's pluggable `LobbyLaunchPolicy` and returns `true` when the
   * waiting room transitioned to active match playback (`launch`) or updated cleanly.
   */
  public applyPolicy(
    event: LobbyPolicyEvent,
    actorSlot: number,
    excludeWs?: WebSocket,
  ): boolean {
    if (!this._inLobby) {
      return false;
    }
    const connectedMask = this.deps.getConnectedPlayerMask(excludeWs);
    const connectedCount = countMaskBits(connectedMask);
    this._readyMask = this._readyMask & connectedMask & 0xff;

    if (connectedCount === 0) {
      this.clearCountdownTimer();
      this._readyMask = 0;
      this._launchAtMs = 0;
      this.persistLobbyColumnsSync();
      return false;
    }

    const roomConfig = this.deps.getRoomConfig();
    const playerCount = this.deps.getPlayerCount(roomConfig);
    const readyCount = countMaskBits(this._readyMask);
    const allConnectedReady =
      connectedCount > 0 && (this._readyMask & connectedMask) === connectedMask;
    const allSeatsFilledAndReady =
      connectedCount >= playerCount && allConnectedReady;
    const currentCountdownMs = this.getCountdownMs();
    const policy = this.deps.getLobbyPolicy() ?? DEFAULT_LOBBY_POLICY;

    const decision = evaluateLobbyLaunchPolicy(policy, {
      config: roomConfig,
      playerCount,
      connectedMask,
      connectedCount,
      readyMask: this._readyMask,
      readyCount,
      allConnectedReady,
      allSeatsFilledAndReady,
      currentCountdownMs,
      event,
      actorSlot,
    });

    if (decision.action === 'launch') {
      this.launchMatchSync(actorSlot);
      return true;
    }

    if (decision.action === 'countdown') {
      const nextCountdownMs = Math.max(
        1,
        Math.min(MAX_LOBBY_COUNTDOWN_MS, Math.trunc(decision.countdownMs ?? 1)),
      );
      this._launchAtMs = this.deps.nowMs() + nextCountdownMs;
      this.scheduleCountdownTimer(nextCountdownMs);
      this.persistLobbyColumnsSync();
      this.deps.broadcastBinary(this.encodeStateFrame(), excludeWs);
      return event !== 'host_start';
    }

    this.clearCountdownTimer();
    this._launchAtMs = 0;
    this.persistLobbyColumnsSync();
    this.deps.broadcastBinary(this.encodeStateFrame(), excludeWs);
    return event !== 'host_start';
  }

  private scheduleCountdownTimer(delayMs: number): void {
    this.clearCountdownTimer();
    const clampedDelay = Math.max(
      1,
      Math.min(MAX_LOBBY_COUNTDOWN_MS, Math.ceil(delayMs)),
    );
    this.countdownTimer = this.setTimer(() => {
      this.countdownTimer = null;
      if (!this.deps.isInitialized() || !this._inLobby || this._launchAtMs <= 0) {
        return;
      }
      if (this.deps.getConnectedPlayerCount() === 0) {
        this._readyMask = 0;
        this._launchAtMs = 0;
        this.persistLobbyColumnsSync();
        return;
      }
      const remaining = this._launchAtMs - this.deps.nowMs();
      if (remaining > LOBBY_COUNTDOWN_EARLY_WAKE_TOLERANCE_MS) {
        this.scheduleCountdownTimer(remaining);
        return;
      }
      this.launchMatchSync(0);
    }, clampedDelay);
  }

  private persistLobbyColumnsSync(): void {
    if (!this.deps.isInitialized()) {
      return;
    }
    this.deps.persistLobbyColumns(
      this._inLobby,
      this._readyMask & 0xff,
      this._launchAtMs,
    );
  }

  private updateConfigSync(
    ws: WebSocket,
    actorSlot: number,
    rawSeed: number,
    incomingConfig: TConfig,
  ): void {
    const currentConfig = this.deps.getRoomConfig();
    const maxClaimedSlot = this.deps.getMaxClaimedPlayerSlot();
    const connectedMask = this.deps.getConnectedPlayerMask();
    let validatedConfig: TConfig;
    try {
      validatedConfig =
        this.deps.validateLobbyConfig !== undefined
          ? this.deps.validateLobbyConfig(incomingConfig, {
              currentConfig,
              maxClaimedSlot,
              connectedMask,
            })
          : incomingConfig;
      const nextPlayerCount =
        this.deps.assertValidRoomPlayerCount(validatedConfig);
      if (nextPlayerCount < maxClaimedSlot) {
        throw new RangeError(
          `Cannot shrink playerCount to ${nextPlayerCount} while seat #${maxClaimedSlot} is claimed`,
        );
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.deps.sendBinary(
        ws,
        this.deps.encodeErrorFrame(WS_ERR_INVALID_LOBBY, msg),
      );
      return;
    }

    const prevPlayerCount = this.deps.getPlayerCount(currentConfig);
    const nextPlayerCount = this.deps.getPlayerCount(validatedConfig);
    const nextSeed = (rawSeed >>> 0) !== 0 ? rawSeed >>> 0 : generateSeedU32();
    const nextConfigBlob = this.deps.encodeConfig(validatedConfig);

    this.clearCountdownTimer();
    this.deps.commitLobbyConfig(nextSeed, validatedConfig, nextConfigBlob);
    this._readyMask = 0;
    this._launchAtMs = 0;

    const branchId = this.deps.getBranchId();
    this.deps.broadcastBinary(
      this.deps.encodeLobbyConfigFrame({
        actorSlot,
        branchId,
        seed: nextSeed,
        config: validatedConfig,
      }),
    );
    this.applyPolicy('config', actorSlot);

    if (nextPlayerCount !== prevPlayerCount) {
      const uploaderSlot = this.deps.getDesignatedUploaderSlot();
      this.deps.broadcastBinary(
        this.deps.encodePeerRosterFrame({
          connectedMask,
          uploaderSlot,
          playerCount: nextPlayerCount,
          branchId,
          currentTick: this.deps.getCurrentTick(),
        }),
      );
      this.deps.broadcastBinary(
        this.deps.encodePlayerDirectoryFrame(connectedMask),
      );
    }
  }

  private launchMatchSync(actorSlot: number): void {
    if (!this._inLobby) {
      return;
    }
    this.clearCountdownTimer();
    this._inLobby = false;
    this._readyMask = 0;
    this._launchAtMs = 0;
    this.deps.onMatchLaunch(actorSlot);
  }
}
