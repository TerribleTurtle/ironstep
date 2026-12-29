import {
  WS_C2S_COMMANDS,
  WS_C2S_SNAPSHOT_UPLOAD,
  WS_C2S_SNAPSHOT_UPLOAD_CHUNK,
  WS_C2S_SNAPSHOT_UPLOAD_LZ4,
  WS_ERR_BAD_FRAME,
  WS_ERR_DISALLOWED_CMD,
  WS_ERR_INVALID_LOBBY,
  WS_ERR_INVALID_REWIND,
  WS_ERR_INVALID_SNAPSHOT,
  WS_ERR_UNAUTHORIZED,
  coerceBinaryPayload,
  countMaskBits,
  peekClientSnapshotUpload,
  peekWsFrameOpcode,
  resolveLockstepTickIntervals,
} from '../protocol/index.ts';
import type {
  BaseJoinRoomRequest,
  DefaultDigestSlotLabel,
  RewindProposalReason,
} from '../protocol/index.ts';
import type {
  BaseSimCommand,
  BaseSimConfig,
  StateDigest,
} from '../sim/types.ts';
import type {
  FrameDeliveryMode,
  RoomCustomFrameContext,
  RoomLockstepAdapter,
  UploadSnapshotRpcResult,
} from './hostPort.ts';
import { isActivePlayerAttachment } from './roomHelpers.ts';
import type { SocketAttachment } from './roomHelpers.ts';
import type { RecordRewindVoteInput } from './roomRewindVote.ts';
import type {
  RoomSnapshotUploadManager,
  SnapshotUploadStageResult,
} from './roomSnapshotUploadManager.ts';

export const CLOCK_PING_COOLDOWN_MS = 250 as const;
export const RTC_SIGNAL_RATE_LIMIT_MAX = 64 as const;
export const RTC_SIGNAL_RATE_LIMIT_WINDOW_MS = 5000 as const;
export const CONTROL_FRAME_RATE_LIMIT_MAX = 16 as const;
export const SAFE_SPOT_DISMISS_RATE_LIMIT_MAX = 32 as const;
export const CONTROL_FRAME_RATE_LIMIT_WINDOW_MS = 5000 as const;

export interface RoomFrameDispatcherDeps<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TSlotLabel extends string = DefaultDigestSlotLabel,
  TMatchStatus extends number = number,
  TCustomC2S = never,
  TPeer extends object = object,
