import type {
  BaseJoinRoomRequest,
  DefaultDigestSlotLabel,
  LockstepProtocolCodec,
  RoomSafeSpotRecord,
  RoomDesyncRecord,
} from '../protocol/index.ts';
import type {
  BaseSimCommand,
  BaseSimConfig,
  PeerLinkStatus,
} from '../sim/types.ts';
import type {
  LobbyConfigValidationContext,
  LobbyLaunchPolicy,
} from './lobbyPolicy.ts';
import type { PeerLinkRoomPolicy, PeerLinkThresholds } from './peerLinkTracker.ts';
import type { SocketAttachment } from './roomHelpers.ts';

/**
 * Channel delivery hint for host transports. WebSocket hosts treat both modes over
 * the ordered TCP stream; future WebRTC DataChannel / HTTP/3 WebTransport hosts can
 * route `'unreliable'` frames over unordered datagrams without breaking core callers.
 */
export type FrameDeliveryMode = 'reliable' | 'unreliable';

export interface CatchupQueryOptions {
  readonly ignoreSnapshots?: boolean;
  readonly fromTick?: number;
}

export interface CreateOrJoinRoomOptions {
  readonly creatorIpHash?: string;
}

export interface RoomInspectionSummary<
  TSlotLabel extends string = DefaultDigestSlotLabel,
  TMatchStatus extends number = number,
> {
  readonly initialized: boolean;
  readonly simVersion: string;
  readonly seed: number;
  readonly branchId: number;
  readonly currentTick: number;
  readonly paused: boolean;
  readonly matchStatus: TMatchStatus;
  readonly activeTimer: boolean;
  readonly connectedSockets: number;
  readonly connectedPlayerMask: number;
  readonly uploaderSlot: number;
  readonly tickCommandRowCount: number;
  readonly snapshotTicks: readonly number[];
  readonly safeSpots: readonly RoomSafeSpotRecord[];
  readonly desync: RoomDesyncRecord<TSlotLabel> | null;
  readonly inLobby: boolean;
  readonly lobbyReadyMask: number;
  readonly lobbyCountdownMs: number;
  readonly peerLinkStatuses: Readonly<Record<number, PeerLinkStatus>>;
}

export interface UploadSnapshotRpcResult {
  readonly accepted: boolean;
  readonly reason?: string;
}

export interface LockstepSnapshotHeaderView<TConfig> {
  readonly seed: number;
  readonly tick: number;
  readonly config: TConfig;
}

export interface RoomCustomFrameContext<
  TConfig extends BaseSimConfig,
  TMatchStatus extends number = number,
  TPeer = unknown,
> {
  readonly peer: TPeer;
  readonly attachment: SocketAttachment;
  readonly roomId: string;
  readonly seed: number;
  readonly config: TConfig;
  readonly branchId: number;
  readonly currentTick: number;
  readonly paused: boolean;
  readonly matchStatus: TMatchStatus;
  readonly endedMatchContinueEnabled: boolean;
  readonly hasActiveDesync: boolean;
  requirePlayerRole(unauthorizedMessage: string): boolean;
  sendBinary(targetPeer: TPeer, bytes: Uint8Array, delivery?: FrameDeliveryMode): void;
  sendError(errorCode: number, message: string): void;
  broadcastBinary(
    bytes: Uint8Array,
    excludePeer?: TPeer,
    delivery?: FrameDeliveryMode,
  ): void;
  setPausedStateSync(nextPaused: boolean, actorSlot: number): void;
  enableEndedMatchContinueSync(actorSlot: number): void;
  resetRoomSync(input: {
    readonly actorSlot: number;
    readonly seed: number;
    readonly config: TConfig;
    readonly paused: boolean;
    readonly enterLobby?: boolean;
  }): void;
}

export interface RoomPeerDisconnectContext<
  TConfig extends BaseSimConfig,
  TPeer = unknown,
> {
  readonly peer: TPeer;
  readonly slot: number;
  readonly config: TConfig;
  readonly branchId: number;
  readonly currentTick: number;
  broadcastBinary(
    bytes: Uint8Array,
    excludePeer?: TPeer,
    delivery?: FrameDeliveryMode,
  ): void;
}

export interface RoomLockstepAdapter<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TJoinReq extends BaseJoinRoomRequest = BaseJoinRoomRequest,
  TSlotLabel extends string = DefaultDigestSlotLabel,
  TMatchStatus extends number = number,
  TCustomC2S = never,
  TPeer = unknown,
