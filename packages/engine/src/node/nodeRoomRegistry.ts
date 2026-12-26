import type {
  BaseJoinRoomRequest,
  DefaultDigestSlotLabel,
} from '../protocol/index.ts';
import type { RoomLockstepAdapter } from '../room/hostPort.ts';
import { LockstepRoomCore } from '../room/lockstepRoomCore.ts';
import {
  createRoomCapacityLimitedError,
  isSendableCloseCode,
} from '../room/roomHelpers.ts';
import type { SocketAttachment } from '../room/roomHelpers.ts';
import { EDGE_RATE_LIMIT_RETRY_AFTER_SEC } from '../room/roomHttpCore.ts';
import type { RoomSqlPort } from '../room/sqlPort.ts';
import type { BaseSimCommand, BaseSimConfig } from '../sim/types.ts';
import { isManagedRoomSqlPort } from './sqlitePort.ts';
import type { ManagedRoomSqlPort } from './sqlitePort.ts';
import { NODE_WS_READY_STATE_OPEN } from './wsBridge.ts';
import type { NodeWebSocketLike } from './wsBridge.ts';

export interface NodeRoomRegistrySqlOpenContext {
  readonly createIfMissing: boolean;
}

export interface ManagedRoomEntry<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TJoinReq extends BaseJoinRoomRequest,
  TSlotLabel extends string,
  TMatchStatus extends number,
  TCustomC2S,
> {
  readonly roomId: string;
  readonly core: LockstepRoomCore<
    TConfig,
    TCmd,
    TJoinReq,
    TSlotLabel,
    TMatchStatus,
    TCustomC2S,
    NodeWebSocketLike
  >;
  readonly sockets: Set<NodeWebSocketLike>;
  readonly attachments: WeakMap<NodeWebSocketLike, SocketAttachment>;
  readonly closeSql: (() => void) | null;
  readonly removeUninitializedSql: (() => void) | null;
  activeJoins: number;
  lastActivityAtMs: number;
  disposed: boolean;
}

export interface NodeRoomRegistryOptions<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TJoinReq extends BaseJoinRoomRequest = BaseJoinRoomRequest,
  TSlotLabel extends string = DefaultDigestSlotLabel,
  TMatchStatus extends number = number,
  TCustomC2S = never,
> {
  readonly adapter: RoomLockstepAdapter<
    TConfig,
    TCmd,
    TJoinReq,
    TSlotLabel,
    TMatchStatus,
    TCustomC2S,
    NodeWebSocketLike
  >;
  readonly openRoomSql: (
    roomId: string,
    context: NodeRoomRegistrySqlOpenContext,
  ) =>
    | RoomSqlPort
    | ManagedRoomSqlPort
    | null
    | Promise<RoomSqlPort | ManagedRoomSqlPort | null>;
  readonly roomExists?: ((roomId: string) => boolean | Promise<boolean>) | undefined;
  readonly maxRooms: number;
  readonly maxConnectedSpectators?: number | undefined;
  readonly maxSnapshotBytes?: number | undefined;
  readonly idleEvictMs?: number | undefined;
  readonly nowMs?: (() => number) | undefined;
  readonly setTimer?: ((callback: () => void, delayMs: number) => unknown) | undefined;
  readonly clearTimer?: ((handle: unknown) => void) | undefined;
}

/**
 * Internal room lifecycle & SQLite handle registry for `NodeRoomServer`.
 * Owns single-flight room opens, max-room capacity eviction, idle eviction,
 * uninitialized-file cleanup, and graceful shutdown.
 */
export class NodeRoomRegistry<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TJoinReq extends BaseJoinRoomRequest = BaseJoinRoomRequest,
  TSlotLabel extends string = DefaultDigestSlotLabel,
  TMatchStatus extends number = number,
  TCustomC2S = never,
