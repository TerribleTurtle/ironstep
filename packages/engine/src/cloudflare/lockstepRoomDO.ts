import { DurableObject } from 'cloudflare:workers';
import type {
  BaseJoinRoomRequest,
  DefaultDigestSlotLabel,
  JoinRoomResponse,
  RoomBugBundle,
} from '../protocol/index.ts';
import type {
  BaseSimCommand,
  BaseSimConfig,
} from '../sim/types.ts';
import {
  CLOCK_PING_COOLDOWN_MS,
  LockstepRoomCore,
} from '../room/lockstepRoomCore.ts';
import type {
  CatchupQueryOptions,
  CreateOrJoinRoomOptions,
  FrameDeliveryMode,
  LockstepSnapshotHeaderView,
  RoomCustomFrameContext,
  RoomInspectionSummary,
  RoomLockstepAdapter,
  RoomPeerDisconnectContext,
  RoomQuotaPort,
  UploadSnapshotRpcResult,
} from '../room/hostPort.ts';
import { isSendableCloseCode } from '../room/roomHelpers.ts';
import type { SocketAttachment } from '../room/roomHelpers.ts';
import {
  EDGE_RATE_LIMIT_RETRY_AFTER_SEC,
  extractWsAuthToken,
  selectWsSubprotocol,
} from '../room/roomHttpCore.ts';
import { RoomQuotaTracker } from '../room/roomQuotaTracker.ts';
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
  FrameDeliveryMode,
  LockstepSnapshotHeaderView,
  QuotaNamespaceBinding,
  QuotaStubLike,
  RoomCustomFrameContext,
  RoomInspectionSummary,
  RoomLockstepAdapter,
  RoomPeerDisconnectContext,
  RoomQuotaPort,
  UploadSnapshotRpcResult,
};

export interface LockstepRoomDOOptions {
  /** Maximum raw snapshot size accepted by this Durable Object room (`1,024..NET_TUNING.maxChunkedSnapshotBytes`, defaults to `4 MiB`). */
  readonly maxSnapshotBytes?: number;
}

export interface LockstepRoomEnv {
  readonly QUOTA_DO?: QuotaNamespaceBinding | undefined;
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
  protected readonly adapter: RoomLockstepAdapter<
    TConfig,
    TCmd,
    TJoinReq,
    TSlotLabel,
    TMatchStatus,
    TCustomC2S,
    WebSocket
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
    adapter: RoomLockstepAdapter<
      TConfig,
      TCmd,
      TJoinReq,
      TSlotLabel,
      TMatchStatus,
      TCustomC2S,
      WebSocket
    >,
    options?: LockstepRoomDOOptions,
  ) {
    super(ctx, env);
    this.adapter = adapter;

    const sqlPort = createCloudflareSqlPort(this.ctx.storage.sql, (fn) =>
      this.ctx.storage.transactionSync(fn),
    );
    let coreRef: LockstepRoomCore<
      TConfig,
      TCmd,
      TJoinReq,
      TSlotLabel,
      TMatchStatus,
      TCustomC2S,
      WebSocket
    > | null = null;
    const quotaTracker = new RoomQuotaTracker({
      getQuotaBinding: () => this.env.QUOTA_DO,
      getRoomIdLabel: () => coreRef?.getRoomIdLabel() ?? 'room',
      waitUntil: (promise) => this.ctx.waitUntil(promise),
    });
    const core = new LockstepRoomCore({
      adapter,
      sql: sqlPort,
      quota: quotaTracker,
      ...(options?.maxSnapshotBytes !== undefined
        ? { maxSnapshotBytes: options.maxSnapshotBytes }
        : {}),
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
      },
    });
    coreRef = core;
    this.core = core;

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

  public async authenticateSessionToken(
    sessionToken: string,
  ): Promise<SocketAttachment | null> {
    return this.core.authenticateSessionToken(sessionToken);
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
    const wsToken = extractWsAuthToken(
      protoHeader,
      request.headers.get('Authorization'),
    );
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
        {
          status: 503,
          headers: { 'Retry-After': EDGE_RATE_LIMIT_RETRY_AFTER_SEC },
        },
      );
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];

    this.ctx.acceptWebSocket(server);
    this.core.attachAuthenticatedPeer(server, identity);

    const responseHeaders = new Headers();
    const selectedSubproto = selectWsSubprotocol(
      protoHeader,
      this.adapter.protocol.wsSubprotocol,
    );
    if (selectedSubproto !== null) {
      responseHeaders.set('Sec-WebSocket-Protocol', selectedSubproto);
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