> {
  readonly simVersion: string;
  readonly activeMatchStatus: TMatchStatus;
  readonly defaultTickHz?: number;
  readonly metaPersistIntervalTicks?: number;
  readonly defaultWaitingRoom?: boolean;
  readonly lobbyPolicy?: LobbyLaunchPolicy<TConfig>;
  readonly peerLinkPolicy?: PeerLinkRoomPolicy;
  readonly peerLinkThresholds?: Partial<PeerLinkThresholds>;
  /** Maximum concurrent connected spectator sockets per room (defaults to `32`). */
  readonly maxConnectedSpectators?: number;
  readonly nowMs?: () => number;
  readonly protocol: LockstepProtocolCodec<
    TConfig,
    TCmd,
    TSlotLabel,
    TMatchStatus,
    TCustomC2S,
    unknown
  >;
  createDefaultConfig(): TConfig;
  createRoomConfig(request: TJoinReq): TConfig;
  validateLobbyConfig?(
    nextConfig: TConfig,
    ctx: LobbyConfigValidationContext<TConfig>,
  ): TConfig;
  getPlayerCount(config: TConfig): number;
  configsEqual(a: TConfig, b: TConfig): boolean;
  stampIngressCommand(
    cmd: TCmd,
    tick: number,
    seq: number,
    playerSlot: number,
    config: TConfig,
  ): TCmd;
  inspectSnapshotHeader(
    stateBlob: Uint8Array,
    expectedSimVersion: string,
  ): LockstepSnapshotHeaderView<TConfig>;
  encodeReplayCommandStream(
    commands: readonly TCmd[],
    config: TConfig,
  ): Uint8Array;
  mergePausedCommands?(
    existingPending: readonly TCmd[],
    incomingStamped: readonly TCmd[],
    config: TConfig,
  ): { readonly nextPending: readonly TCmd[]; readonly changed: boolean };
  handleCustomFrame?(
    frame: TCustomC2S,
    ctx: RoomCustomFrameContext<TConfig, TMatchStatus, TPeer>,
  ): void;
  onPeerDisconnect?(ctx: RoomPeerDisconnectContext<TConfig, TPeer>): void;
  onPeerLinkTransition?(
    slot: number,
    nextState: PeerLinkStatus,
    tick: number,
    config: TConfig,
  ): readonly TCmd[] | null;
  onRoomReset?(config: TConfig): void;
}

/**
 * Host runtime port bridging `LockstepRoomCore` to Cloudflare Durable Objects,
 * Node.js WebSocket servers, or in-memory test harnesses.
 */
export interface RoomHostPort<TPeer = unknown> {
  /** Return currently open peers managed by the host (used for hibernation rehydration & broadcasts). */
  getOpenPeers(): readonly TPeer[];

  /** Read persisted/attached peer metadata (e.g. Cloudflare `ws.deserializeAttachment()`). */
  readPeerAttachment(peer: TPeer): unknown;

  /** Persist or clear peer attachment metadata (e.g. Cloudflare `ws.serializeAttachment(...)`). */
  writePeerAttachment(peer: TPeer, attachment: SocketAttachment | null): void;

  /** Send a binary protocol frame safely to a single peer (swallowing closed-socket errors). */
  sendBinary(peer: TPeer, bytes: Uint8Array, delivery?: FrameDeliveryMode): void;

  /** Send a text keepalive frame (such as `ls:pong`) safely to a single peer. */
  sendText(peer: TPeer, text: string): void;

  /** Close a peer connection safely with a valid WebSocket close code and reason. */
  closePeer(peer: TPeer, code: number, reason: string): void;

  /** Optional timer scheduler override for deterministic tests and virtual-clock simulations. */
  setTimer?(callback: () => void, delayMs: number): unknown;

  /** Optional timer cancellation companion to `setTimer`. */
  clearTimer?(handle: unknown): void;

  /** Optional background-task hook (e.g. Cloudflare `ctx.waitUntil`). */
  waitUntil?(promise: Promise<unknown>): void;
}

/**
 * Optional host-agnostic room creation and usage quota port consumed by `LockstepRoomCore`.
 * Implemented by Cloudflare `RoomQuotaTracker` (and pluggable for Redis/SQLite quotas on `/node`).
 */
export interface RoomQuotaPort {
  assertAndConsumeNewRoom(creatorIpHash: string | undefined): Promise<void>;
  recordWsMessage(): void;
  recordDirectRequest(): void;
  flush(): void;
}