> {
  private readonly options: NodeRoomRegistryOptions<
    TConfig,
    TCmd,
    TJoinReq,
    TSlotLabel,
    TMatchStatus,
    TCustomC2S
  >;
  private readonly rooms = new Map<
    string,
    ManagedRoomEntry<TConfig, TCmd, TJoinReq, TSlotLabel, TMatchStatus, TCustomC2S>
  >();
  private readonly pendingOpens = new Map<
    string,
    Promise<
      ManagedRoomEntry<TConfig, TCmd, TJoinReq, TSlotLabel, TMatchStatus, TCustomC2S> | null
    >
  >();
  private closed = false;

  public constructor(
    options: NodeRoomRegistryOptions<
      TConfig,
      TCmd,
      TJoinReq,
      TSlotLabel,
      TMatchStatus,
      TCustomC2S
    >,
  ) {
    this.options = options;
  }

  public get activeRoomCount(): number {
    return this.rooms.size;
  }

  public nowMs(): number {
    return this.options.nowMs !== undefined ? this.options.nowMs() : Date.now();
  }

  public getEntry(
    roomId: string,
  ):
    | ManagedRoomEntry<TConfig, TCmd, TJoinReq, TSlotLabel, TMatchStatus, TCustomC2S>
    | undefined {
    return this.rooms.get(roomId);
  }

  public getRoomCore(
    roomId: string,
  ):
    | LockstepRoomCore<
        TConfig,
        TCmd,
        TJoinReq,
        TSlotLabel,
        TMatchStatus,
        TCustomC2S,
        NodeWebSocketLike
      >
    | undefined {
    return this.rooms.get(roomId)?.core;
  }

  public async openExistingOrProbeEntry(
    roomId: string,
    acquireJoinRef = false,
  ): Promise<
    ManagedRoomEntry<
      TConfig,
      TCmd,
      TJoinReq,
      TSlotLabel,
      TMatchStatus,
      TCustomC2S
    > | null
  > {
    if (this.closed) {
      throw new Error('NodeRoomServer has been closed');
    }
    const existing = this.rooms.get(roomId);
    if (existing !== undefined) {
      if (acquireJoinRef) {
        existing.activeJoins += 1;
      }
      return existing;
    }
    if (this.options.roomExists !== undefined) {
      const exists = await this.options.roomExists(roomId);
      if (!exists) {
        return null;
      }
    }
    return this.openEntryInternal(roomId, false, acquireJoinRef);
  }

  public async getExistingEntry(
    roomId: string,
    acquireJoinRef = false,
  ): Promise<
    ManagedRoomEntry<
      TConfig,
      TCmd,
      TJoinReq,
      TSlotLabel,
      TMatchStatus,
      TCustomC2S
    > | null
  > {
    const opened = await this.openExistingOrProbeEntry(roomId, acquireJoinRef);
    if (opened === null) {
      return null;
    }
    if (!opened.core.isInitialized()) {
      if (acquireJoinRef) {
        opened.activeJoins = Math.max(0, opened.activeJoins - 1);
      }
      this.releaseIfUninitialized(roomId, opened);
      return null;
    }
    return opened;
  }

  public async getOrOpenEntry(
    roomId: string,
    acquireJoinRef = false,
  ): Promise<
    ManagedRoomEntry<
      TConfig,
      TCmd,
      TJoinReq,
      TSlotLabel,
      TMatchStatus,
      TCustomC2S
    >
  > {
    const opened = await this.openEntryInternal(roomId, true, acquireJoinRef);
    if (opened === null) {
      throw new Error(
        `openRoomSql returned null for room "${roomId}" with createIfMissing=true`,
      );
    }
    return opened;
  }

  public releaseIfUninitialized(
    roomId: string,
    entry: ManagedRoomEntry<
      TConfig,
      TCmd,
      TJoinReq,
      TSlotLabel,
      TMatchStatus,
      TCustomC2S
    >,
  ): void {
    if (
      !entry.disposed &&
      entry.activeJoins === 0 &&
      !entry.core.isInitialized() &&
      entry.sockets.size === 0 &&
      this.rooms.get(roomId) === entry
    ) {
      this.disposeEntry(roomId, entry, true);
    }
  }

  public evictIdleRooms(nowMs: number = this.nowMs()): number {
    const threshold = this.options.idleEvictMs;
    if (threshold === undefined || threshold <= 0) {
      return 0;
    }
    let evicted = 0;
    for (const [roomId, entry] of [...this.rooms.entries()]) {
      if (
        entry.activeJoins === 0 &&
        entry.core.getConnectedPlayerCount() === 0 &&
        nowMs - entry.lastActivityAtMs >= threshold
      ) {
        entry.disposed = true;
        for (const socket of [...entry.sockets]) {
          try {
            socket.close(1001, 'Idle room evicted');
          } catch {
            // Ignore closing socket errors
          }
        }
        entry.sockets.clear();
        this.disposeEntry(roomId, entry);
        evicted++;
      }
    }
    return evicted;
  }

  public async close(): Promise<void> {
    this.closed = true;
    const pending = [...this.pendingOpens.values()];
    if (pending.length > 0) {
      await Promise.allSettled(pending);
    }
    for (const [roomId, entry] of [...this.rooms.entries()]) {
      entry.disposed = true;
      for (const socket of [...entry.sockets]) {
        try {
          socket.close(1001, 'Server shutting down');
        } catch {
          // Ignore closing socket errors
        }
      }
      entry.sockets.clear();
      this.disposeEntry(roomId, entry);
    }
  }

  private async openEntryInternal(
    roomId: string,
    createIfMissing: boolean,
    acquireJoinRef = false,
  ): Promise<
    ManagedRoomEntry<
      TConfig,
      TCmd,
      TJoinReq,
      TSlotLabel,
      TMatchStatus,
      TCustomC2S
    > | null
  > {
    while (true) {
      if (this.closed) {
        throw new Error('NodeRoomServer has been closed');
      }
      const existing = this.rooms.get(roomId);
      if (existing !== undefined) {
        if (acquireJoinRef) {
          existing.activeJoins += 1;
        }
        return existing;
      }
      const inflight = this.pendingOpens.get(roomId);
      if (inflight !== undefined) {
        const resolved = await inflight;
        if (resolved !== null && !resolved.disposed) {
          if (acquireJoinRef) {
            resolved.activeJoins += 1;
          }
          return resolved;
        }
        if (!createIfMissing) {
          return null;
        }
        continue;
      }
      break;
    }

    if (this.rooms.size + this.pendingOpens.size >= this.options.maxRooms) {
      this.evictIdleRooms();
      if (this.rooms.size + this.pendingOpens.size >= this.options.maxRooms) {
        throw Object.assign(
          createRoomCapacityLimitedError(
            'Server reached maximum active room capacity; please try again shortly.',
          ),
          {
            retryAfterSeconds: Number.parseInt(
              EDGE_RATE_LIMIT_RETRY_AFTER_SEC,
              10,
            ),
          },
        );
      }
    }

    const openPromise = (async () => {
      const openedSql = await this.options.openRoomSql(roomId, {
        createIfMissing,
      });
      if (openedSql === null) {
        return null;
      }
      const sqlPort = isManagedRoomSqlPort(openedSql)
        ? openedSql.port
        : openedSql;
      const closeSql = isManagedRoomSqlPort(openedSql)
        ? () => openedSql.close()
        : null;
      const removeUninitializedRef = isManagedRoomSqlPort(openedSql)
        ? openedSql.removeUninitialized
        : undefined;
      const removeUninitializedSql =
        removeUninitializedRef !== undefined
          ? () => removeUninitializedRef.call(openedSql)
          : null;

      if (this.closed) {
        if (removeUninitializedSql !== null) {
          removeUninitializedSql();
        } else {
          closeSql?.();
        }
        throw new Error('NodeRoomServer has been closed');
      }

      const sockets = new Set<NodeWebSocketLike>();
      const attachments = new WeakMap<NodeWebSocketLike, SocketAttachment>();

      let core: LockstepRoomCore<
        TConfig,
        TCmd,
        TJoinReq,
        TSlotLabel,
        TMatchStatus,
        TCustomC2S,
        NodeWebSocketLike
      >;
      try {
        const serverSetTimer = this.options.setTimer;
        const serverClearTimer = this.options.clearTimer;
        if ((serverSetTimer === undefined) !== (serverClearTimer === undefined)) {
          throw new TypeError(
            'NodeRoomServerOptions must provide both setTimer and clearTimer together',
          );
        }
        core = new LockstepRoomCore<
          TConfig,
          TCmd,
          TJoinReq,
          TSlotLabel,
          TMatchStatus,
          TCustomC2S,
          NodeWebSocketLike
        >({
          adapter: this.options.adapter,
          sql: sqlPort,
          roomIdLabel: roomId,
          ...(this.options.maxConnectedSpectators !== undefined
            ? { maxConnectedSpectators: this.options.maxConnectedSpectators }
            : {}),
          ...(this.options.maxSnapshotBytes !== undefined
            ? { maxSnapshotBytes: this.options.maxSnapshotBytes }
            : {}),
          ...(this.options.nowMs !== undefined
            ? { nowMs: this.options.nowMs }
            : {}),
          host: {
            getOpenPeers: () => {
              const open: NodeWebSocketLike[] = [];
              for (const ws of sockets) {
                if (ws.readyState === NODE_WS_READY_STATE_OPEN) {
                  open.push(ws);
                }
              }
              return open;
            },
            readPeerAttachment: (ws) => attachments.get(ws) ?? null,
            writePeerAttachment: (ws, attachment) => {
              if (attachment === null) {
                attachments.delete(ws);
              } else {
                attachments.set(ws, attachment);
              }
            },
            sendBinary: (ws, bytes) => {
              if (ws.readyState !== NODE_WS_READY_STATE_OPEN) return;
              try {
                ws.send(bytes);
              } catch {
                // Ignore closed-socket send errors
              }
            },
            sendText: (ws, text) => {
              if (ws.readyState !== NODE_WS_READY_STATE_OPEN) return;
              try {
                ws.send(text);
              } catch {
                // Ignore closed-socket send errors
              }
            },
            closePeer: (ws, code, reason) => {
              sockets.delete(ws);
              try {
                if (isSendableCloseCode(code)) {
                  ws.close(code, reason);
                } else {
                  ws.close();
                }
              } catch {
                // Ignore already-closed sockets
              }
            },
            ...(serverSetTimer !== undefined && serverClearTimer !== undefined
              ? {
                  setTimer: serverSetTimer,
                  clearTimer: serverClearTimer,
                }
              : {}),
          },
        });
        core.rehydrateFromStorageSync();
      } catch (err: unknown) {
        try {
          if (createIfMissing && removeUninitializedSql !== null) {
            removeUninitializedSql();
          } else {
            closeSql?.();
          }
        } catch {
          // Preserve rehydrate error
        }
        throw err;
      }

      const entry: ManagedRoomEntry<
        TConfig,
        TCmd,
        TJoinReq,
        TSlotLabel,
        TMatchStatus,
        TCustomC2S
      > = {
        roomId,
        core,
        sockets,
        attachments,
        closeSql,
        removeUninitializedSql,
        activeJoins: acquireJoinRef ? 1 : 0,
        lastActivityAtMs: this.nowMs(),
        disposed: false,
      };
      this.rooms.set(roomId, entry);
      return entry;
    })();

    this.pendingOpens.set(roomId, openPromise);
    try {
      return await openPromise;
    } finally {
      if (this.pendingOpens.get(roomId) === openPromise) {
        this.pendingOpens.delete(roomId);
      }
    }
  }

  private disposeEntry(
    roomId: string,
    entry: ManagedRoomEntry<
      TConfig,
      TCmd,
      TJoinReq,
      TSlotLabel,
      TMatchStatus,
      TCustomC2S
    >,
    unlinkUninitialized = false,
  ): void {
    entry.disposed = true;
    this.rooms.delete(roomId);
    entry.core.dispose();
    try {
      if (
        unlinkUninitialized &&
        !entry.core.isInitialized() &&
        entry.removeUninitializedSql !== null
      ) {
        entry.removeUninitializedSql();
      } else {
        entry.closeSql?.();
      }
    } catch {
      // Continue cleanup of remaining rooms during shutdown/eviction
    }
  }
}
