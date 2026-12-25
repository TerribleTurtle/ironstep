import { DurableObject } from 'cloudflare:workers';
import { extractWsSessionToken } from '../protocol/index.ts';
import type {
  BaseJoinRoomRequest,
  DefaultDigestSlotLabel,
  JoinRoomResponse,
  LockstepProtocolCodec,
  RoomBugBundle,
} from '../protocol/index.ts';
import type {
  BaseSimCommand,
  BaseSimConfig,
  PeerLinkStatus,
} from '../sim/types.ts';
import type {
  LobbyConfigValidationContext,
  LobbyLaunchPolicy,
} from '../room/lobbyPolicy.ts';
import {
  CLOCK_PING_COOLDOWN_MS,
  LockstepRoomCore,
} from '../room/lockstepRoomCore.ts';
import type {
  CatchupQueryOptions,
  CreateOrJoinRoomOptions,
  LockstepSnapshotHeaderView,
  RoomInspectionSummary,
  RoomLockstepAdapter,
  UploadSnapshotRpcResult,
} from '../room/hostPort.ts';
import type {
  PeerLinkRoomPolicy,
  PeerLinkThresholds,
} from '../room/peerLinkTracker.ts';
import {
  extractBearerToken,
  isSendableCloseCode,
} from '../room/roomHelpers.ts';
import type { SocketAttachment } from '../room/roomHelpers.ts';
import type {
  QuotaNamespaceBinding,
  QuotaStubLike,
} from '../room/roomQuotaTracker.ts';
import { createCloudflareSqlPort } from './cloudflareSqlPort.ts';

const WS_READY_STATE_OPEN = 1 as const;

export { CLOCK_PING_COOLDOWN_MS };
export type {
  CatchupQueryOptions,
  CreateOrJoinRoomOptions,
  LockstepSnapshotHeaderView,
  QuotaNamespaceBinding,
  QuotaStubLike,
  RoomInspectionSummary,
  UploadSnapshotRpcResult,
};

export interface LockstepRoomEnv {
  readonly QUOTA_DO?: QuotaNamespaceBinding | undefined;
}

export interface LockstepCustomFrameContext<
  TConfig extends BaseSimConfig,
  TMatchStatus extends number = number,
> {
  readonly ws: WebSocket;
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
  sendBinary(targetWs: WebSocket, bytes: Uint8Array): void;
  sendError(errorCode: number, message: string): void;
  broadcastBinary(bytes: Uint8Array, excludeWs?: WebSocket): void;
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

export interface LockstepPeerDisconnectContext<TConfig extends BaseSimConfig> {
  readonly ws: WebSocket;
  readonly slot: number;
  readonly config: TConfig;
  readonly branchId: number;
  readonly currentTick: number;
  broadcastBinary(bytes: Uint8Array, excludeWs?: WebSocket): void;
}

export interface GameLockstepAdapter<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TJoinReq extends BaseJoinRoomRequest = BaseJoinRoomRequest,
  TSlotLabel extends string = DefaultDigestSlotLabel,
  TMatchStatus extends number = number,
  TCustomC2S = never,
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
    ctx: LockstepCustomFrameContext<TConfig, TMatchStatus>,
  ): void;
  onPeerDisconnect?(ctx: LockstepPeerDisconnectContext<TConfig>): void;
  onPeerLinkTransition?(
    slot: number,
    nextState: PeerLinkStatus,
    tick: number,
    config: TConfig,
  ): readonly TCmd[] | null;
  onRoomReset?(config: TConfig): void;
}

function adaptCloudflareLockstepAdapter<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TJoinReq extends BaseJoinRoomRequest,
  TSlotLabel extends string,
  TMatchStatus extends number,
  TCustomC2S,
>(
  adapter: GameLockstepAdapter<
    TConfig,
    TCmd,
    TJoinReq,
    TSlotLabel,
    TMatchStatus,
    TCustomC2S
  >,
): RoomLockstepAdapter<
  TConfig,
  TCmd,
  TJoinReq,
  TSlotLabel,
  TMatchStatus,
  TCustomC2S,
  WebSocket