> {
  readonly adapter: RoomLockstepAdapter<
    TConfig,
    TCmd,
    BaseJoinRoomRequest,
    TSlotLabel,
    TMatchStatus,
    TCustomC2S,
    TPeer
  >;
  readonly snapshotUploads: RoomSnapshotUploadManager;
  readonly isAcceptingMessages: () => boolean;
  readonly recordWsQuota: () => void;
  readonly readPeerAttachment: (peer: TPeer) => SocketAttachment | null;
  readonly findOpenPeerBySlot: (slot: number) => TPeer | null;
  readonly getDesignatedUploaderSlot: () => number;
  readonly getConnectedPlayerMask: () => number;
  readonly sendText: (peer: TPeer, text: string) => void;
  readonly sendBinary: (
    peer: TPeer,
    bytes: Uint8Array,
    delivery?: FrameDeliveryMode,
  ) => void;
  readonly broadcastBinary: (
    bytes: Uint8Array,
    excludePeer?: TPeer,
    delivery?: FrameDeliveryMode,
  ) => void;
  readonly getRoomId: () => string;
  readonly getSeed: () => number;
  readonly getConfig: () => TConfig;
  readonly getBranchId: () => number;
  readonly getCurrentTick: () => number;
  readonly isPaused: () => boolean;
  readonly getMatchStatus: () => TMatchStatus;
  readonly isEndedMatchContinueEnabled: () => boolean;
  readonly hasActiveDesync: () => boolean;
  readonly isInLobby: () => boolean;
  readonly shouldRunMetronome: () => boolean;
  readonly resolveRoomTickHz: () => number;
  readonly nowMs: () => number;
  readonly onEnableEndedMatchContinueSync: (actorSlot: number) => void;
  readonly onSetPausedStateSync: (nextPaused: boolean, actorSlot: number) => void;
  readonly onResetRoomMatchSync: (input: {
    readonly actorSlot: number;
    readonly seed: number;
    readonly config: TConfig;
    readonly paused: boolean;
    readonly enterLobby?: boolean;
  }) => void;
  readonly onCommandsFrame: (
    playerSlot: number,
    commands: readonly TCmd[],
    requestedTick: number,
  ) => void;
  readonly onHeartbeatFrame: (
    slot: number,
    tick: number,
    hashes: StateDigest,
    matchStatus: TMatchStatus,
    snapshotSha256: Uint8Array | undefined,
  ) => void;
  readonly onStagedSnapshotReady: (
    staged: Extract<SnapshotUploadStageResult, { readonly kind: 'ready' }>,
  ) => UploadSnapshotRpcResult;
  readonly onRecordPeerLinkActivity: (
    slot: number,
    heartbeatLagTicks?: number,
  ) => void;
  readonly onSyncMetronome: () => void;
  readonly isDuplicateRewindVote: (input: RecordRewindVoteInput) => boolean;
  readonly onProcessRewindVote: (
    voterSlot: number,
    branchId: number,
    rawTargetTick: number,
    pause?: boolean,
    reason?: RewindProposalReason,
  ) => void;
  readonly onProcessRewindCancel: (actorSlot: number, branchId: number) => void;
  readonly onDismissSafeSpot: (safeSpotId: number) => void;
  readonly onLobbyReady: (
    peer: TPeer,
    attachment: SocketAttachment,
    branchId: number,
    ready: boolean,
  ) => void;
  readonly onLobbyConfig: (
    peer: TPeer,
    attachment: SocketAttachment,
    branchId: number,
    rawSeed: number,
    incomingConfig: TConfig,
  ) => void;
  readonly onLobbyStart: (
    peer: TPeer,
    attachment: SocketAttachment,
    branchId: number,
  ) => void;
  readonly onReturnToLobby: (
    peer: TPeer,
    attachment: SocketAttachment,
    branchId: number,
  ) => void;
}

/**
 * Inbound WebSocket frame router, sliding-window rate limiter, and
 * `RoomCustomFrameContext` adapter extracted from `LockstepRoomCore`.
 */
export class RoomFrameDispatcher<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TSlotLabel extends string = DefaultDigestSlotLabel,
  TMatchStatus extends number = number,
  TCustomC2S = never,
  TPeer extends object = object,
