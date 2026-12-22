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
import type { RoomCancelTimerFn } from './roomMetronome.ts';

const MAX_LOBBY_COUNTDOWN_MS = 3_600_000 as const;
const LOBBY_COUNTDOWN_EARLY_WAKE_TOLERANCE_MS = 25 as const;

export interface RoomLobbyControllerDeps<
  TConfig extends BaseSimConfig,
  TPeer = unknown,
  TTimer = unknown,
> {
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
  readonly getConnectedPlayerMask: (excludePeer?: TPeer) => number;
  readonly getConnectedPlayerCount: (excludePeer?: TPeer) => number;
  readonly getDesignatedUploaderSlot: () => number;
  readonly nowMs: () => number;
  readonly requirePlayerRole: (
    peer: TPeer,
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
  readonly sendBinary: (peer: TPeer, bytes: Uint8Array) => void;
  readonly broadcastBinary: (bytes: Uint8Array, excludePeer?: TPeer) => void;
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
  readonly setTimer?: (fn: () => void, delayMs: number) => TTimer;
  readonly clearTimer?: (handle: TTimer) => void;
}

/**
 * Host-agnostic coordinator for pre-match waiting-room state, config edits, player
 * readiness, countdown timer scheduling, and match launch transitions.
 */
export class RoomLobbyController<
  TConfig extends BaseSimConfig,
  TPeer = unknown,
  TTimer = unknown,
> {
  private readonly deps: RoomLobbyControllerDeps<TConfig, TPeer, TTimer>;
  private readonly scheduleTimer: (fn: () => void, delayMs: number) => RoomCancelTimerFn;

  private _inLobby = false;
  private _readyMask = 0;
  private _launchAtMs = 0;
  private cancelCountdownTimer: RoomCancelTimerFn | null = null;

  public constructor(deps: RoomLobbyControllerDeps<TConfig, TPeer, TTimer>) {
    this.deps = deps;
    if (deps.setTimer !== undefined && deps.clearTimer !== undefined) {
      const setFn = deps.setTimer;
      const clearFn = deps.clearTimer;
      this.scheduleTimer = (fn, ms) => {
        const handle = setFn(fn, ms);
        return () => clearFn(handle);
      };
    } else {
      this.scheduleTimer = (fn, ms) => {
        const handle = setTimeout(fn, ms);
        return () => clearTimeout(handle);
      };
    }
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
    return this.cancelCountdownTimer !== null;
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
    if (this.cancelCountdownTimer !== null) {
      const cancel = this.cancelCountdownTimer;
      this.cancelCountdownTimer = null;
      cancel();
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

  public onSocketConnected(peer: TPeer, slot: number): void {
    if (this._inLobby) {
      if (slot >= 1) {
        this.applyPolicy('join', slot);
      } else {
        this.deps.sendBinary(peer, this.encodeStateFrame());
      }
    } else {
      this.deps.sendBinary(peer, this.encodeStateFrame());
    }
  }

  public onPlayerDisconnect(slot: number, excludePeer: TPeer): void {
    if (!this._inLobby) {
      return;
    }
    const slotBit = 1 << (slot - 1);
    this._readyMask = this._readyMask & ~slotBit & 0xff;
    this.applyPolicy('disconnect', slot, excludePeer);
  }

  public handleReadyFrame(
    peer: TPeer,
    attachment: SocketAttachment,
    branchId: number,
    ready: boolean,
  ): void {
    if (
      !this.deps.requirePlayerRole(
        peer,
        attachment,
        'Spectators cannot toggle waiting-room ready state',
      )
    ) {
      return;
    }
    if (!this._inLobby) {
      this.deps.sendBinary(
        peer,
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
    peer: TPeer,
    attachment: SocketAttachment,
    branchId: number,
    rawSeed: number,
    incomingConfig: TConfig,
  ): void {
    if (attachment.slot !== 1 || attachment.role !== 'host') {
      this.deps.sendBinary(
        peer,
        this.deps.encodeErrorFrame(
          WS_ERR_UNAUTHORIZED,
          'Only the room host can update waiting-room settings',
        ),
      );
      return;
    }
    if (!this._inLobby) {
      this.deps.sendBinary(
        peer,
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
    this.updateConfigSync(peer, attachment.slot, rawSeed, incomingConfig);
  }

  public handleStartFrame(
    peer: TPeer,
    attachment: SocketAttachment,
    branchId: number,
  ): void {
    if (attachment.slot !== 1 || attachment.role !== 'host') {
      this.deps.sendBinary(
        peer,
        this.deps.encodeErrorFrame(
          WS_ERR_UNAUTHORIZED,
          'Only the room host can launch the match',
        ),
      );
      return;
    }
    if (!this._inLobby) {
      this.deps.sendBinary(
        peer,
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
        peer,
        this.deps.encodeErrorFrame(
          WS_ERR_INVALID_LOBBY,
          'Waiting for players to ready up before launching',
        ),
      );
    }
  }

  public handleReturnToLobbyFrame(
    peer: TPeer,
    attachment: SocketAttachment,
    branchId: number,
  ): void {
    if (attachment.slot !== 1 || attachment.role !== 'host') {
      this.deps.sendBinary(
        peer,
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
    excludePeer?: TPeer,
  ): boolean {
    if (!this._inLobby) {
      return false;
    }
    const connectedMask = this.deps.getConnectedPlayerMask(excludePeer);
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
      this.deps.broadcastBinary(this.encodeStateFrame(), excludePeer);
      return event !== 'host_start';
    }

    this.clearCountdownTimer();
    this._launchAtMs = 0;
    this.persistLobbyColumnsSync();
    this.deps.broadcastBinary(this.encodeStateFrame(), excludePeer);
    return event !== 'host_start';
  }

  private scheduleCountdownTimer(delayMs: number): void {
    this.clearCountdownTimer();
    const clampedDelay = Math.max(
      1,
      Math.min(MAX_LOBBY_COUNTDOWN_MS, Math.ceil(delayMs)),
    );
    this.cancelCountdownTimer = this.scheduleTimer(() => {
      this.cancelCountdownTimer = null;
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
    peer: TPeer,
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
        peer,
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