> {
  const validateLobbyConfig = adapter.validateLobbyConfig;
  const mergePausedCommands = adapter.mergePausedCommands;
  const handleCustomFrame = adapter.handleCustomFrame;
  const onPeerDisconnect = adapter.onPeerDisconnect;
  const onPeerLinkTransition = adapter.onPeerLinkTransition;
  const onRoomReset = adapter.onRoomReset;
  const nowMs = adapter.nowMs;

  return {
    simVersion: adapter.simVersion,
    activeMatchStatus: adapter.activeMatchStatus,
    ...(adapter.defaultTickHz !== undefined
      ? { defaultTickHz: adapter.defaultTickHz }
      : {}),
    ...(adapter.metaPersistIntervalTicks !== undefined
      ? { metaPersistIntervalTicks: adapter.metaPersistIntervalTicks }
      : {}),
    ...(adapter.defaultWaitingRoom !== undefined
      ? { defaultWaitingRoom: adapter.defaultWaitingRoom }
      : {}),
    ...(adapter.lobbyPolicy !== undefined
      ? { lobbyPolicy: adapter.lobbyPolicy }
      : {}),
    ...(adapter.peerLinkPolicy !== undefined
      ? { peerLinkPolicy: adapter.peerLinkPolicy }
      : {}),
    ...(adapter.peerLinkThresholds !== undefined
      ? { peerLinkThresholds: adapter.peerLinkThresholds }
      : {}),
    ...(adapter.maxConnectedSpectators !== undefined
      ? { maxConnectedSpectators: adapter.maxConnectedSpectators }
      : {}),
    ...(nowMs !== undefined ? { nowMs: () => nowMs.call(adapter) } : {}),
    protocol: adapter.protocol,
    createDefaultConfig: () => adapter.createDefaultConfig(),
    createRoomConfig: (request) => adapter.createRoomConfig(request),
    ...(validateLobbyConfig !== undefined
      ? {
          validateLobbyConfig: (nextConfig, ctx) =>
            validateLobbyConfig.call(adapter, nextConfig, ctx),
        }
      : {}),
    getPlayerCount: (config) => adapter.getPlayerCount(config),
    configsEqual: (a, b) => adapter.configsEqual(a, b),
    stampIngressCommand: (cmd, tick, seq, playerSlot, config) =>
      adapter.stampIngressCommand(cmd, tick, seq, playerSlot, config),
    inspectSnapshotHeader: (stateBlob, expectedSimVersion) =>
      adapter.inspectSnapshotHeader(stateBlob, expectedSimVersion),
    encodeReplayCommandStream: (commands, config) =>
      adapter.encodeReplayCommandStream(commands, config),
    ...(mergePausedCommands !== undefined
      ? {
          mergePausedCommands: (existingPending, incomingStamped, config) =>
            mergePausedCommands.call(
              adapter,
              existingPending,
              incomingStamped,
              config,
            ),
        }
      : {}),
    ...(handleCustomFrame !== undefined
      ? {
          handleCustomFrame: (frame, coreCtx) => {
            handleCustomFrame.call(adapter, frame, {
              ws: coreCtx.peer,
              attachment: coreCtx.attachment,
              roomId: coreCtx.roomId,
              seed: coreCtx.seed,
              config: coreCtx.config,
              branchId: coreCtx.branchId,
              currentTick: coreCtx.currentTick,
              paused: coreCtx.paused,
              matchStatus: coreCtx.matchStatus,
              endedMatchContinueEnabled: coreCtx.endedMatchContinueEnabled,
              hasActiveDesync: coreCtx.hasActiveDesync,
              requirePlayerRole: (msg) => coreCtx.requirePlayerRole(msg),
              sendBinary: (targetWs, bytes) => coreCtx.sendBinary(targetWs, bytes),
              sendError: (code, msg) => coreCtx.sendError(code, msg),
              broadcastBinary: (bytes, excludeWs) =>
                coreCtx.broadcastBinary(bytes, excludeWs),
              setPausedStateSync: (nextPaused, actorSlot) =>
                coreCtx.setPausedStateSync(nextPaused, actorSlot),
              enableEndedMatchContinueSync: (actorSlot) =>
                coreCtx.enableEndedMatchContinueSync(actorSlot),
              resetRoomSync: (input) => coreCtx.resetRoomSync(input),
            });
          },
        }
      : {}),
    ...(onPeerDisconnect !== undefined
      ? {
          onPeerDisconnect: (coreCtx) => {
            onPeerDisconnect.call(adapter, {
              ws: coreCtx.peer,
              slot: coreCtx.slot,
              config: coreCtx.config,
              branchId: coreCtx.branchId,
              currentTick: coreCtx.currentTick,
              broadcastBinary: (bytes, excludeWs) =>
                coreCtx.broadcastBinary(bytes, excludeWs),
            });
          },
        }
      : {}),
    ...(onPeerLinkTransition !== undefined
      ? {
          onPeerLinkTransition: (slot, nextState, tick, config) =>
            onPeerLinkTransition.call(adapter, slot, nextState, tick, config),
        }
      : {}),
    ...(onRoomReset !== undefined
      ? {
          onRoomReset: (config) => onRoomReset.call(adapter, config),
        }
      : {}),
  };
}