> {
  private readonly deps: RoomFrameDispatcherDeps<
    TConfig,
    TCmd,
    TSlotLabel,
    TMatchStatus,
    TCustomC2S,
    TPeer
  >;
  private readonly lastClockPingByUid = new Map<string, number>();
  private readonly rtcSignalTimestampsByUid = new Map<string, number[]>();
  private readonly controlFrameTimestampsByKey = new Map<string, number[]>();

  public constructor(
    deps: RoomFrameDispatcherDeps<
      TConfig,
      TCmd,
      TSlotLabel,
      TMatchStatus,
      TCustomC2S,
      TPeer
    >,
  ) {
    this.deps = deps;
  }

  public clear(): void {
    this.lastClockPingByUid.clear();
    this.rtcSignalTimestampsByUid.clear();
    this.controlFrameTimestampsByKey.clear();
  }

  public requirePlayerRole(
    peer: TPeer,
    attachment: SocketAttachment,
    unauthorizedMessage: string,
  ): boolean {
    const playerCount = this.deps.adapter.getPlayerCount(this.deps.getConfig());
    if (!isActivePlayerAttachment(attachment, playerCount)) {
      this.sendErrorFrame(peer, WS_ERR_UNAUTHORIZED, unauthorizedMessage);
      return false;
    }
    return true;
  }

  public consumeControlFrameQuota(
    actionKey: string,
    playerUid: string,
    nowMs: number,
    maxPerWindow: number = CONTROL_FRAME_RATE_LIMIT_MAX,
  ): boolean {
    return this.consumeSlidingWindowQuota(
      this.controlFrameTimestampsByKey,
      `${actionKey}:${playerUid}`,
      nowMs,
      CONTROL_FRAME_RATE_LIMIT_WINDOW_MS,
      maxPerWindow,
      128,
    );
  }

  public handlePeerMessage(
    peer: TPeer,
    message: ArrayBuffer | Uint8Array | string,
    _delivery: FrameDeliveryMode = 'reliable',
  ): void {
    const { deps } = this;
    if (!deps.isAcceptingMessages()) {
      return;
    }
    deps.recordWsQuota();
    if (typeof message === 'string') {
      if (message === deps.adapter.protocol.keepalivePing) {
        deps.sendText(peer, deps.adapter.protocol.keepalivePong);
      }
      return;
    }

    const attachment = deps.readPeerAttachment(peer);
    if (attachment === null) {
      this.sendErrorFrame(
        peer,
        WS_ERR_UNAUTHORIZED,
        'Missing WebSocket attachment',
      );
      return;
    }

    const bytes = coerceBinaryPayload(message);
    if (bytes === null) {
      this.sendErrorFrame(
        peer,
        WS_ERR_BAD_FRAME,
        'Unsupported binary frame payload',
      );
      return;
    }

    const opcode = peekWsFrameOpcode(bytes);
    if (
      opcode === WS_C2S_SNAPSHOT_UPLOAD ||
      opcode === WS_C2S_SNAPSHOT_UPLOAD_LZ4 ||
      opcode === WS_C2S_SNAPSHOT_UPLOAD_CHUNK
    ) {
      if (
        !this.requireActiveMatchPlayer(
          peer,
          attachment,
          'Spectators cannot upload snapshots',
          'Cannot upload snapshots before match starts',
        )
      ) {
        return;
      }
      let peeked;
      try {
        peeked = peekClientSnapshotUpload(bytes);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        this.sendErrorFrame(peer, WS_ERR_BAD_FRAME, msg);
        return;
      }
      if (peeked === null) {
        this.sendErrorFrame(peer, WS_ERR_BAD_FRAME, 'Empty snapshot upload frame');
        return;
      }
      const staged = deps.snapshotUploads.stagePeekedUpload(
        {
          uploaderSlot: attachment.slot,
          designatedUploaderSlot: deps.getDesignatedUploaderSlot(),
          roomBranchId: deps.getBranchId(),
          currentTick: deps.getCurrentTick(),
          hasActiveDesync: deps.hasActiveDesync(),
          nowMs: deps.nowMs(),
          tickHz: deps.resolveRoomTickHz(),
        },
        peeked,
      );
      switch (staged.kind) {
        case 'bad_wire_frame':
          this.sendErrorFrame(peer, WS_ERR_BAD_FRAME, staged.message);
          return;
        case 'rejected':
          this.reportSnapshotUploadResult(peer, attachment.slot, {
            accepted: false,
            reason: staged.reason,
          });
          return;
        case 'chunk_buffered':
          this.reportSnapshotUploadResult(peer, attachment.slot, {
            accepted: true,
          });
          return;
        case 'ready': {
          const res = deps.onStagedSnapshotReady(staged);
          this.reportSnapshotUploadResult(peer, attachment.slot, res);
          return;
        }
      }
    }

    const roomConfig = deps.getConfig();
    let tagged;
    try {
      tagged = deps.adapter.protocol.decodeClientWsFrameTagged(
        bytes,
        roomConfig,
      );
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      const code =
        opcode === WS_C2S_COMMANDS && msg.includes('disallowed')
          ? WS_ERR_DISALLOWED_CMD
          : WS_ERR_BAD_FRAME;
      this.sendErrorFrame(peer, code, msg);
      return;
    }

    if (tagged.kind === 'custom') {
      if (deps.adapter.handleCustomFrame === undefined) {
        this.sendErrorFrame(
          peer,
          WS_ERR_BAD_FRAME,
          `Unsupported custom client frame opcode: 0x${tagged.opcode.toString(16)}`,
        );
        return;
      }
      const customCtx: RoomCustomFrameContext<TConfig, TMatchStatus, TPeer> = {
        peer,
        attachment,
        roomId: deps.getRoomId(),
        seed: deps.getSeed(),
        config: roomConfig,
        branchId: deps.getBranchId(),
        currentTick: deps.getCurrentTick(),
        paused: deps.isPaused(),
        matchStatus: deps.getMatchStatus(),
        endedMatchContinueEnabled: deps.isEndedMatchContinueEnabled(),
        hasActiveDesync: deps.hasActiveDesync(),
        requirePlayerRole: (unauthorizedMessage) =>
          this.requirePlayerRole(peer, attachment, unauthorizedMessage),
        sendBinary: (targetPeer, payload, delivery) =>
          deps.sendBinary(targetPeer, payload, delivery ?? 'reliable'),
        sendError: (errorCode, errorMessage) =>
          this.sendErrorFrame(peer, errorCode, errorMessage),
        broadcastBinary: (payload, excludePeer, delivery) =>
          deps.broadcastBinary(payload, excludePeer, delivery),
        setPausedStateSync: (nextPaused, actorSlot) =>
          deps.onSetPausedStateSync(nextPaused, actorSlot),
        enableEndedMatchContinueSync: (actorSlot) =>
          deps.onEnableEndedMatchContinueSync(actorSlot),
        resetRoomSync: (input) => deps.onResetRoomMatchSync(input),
      };
      try {
        deps.adapter.handleCustomFrame(tagged.frame, customCtx);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        this.sendErrorFrame(peer, WS_ERR_BAD_FRAME, msg);
      }
      return;
    }

    const decoded = tagged.frame;
    const branchId = deps.getBranchId();
    const currentTick = deps.getCurrentTick();

    switch (decoded.type) {
      case 'commands': {
        if (
          !this.requireActiveMatchPlayer(
            peer,
            attachment,
            'Spectators cannot enqueue simulation commands',
            'Match has not started yet',
          )
        ) {
          return;
        }
        if (decoded.packet.branchId !== branchId) {
          return;
        }
        try {
          deps.onCommandsFrame(
            attachment.slot,
            decoded.packet.commands,
            decoded.packet.tick,
          );
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          const code = msg.includes('disallowed')
            ? WS_ERR_DISALLOWED_CMD
            : WS_ERR_BAD_FRAME;
          this.sendErrorFrame(peer, code, msg);
          return;
        }
        deps.onRecordPeerLinkActivity(attachment.slot);
        deps.onSyncMetronome();
        return;
      }

      case 'heartbeat': {
        if (
          !this.requireActiveMatchPlayer(
            peer,
            attachment,
            'Spectators cannot report simulation heartbeats',
            'Match has not started yet',
          )
        ) {
          return;
        }
        if (decoded.branchId !== branchId || decoded.tick > currentTick) {
          return;
        }
        const hbWindowTicks = Math.max(
          128,
          resolveLockstepTickIntervals(deps.resolveRoomTickHz())
            .snapshotUploadIntervalTicks,
        );
        const minHeartbeatTick =
          currentTick > hbWindowTicks
            ? (currentTick - hbWindowTicks) >>> 0
            : 0;
        if (decoded.tick < minHeartbeatTick) {
          return;
        }
        deps.onHeartbeatFrame(
          attachment.slot,
          decoded.tick,
          decoded.hashes,
          decoded.matchStatus,
          decoded.snapshotSha256,
        );
        return;
      }

      case 'snapshotUpload':
      case 'snapshotUploadChunk': {
        // Handled above via zero-copy peekClientSnapshotUpload before decodeClientWsFrameTagged.
        return;
      }

      case 'pause': {
        if (
          !this.requireActiveMatchPlayer(
            peer,
            attachment,
            'Spectators cannot toggle pause',
            'Match has not started yet',
          )
        ) {
          return;
        }
        if (decoded.branchId !== branchId) {
          return;
        }
        if (!decoded.paused && deps.hasActiveDesync()) {
          this.sendErrorFrame(
            peer,
            WS_ERR_BAD_FRAME,
            'Room is halted due to desync; rewind to recover',
          );
          return;
        }
        if (
          !decoded.paused &&
          deps.getMatchStatus() !== deps.adapter.activeMatchStatus &&
          !deps.isEndedMatchContinueEnabled()
        ) {
          this.sendErrorFrame(
            peer,
            WS_ERR_BAD_FRAME,
            'Match has ended; continue in sandbox or reset to unpause',
          );
          return;
        }
        if (decoded.paused === deps.isPaused()) {
          return;
        }
        if (
          !this.consumeControlFrameQuota(
            'pause',
            attachment.playerUid,
            deps.nowMs(),
            CONTROL_FRAME_RATE_LIMIT_MAX,
          )
        ) {
          return;
        }
        deps.onSetPausedStateSync(decoded.paused, attachment.slot);
        return;
      }

      case 'rewindVote': {
        if (
          !this.requireActiveMatchPlayer(
            peer,
            attachment,
            'Spectators cannot vote to rewind',
            'Cannot rewind before match starts',
          )
        ) {
          return;
        }
        if (decoded.branchId !== branchId) {
          return;
        }
        const connectedMask = deps.getConnectedPlayerMask();
        if (
          deps.isDuplicateRewindVote({
            voterSlot: attachment.slot,
            branchId: decoded.branchId,
            currentBranchId: branchId,
            rawTargetTick: decoded.targetTick,
            currentTick,
            connectedPlayerCount: countMaskBits(connectedMask),
            connectedPlayerMask: connectedMask,
            ...(decoded.pause !== undefined ? { pause: decoded.pause } : {}),
            ...(decoded.reason !== undefined ? { reason: decoded.reason } : {}),
          })
        ) {
          return;
        }
        if (
          !this.consumeControlFrameQuota(
            'rewindVote',
            attachment.playerUid,
            deps.nowMs(),
            CONTROL_FRAME_RATE_LIMIT_MAX,
          )
        ) {
          return;
        }
        try {
          deps.onProcessRewindVote(
            attachment.slot,
            decoded.branchId,
            decoded.targetTick,
            decoded.pause,
            decoded.reason,
          );
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          this.sendErrorFrame(peer, WS_ERR_INVALID_REWIND, msg);
        }
        return;
      }

      case 'rewindCancel': {
        if (
          !this.requirePlayerRole(
            peer,
            attachment,
            'Spectators cannot cancel or decline rewinds',
          )
        ) {
          return;
        }
        if (decoded.branchId !== branchId) {
          return;
        }
        deps.onProcessRewindCancel(attachment.slot, decoded.branchId);
        return;
      }

      case 'dismissSafeSpot': {
        if (
          !this.requirePlayerRole(
            peer,
            attachment,
            'Spectators cannot dismiss Safe-Spots',
          )
        ) {
          return;
        }
        if (decoded.branchId !== branchId) {
          return;
        }
        if (
          !this.consumeControlFrameQuota(
            'dismissSafeSpot',
            attachment.playerUid,
            deps.nowMs(),
            SAFE_SPOT_DISMISS_RATE_LIMIT_MAX,
          )
        ) {
          return;
        }
        deps.onDismissSafeSpot(decoded.safeSpotId);
        return;
      }

      case 'lobbyReady': {
        deps.onLobbyReady(peer, attachment, decoded.branchId, decoded.ready);
        return;
      }

      case 'lobbyConfig': {
        deps.onLobbyConfig(
          peer,
          attachment,
          decoded.branchId,
          decoded.seed,
          decoded.config,
        );
        return;
      }

      case 'lobbyStart': {
        deps.onLobbyStart(peer, attachment, decoded.branchId);
        return;
      }

      case 'returnToLobby': {
        deps.onReturnToLobby(peer, attachment, decoded.branchId);
        return;
      }

      case 'clockPing': {
        if (
          !this.requirePlayerRole(
            peer,
            attachment,
            'Spectators cannot send clock pings',
          )
        ) {
          return;
        }
        if (!deps.shouldRunMetronome() || decoded.branchId !== branchId) {
          return;
        }
        deps.onRecordPeerLinkActivity(attachment.slot);
        const now = deps.nowMs();
        const lastPingMs = this.lastClockPingByUid.get(attachment.playerUid);
        if (
          lastPingMs !== undefined &&
          now - lastPingMs < CLOCK_PING_COOLDOWN_MS
        ) {
          return;
        }
        if (this.lastClockPingByUid.size >= 128) {
          for (const [uid, ts] of this.lastClockPingByUid) {
            if (now - ts >= CLOCK_PING_COOLDOWN_MS) {
              this.lastClockPingByUid.delete(uid);
            }
          }
        }
        this.lastClockPingByUid.set(attachment.playerUid, now);
        deps.sendBinary(
          peer,
          deps.adapter.protocol.encodeServerClockPongFrame({
            branchId,
            seq: decoded.seq,
            clientSendMs: decoded.clientSendMs,
            serverTick: currentTick,
          }),
          'reliable',
        );
        return;
      }

      case 'rtcSignal': {
        if (
          !this.requirePlayerRole(
            peer,
            attachment,
            'Spectators cannot relay WebRTC signaling',
          )
        ) {
          return;
        }
        if (decoded.branchId !== branchId) {
          return;
        }
        const playerCount = deps.adapter.getPlayerCount(roomConfig);
        if (decoded.toSlot < 1 || decoded.toSlot > playerCount) {
          this.sendErrorFrame(
            peer,
            WS_ERR_BAD_FRAME,
            `Invalid rtcSignal target slot: ${decoded.toSlot}`,
          );
          return;
        }
        if (decoded.toSlot === attachment.slot) {
          this.sendErrorFrame(
            peer,
            WS_ERR_BAD_FRAME,
            'Cannot relay WebRTC signaling to self',
          );
          return;
        }
        if (!this.consumeRtcSignalQuota(attachment.playerUid, deps.nowMs())) {
          return;
        }
        const targetPeer = deps.findOpenPeerBySlot(decoded.toSlot);
        if (targetPeer === null) {
          return;
        }
        deps.sendBinary(
          targetPeer,
          deps.adapter.protocol.encodeServerRtcSignalFrame({
            branchId,
            fromSlot: attachment.slot,
            signalKind: decoded.signalKind,
            payload: decoded.payload,
          }),
          'reliable',
        );
        return;
      }
    }
  }

  private sendErrorFrame(peer: TPeer, errorCode: number, message: string): void {
    this.deps.sendBinary(
      peer,
      this.deps.adapter.protocol.encodeServerErrorFrame(errorCode, message),
      'reliable',
    );
  }

  private requireActiveMatchPlayer(
    peer: TPeer,
    attachment: SocketAttachment,
    spectatorMsg: string,
    lobbyMsg: string,
  ): boolean {
    if (!this.requirePlayerRole(peer, attachment, spectatorMsg)) {
      return false;
    }
    if (this.deps.isInLobby()) {
      this.sendErrorFrame(peer, WS_ERR_INVALID_LOBBY, lobbyMsg);
      return false;
    }
    return true;
  }

  private reportSnapshotUploadResult(
    peer: TPeer,
    slot: number,
    res: UploadSnapshotRpcResult,
  ): void {
    if (res.accepted) {
      this.deps.onRecordPeerLinkActivity(slot);
    } else if (res.reason !== undefined && res.reason !== 'stale_branch') {
      this.sendErrorFrame(peer, WS_ERR_INVALID_SNAPSHOT, res.reason);
    }
  }

  private consumeSlidingWindowQuota(
    buckets: Map<string, number[]>,
    key: string,
    nowMs: number,
    windowMs: number,
    maxPerWindow: number,
    maxBuckets: number,
  ): boolean {
    const cutoff = nowMs - windowMs;
    let timestamps = buckets.get(key);
    if (timestamps === undefined) {
      if (buckets.size >= maxBuckets) {
        for (const [entryKey, list] of buckets) {
          const newest = list[list.length - 1];
          if (newest === undefined || newest <= cutoff) {
            buckets.delete(entryKey);
          }
        }
      }
      timestamps = [];
      buckets.set(key, timestamps);
    }
    let dropCount = 0;
    while (
      dropCount < timestamps.length &&
      (timestamps[dropCount] ?? 0) <= cutoff
    ) {
      dropCount++;
    }
    if (dropCount > 0) {
      timestamps.splice(0, dropCount);
    }
    if (timestamps.length >= maxPerWindow) {
      return false;
    }
    timestamps.push(nowMs);
    return true;
  }

  private consumeRtcSignalQuota(playerUid: string, nowMs: number): boolean {
    return this.consumeSlidingWindowQuota(
      this.rtcSignalTimestampsByUid,
      playerUid,
      nowMs,
      RTC_SIGNAL_RATE_LIMIT_WINDOW_MS,
      RTC_SIGNAL_RATE_LIMIT_MAX,
      32,
    );
  }
}
