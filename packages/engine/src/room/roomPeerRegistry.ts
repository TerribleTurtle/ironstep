import {
  CLOSE_REASON_SUPERSEDED,
  countMaskBits,
} from '../protocol/index.ts';
import type { BaseSimConfig } from '../sim/types.ts';
import type { FrameDeliveryMode, RoomHostPort } from './hostPort.ts';
import { parseSocketAttachment } from './roomHelpers.ts';
import type { SocketAttachment } from './roomHelpers.ts';

/**
 * Minimal peer-query & send facade implemented by `RoomPeerRegistry<TPeer>`
 * and consumed by internal room controllers (`RoomConsensusController`,
 * `RoomLobbyController`, `RoomFrameDispatcher`) to eliminate duplicated peer lambdas in DI bags.
 */
export interface RoomPeerView<TPeer = unknown> {
  getConnectedPlayerMask(excludePeer?: TPeer): number;
  getConnectedPlayerCount(excludePeer?: TPeer): number;
  getDesignatedUploaderSlot(excludePeer?: TPeer): number;
  findOpenPeerBySlot(targetSlot: number): TPeer | null;
  sendBinary(peer: TPeer, bytes: Uint8Array, delivery?: FrameDeliveryMode): void;
  broadcastBinary(
    bytes: Uint8Array,
    excludePeer?: TPeer,
    delivery?: FrameDeliveryMode,
  ): void;
}

/**
 * Live read-only view over core room state shared across internal room
 * controllers (`RoomConsensusController`, `RoomLobbyController`).
 */
export interface RoomStateView<TConfig extends BaseSimConfig> {
  readonly initialized: boolean;
  readonly branchId: number;
  readonly currentTick: number;
  readonly seed: number;
  readonly simVersion: string;
  readonly roomConfig: TConfig;
  readonly endedMatchContinueEnabled: boolean;
  nowMs(): number;
}

export interface RoomStateViewReaders<TConfig extends BaseSimConfig> {
  readonly initialized: () => boolean;
  readonly branchId: () => number;
  readonly currentTick: () => number;
  readonly seed: () => number;
  readonly simVersion: () => string;
  readonly roomConfig: () => TConfig;
  readonly endedMatchContinueEnabled: () => boolean;
  readonly nowMs: () => number;
}

export function createRoomStateView<TConfig extends BaseSimConfig>(
  read: RoomStateViewReaders<TConfig>,
): RoomStateView<TConfig> {
  return {
    get initialized() {
      return read.initialized();
    },
    get branchId() {
      return read.branchId();
    },
    get currentTick() {
      return read.currentTick();
    },
    get seed() {
      return read.seed();
    },
    get simVersion() {
      return read.simVersion();
    },
    get roomConfig() {
      return read.roomConfig();
    },
    get endedMatchContinueEnabled() {
      return read.endedMatchContinueEnabled();
    },
    nowMs: read.nowMs,
  };
}

/**
 * Internal host-agnostic peer registry extracted from `LockstepRoomCore`.
 * Owns cached peer attachments, superseded-peer tracking, connected player/spectator
 * queries, designated uploader selection, and reliable/unreliable binary dispatch.
 */