/**
 * Reusable SQLite-backed Cloudflare Durable Object implementing deterministic lockstep
 * Command-Relay with Hybrid Active Metronome + Clean WebSocket Hibernation (`0` `setAlarm()`,
 * `0` ambient `Env`, lazy SQLite schema init, and `transactionSync()` truncate-on-rewind).
 *
 * Delegates all protocol and room state-machine logic to host-agnostic `LockstepRoomCore`.
 */
export class LockstepRoomDO<
  TEnv extends LockstepRoomEnv,
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TJoinReq extends BaseJoinRoomRequest = BaseJoinRoomRequest,
  TSlotLabel extends string = DefaultDigestSlotLabel,
  TMatchStatus extends number = number,
  TCustomC2S = never,
> extends DurableObject<TEnv> {
  protected readonly adapter: GameLockstepAdapter<
    TConfig,
    TCmd,
    TJoinReq,
    TSlotLabel,
    TMatchStatus,
    TCustomC2S
  >;

  private readonly core: LockstepRoomCore<
    TConfig,
    TCmd,
    TJoinReq,
    TSlotLabel,
    TMatchStatus,
    TCustomC2S,
    WebSocket
  >;

  public constructor(
    ctx: DurableObjectState,
    env: TEnv,
    adapter: GameLockstepAdapter<
      TConfig,
      TCmd,
      TJoinReq,
      TSlotLabel,
      TMatchStatus,
      TCustomC2S
    >,
  ) {
    super(ctx, env);
    this.adapter = adapter;

    const sqlPort = createCloudflareSqlPort(this.ctx.storage.sql, (fn) =>
      this.ctx.storage.transactionSync(fn),
    );
    this.core = new LockstepRoomCore({
      adapter: adaptCloudflareLockstepAdapter(adapter),
      sql: sqlPort,
      getQuotaBinding: () => this.env.QUOTA_DO,
      host: {
        getOpenPeers: () => {
          const all = this.ctx.getWebSockets();
          const open: WebSocket[] = [];
          for (let i = 0; i < all.length; i++) {
            const ws = all[i];
            if (ws !== undefined && ws.readyState === WS_READY_STATE_OPEN) {
              open.push(ws);
            }
          }
          return open;
        },
        readPeerAttachment: (ws) => ws.deserializeAttachment(),
        writePeerAttachment: (ws, attachment) => {
          try {
            ws.serializeAttachment(attachment);
          } catch {
            // Ignore attachment errors on closing sockets
          }
        },
        sendBinary: (ws, bytes) => {
          this.sendBinarySafe(ws, bytes);
        },
        sendText: (ws, text) => {
          try {
            ws.send(text);
          } catch {
            // Ignore closed socket
          }
        },
        closePeer: (ws, code, reason) => {
          try {
            if (isSendableCloseCode(code)) {
              ws.close(code, reason);
            } else {
              ws.close();
            }
          } catch {
            // Socket may already be closed on abnormal 1006 disconnect
          }
        },
        waitUntil: (promise) => this.ctx.waitUntil(promise),
      },
    });

    this.ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair(
        adapter.protocol.keepalivePing,
        adapter.protocol.keepalivePong,
      ),
    );
    ctx.blockConcurrencyWhile(async () => {
      this.core.rehydrateFromStorageSync();
    });
  }

  public async createOrJoinRoom(
    roomId: string,
    request?: TJoinReq,
    options: CreateOrJoinRoomOptions = {},
  ): Promise<JoinRoomResponse<TMatchStatus>> {
    return this.core.createOrJoinRoom(roomId, request, options);
  }

  public async getCatchupBundleBytes(
    options: CatchupQueryOptions = {},
  ): Promise<Uint8Array> {
    return this.core.getCatchupBundleBytes(options);
  }

  public async getRoomInspection(): Promise<
    RoomInspectionSummary<TSlotLabel, TMatchStatus>
  > {
    return this.core.getRoomInspection();
  }

  public async uploadSnapshot(
    sessionToken: string,
    branchId: number,
    tick: number,
    rootHash: number,
    stateBlob: Uint8Array,
  ): Promise<UploadSnapshotRpcResult> {
    return this.core.uploadSnapshot(
      sessionToken,
      branchId,
      tick,
      rootHash,
      stateBlob,
    );
  }

  public async exportBugBundle(
    roomId?: string,
  ): Promise<RoomBugBundle<TSlotLabel>> {
    return this.core.exportBugBundle(roomId);
  }

  public async stepAuthoritativeTicks(count = 1): Promise<number> {
    return this.core.stepAuthoritativeTicks(count);
  }

  public override async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return Response.json(
        { error: 'Expected WebSocket Upgrade request' },
        { status: 426 },
      );
    }
    if (!this.core.isInitialized()) {
      return Response.json(
        { error: 'Room has not been initialized yet; POST /join first' },
        { status: 404 },
      );
    }

    const protoHeader = request.headers.get('Sec-WebSocket-Protocol');
    const wsToken =
      extractWsSessionToken(protoHeader) ??
      extractBearerToken(request.headers.get('Authorization'));
    if (wsToken === null) {
      return Response.json(
        { error: 'Missing session token in Sec-WebSocket-Protocol or Authorization' },
        { status: 401 },
      );
    }

    const identity = await this.core.authenticateSessionToken(wsToken);
    if (identity === null) {
      return Response.json({ error: 'Invalid room session token' }, { status: 401 });
    }
    if (!this.core.canAcceptAuthenticatedPeer(identity)) {
      return Response.json(
        { error: 'Room spectator capacity reached' },
        { status: 503 },
      );
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];

    this.ctx.acceptWebSocket(server);
    this.core.attachAuthenticatedPeer(server, identity);

    const responseHeaders = new Headers();
    const expectedSubproto = this.adapter.protocol.wsSubprotocol;
    if (protoHeader !== null && protoHeader.includes(expectedSubproto)) {
      responseHeaders.set('Sec-WebSocket-Protocol', expectedSubproto);
    }

    return new Response(null, {
      status: 101,
      webSocket: client,
      headers: responseHeaders,
    });
  }

  public override async webSocketMessage(
    ws: WebSocket,
    message: ArrayBuffer | string,
  ): Promise<void> {
    this.core.handlePeerMessage(ws, message);
  }

  public override async webSocketClose(
    ws: WebSocket,
    code: number,
    reason: string,
    _wasClean: boolean,
  ): Promise<void> {
    this.core.handlePeerClose(ws, code, reason);
  }

  public override async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    this.core.handlePeerClose(ws, 1011, 'WebSocket transport error');
  }

  protected setPausedStateSync(
    nextPaused: boolean,
    actorSlot: number,
    excludeWs?: WebSocket,
  ): void {
    this.core.setPausedStateSync(nextPaused, actorSlot, excludeWs);
  }

  protected resetRoomMatchSync(input: {
    readonly actorSlot: number;
    readonly seed: number;
    readonly config: TConfig;
    readonly paused: boolean;
    readonly enterLobby?: boolean;
  }): void {
    this.core.resetRoomMatchSync(input);
  }

  protected sendBinarySafe(ws: WebSocket, bytes: Uint8Array): void {
    try {
      ws.send(bytes);
    } catch {
      // Ignore send errors on closing sockets
    }
  }

  protected broadcastBinary(bytes: Uint8Array, excludeWs?: WebSocket): void {
    this.core.broadcastBinary(bytes, excludeWs);
  }
}