export class RoomPeerRegistry<TPeer extends object = object>
  implements RoomPeerView<TPeer>
{
  private readonly host: RoomHostPort<TPeer>;
  private readonly maxPlayers: number;
  private readonly peerAttachments = new Map<TPeer, SocketAttachment>();
  private readonly supersededPeers = new WeakSet<TPeer>();

  public constructor(host: RoomHostPort<TPeer>, maxPlayers: number) {
    this.host = host;
    this.maxPlayers = maxPlayers;
  }

  public clear(): void {
    this.peerAttachments.clear();
  }

  public rehydrateFromHost(): number {
    this.peerAttachments.clear();
    const peers = this.host.getOpenPeers();
    for (let i = 0; i < peers.length; i++) {
      const peer = peers[i];
      if (peer === undefined) continue;
      const parsed = parseSocketAttachment(
        this.host.readPeerAttachment(peer),
        this.maxPlayers,
      );
      if (parsed !== null) {
        this.peerAttachments.set(peer, parsed);
      }
    }
    return this.getConnectedPlayerMask();
  }

  public attachPeer(peer: TPeer, identity: SocketAttachment): void {
    this.host.writePeerAttachment(peer, identity);
    this.peerAttachments.set(peer, identity);
  }

  public clearPeerAttachment(peer: TPeer): void {
    this.peerAttachments.delete(peer);
    this.host.writePeerAttachment(peer, null);
  }

  public readPeerAttachment(peer: TPeer): SocketAttachment | null {
    const cached = this.peerAttachments.get(peer);
    if (cached !== undefined) {
      return cached;
    }
    const parsed = parseSocketAttachment(
      this.host.readPeerAttachment(peer),
      this.maxPlayers,
    );
    if (parsed !== null) {
      this.peerAttachments.set(peer, parsed);
    }
    return parsed;
  }

  public supersedeExistingPeersForUid(
    playerUid: string,
    excludePeer?: TPeer,
  ): void {
    const existingPeers = this.getOpenPeers(excludePeer);
    for (let i = 0; i < existingPeers.length; i++) {
      const prevPeer = existingPeers[i];
      if (prevPeer === undefined) continue;
      const prevAtt = this.readPeerAttachment(prevPeer);
      if (prevAtt !== null && prevAtt.playerUid === playerUid) {
        this.supersededPeers.add(prevPeer);
        this.clearPeerAttachment(prevPeer);
        this.host.closePeer(prevPeer, 1000, CLOSE_REASON_SUPERSEDED);
      }
    }
  }

  public consumeSuperseded(peer: TPeer): boolean {
    const wasSuperseded = this.supersededPeers.has(peer);
    if (wasSuperseded) {
      this.supersededPeers.delete(peer);
    }
    return wasSuperseded;
  }

  public getOpenPeers(excludePeer?: TPeer): TPeer[] {
    const all = this.host.getOpenPeers();
    if (excludePeer === undefined) {
      return [...all];
    }
    const open: TPeer[] = [];
    for (let i = 0; i < all.length; i++) {
      const peer = all[i];
      if (peer !== undefined && peer !== excludePeer) {
        open.push(peer);
      }
    }
    return open;
  }

  public getOpenPeerCount(): number {
    return this.host.getOpenPeers().length;
  }

  public findOpenPeerBySlot(targetSlot: number): TPeer | null {
    const peers = this.getOpenPeers();
    for (let i = 0; i < peers.length; i++) {
      const peer = peers[i];
      if (peer === undefined) continue;
      const att = this.readPeerAttachment(peer);
      if (att !== null && att.slot === targetSlot && att.role !== 'spectator') {
        return peer;
      }
    }
    return null;
  }

  public getConnectedPlayerMask(excludePeer?: TPeer): number {
    let mask = 0;
    const peers = this.getOpenPeers(excludePeer);
    for (let i = 0; i < peers.length; i++) {
      const peer = peers[i];
      if (peer === undefined) continue;
      const att = this.readPeerAttachment(peer);
      if (att !== null && att.slot >= 1 && att.slot <= this.maxPlayers) {
        mask |= 1 << (att.slot - 1);
      }
    }
    return mask;
  }

  public getConnectedPlayerCount(excludePeer?: TPeer): number {
    return countMaskBits(this.getConnectedPlayerMask(excludePeer));
  }

  public getDesignatedUploaderSlot(excludePeer?: TPeer): number {
    const mask = this.getConnectedPlayerMask(excludePeer);
    for (let slot = 1; slot <= this.maxPlayers; slot++) {
      if ((mask & (1 << (slot - 1))) !== 0) {
        return slot;
      }
    }
    return 0;
  }

  public getConnectedSpectatorCount(excludePeer?: TPeer): number {
    let count = 0;
    const peers = this.getOpenPeers(excludePeer);
    for (let i = 0; i < peers.length; i++) {
      const peer = peers[i];
      if (peer === undefined) continue;
      const att = this.readPeerAttachment(peer);
      if (att !== null && att.role === 'spectator') {
        count++;
      }
    }
    return count;
  }

  public canAcceptSpectator(
    identity: SocketAttachment,
    maxSpectators: number,
    excludePeer?: TPeer,
  ): boolean {
    if (identity.role !== 'spectator') {
      return true;
    }
    let connectedOtherSpectators = 0;
    const peers = this.getOpenPeers(excludePeer);
    for (let i = 0; i < peers.length; i++) {
      const peer = peers[i];
      if (peer === undefined) continue;
      const att = this.readPeerAttachment(peer);
      if (
        att !== null &&
        att.role === 'spectator' &&
        att.playerUid !== identity.playerUid
      ) {
        connectedOtherSpectators++;
      }
    }
    return connectedOtherSpectators < maxSpectators;
  }

  public sendBinary(
    peer: TPeer,
    bytes: Uint8Array,
    delivery: FrameDeliveryMode = 'reliable',
  ): void {
    this.host.sendBinary(peer, bytes, delivery);
  }

  public broadcastBinary(
    bytes: Uint8Array,
    excludePeer?: TPeer,
    delivery: FrameDeliveryMode = 'reliable',
  ): void {
    const peers = this.getOpenPeers(excludePeer);
    for (let i = 0; i < peers.length; i++) {
      const peer = peers[i];
      if (peer !== undefined) {
        this.host.sendBinary(peer, bytes, delivery);
      }
    }
  }
}
