import { isPlainRecord } from '../protocol/index.ts';

export interface TabBroadcastChannel {
  postMessage(message: unknown): void;
  addEventListener(
    type: 'message',
    listener: (ev: { readonly data: unknown }) => void,
  ): void;
  removeEventListener(
    type: 'message',
    listener: (ev: { readonly data: unknown }) => void,
  ): void;
  close(): void;
}

export type CreateTabChannelFn = (channelName: string) => TabBroadcastChannel | null;

export const DEFAULT_TAB_SESSION_CHANNEL_NAME = 'lockstep.room.tabs.v1' as const;
export const DEFAULT_TAB_MESSAGE_PREFIX = 'ls' as const;
export const DEFAULT_TAB_PROBE_TIMEOUT_MS = 100 as const;

let tabIdFallbackCounter = 0;

export function generateTabId(): string {
  const cryptoObj: unknown = Reflect.get(globalThis, 'crypto');
  if (typeof cryptoObj === 'object' && cryptoObj !== null) {
    const randomUuid: unknown = Reflect.get(cryptoObj, 'randomUUID');
    if (typeof randomUuid === 'function') {
      const value: unknown = Reflect.apply(randomUuid, cryptoObj, []);
      if (typeof value === 'string' && value.length > 0) {
        return value;
      }
    }
  }
  tabIdFallbackCounter += 1;
  return `tab-${Date.now().toString(36)}-${tabIdFallbackCounter.toString(36)}-${Math.floor(Math.random() * 1e9).toString(36)}`;
}

export function fingerprintRoomToken(roomId: string, token: string): string {
  const input = `${roomId}\0${token}`;
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= ch + (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16)}:${h2.toString(16)}:${token.length}`;
}

export interface TabTokenLeaseOptions {
  readonly createTabChannel?: CreateTabChannelFn | undefined;
  readonly tabProbeTimeoutMs?: number | undefined;
  readonly tabId?: string | undefined;
  readonly channelName?: string | undefined;
  readonly messagePrefix?: string | undefined;
}

/**
 * Coordinates cross-tab room session-token ownership via `BroadcastChannel` so
 * duplicated tabs do not silently evict an active player seat in another tab.
 */
export class TabTokenLease {
  private readonly createTabChannel: CreateTabChannelFn | undefined;
  private readonly tabProbeTimeoutMs: number;
  private readonly tabId: string;
  private readonly channelName: string;
  private readonly probeMessageType: string;
  private readonly claimedMessageType: string;

  private tabChannel: TabBroadcastChannel | null = null;
  private tabChannelInitialized = false;
  private disposed = false;
  private readonly tabChannelListener = (ev: { readonly data: unknown }): void => {
    this.handleTabChannelMessage(ev.data);
  };
  private activeTokenRoomId: string | null = null;
  private activeTokenFingerprint: string | null = null;
  private activeTokenOwned = false;
  private tabProbeSeq = 0;
  private readonly pendingTabProbes = new Map<
    string,
    {
      readonly resolve: (claimed: boolean) => void;
      readonly timer: ReturnType<typeof setTimeout>;
    }
  >();

  public constructor(options: TabTokenLeaseOptions = {}) {
    this.createTabChannel = options.createTabChannel;
    this.tabProbeTimeoutMs = Math.max(
      1,
      options.tabProbeTimeoutMs ?? DEFAULT_TAB_PROBE_TIMEOUT_MS,
    );
    this.tabId = options.tabId ?? generateTabId();
    this.channelName = options.channelName ?? DEFAULT_TAB_SESSION_CHANNEL_NAME;
    const prefix = options.messagePrefix ?? DEFAULT_TAB_MESSAGE_PREFIX;
    this.probeMessageType = `${prefix}:token-probe`;
    this.claimedMessageType = `${prefix}:token-claimed`;
  }

  public claim(roomId: string, token: string, owned: boolean): void {
    this.ensureTabChannel();
    this.activeTokenRoomId = roomId;
    this.activeTokenFingerprint = fingerprintRoomToken(roomId, token);
    this.activeTokenOwned = owned;
  }

  public clearClaim(): void {
    this.activeTokenRoomId = null;
    this.activeTokenFingerprint = null;
    this.activeTokenOwned = false;
  }

  public cancelPendingProbes(): void {
    this.resolvePendingTabProbes(false);
  }

  public probe(
    roomId: string,
    token: string,
    isCancelled: () => boolean,
  ): Promise<boolean> {
    const channel = this.ensureTabChannel();
    if (channel === null) {
      return Promise.resolve(false);
    }
    const tokenFingerprint = fingerprintRoomToken(roomId, token);
    this.activeTokenRoomId = roomId;
    this.activeTokenFingerprint = tokenFingerprint;
    this.activeTokenOwned = false;

    const probeId = `${this.tabId}:${++this.tabProbeSeq}`;
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        if (this.pendingTabProbes.delete(probeId)) {
          resolve(false);
        }
      }, this.tabProbeTimeoutMs);

      this.pendingTabProbes.set(probeId, { resolve, timer });
      try {
        channel.postMessage({
          type: this.probeMessageType,
          probeId,
          tabId: this.tabId,
          roomId,
          tokenFingerprint,
        });
      } catch {
        clearTimeout(timer);
        this.pendingTabProbes.delete(probeId);
        resolve(false);
        return;
      }
      if (isCancelled() || this.disposed) {
        clearTimeout(timer);
        if (this.pendingTabProbes.delete(probeId)) {
          resolve(false);
        }
      }
    });
  }

  public dispose(): void {
    this.disposed = true;
    this.cancelPendingProbes();
    this.clearClaim();
    if (this.tabChannel !== null) {
      const ch = this.tabChannel;
      this.tabChannel = null;
      ch.removeEventListener('message', this.tabChannelListener);
      ch.close();
    }
  }

  private ensureTabChannel(): TabBroadcastChannel | null {
    if (this.disposed) {
      return null;
    }
    if (this.tabChannelInitialized) {
      return this.tabChannel;
    }
    this.tabChannelInitialized = true;
    if (this.createTabChannel === undefined) {
      return null;
    }
    try {
      const ch = this.createTabChannel(this.channelName);
      if (ch !== null) {
        ch.addEventListener('message', this.tabChannelListener);
        this.tabChannel = ch;
      }
    } catch {
      this.tabChannel = null;
    }
    return this.tabChannel;
  }

  private resolvePendingTabProbes(claimed: boolean): void {
    for (const entry of this.pendingTabProbes.values()) {
      clearTimeout(entry.timer);
      entry.resolve(claimed);
    }
    this.pendingTabProbes.clear();
  }

  private handleTabChannelMessage(raw: unknown): void {
    if (this.disposed || !isPlainRecord(raw)) {
      return;
    }
    const type = raw['type'];
    const senderTabId = raw['tabId'];
    const probeId = raw['probeId'];
    const roomId = raw['roomId'];
    const tokenFingerprint = raw['tokenFingerprint'];
    if (
      typeof senderTabId !== 'string' ||
      senderTabId === this.tabId ||
      typeof probeId !== 'string' ||
      typeof roomId !== 'string' ||
      typeof tokenFingerprint !== 'string'
    ) {
      return;
    }

    if (type === this.probeMessageType) {
      if (
        this.activeTokenRoomId === roomId &&
        this.activeTokenFingerprint === tokenFingerprint
      ) {
        if (this.activeTokenOwned || this.tabId < senderTabId) {
          this.tabChannel?.postMessage({
            type: this.claimedMessageType,
            probeId,
            tabId: this.tabId,
            roomId,
            tokenFingerprint,
          });
        } else {
          this.resolvePendingTabProbes(true);
          this.clearClaim();
        }
      }
      return;
    }

    if (type === this.claimedMessageType) {
      const pending = this.pendingTabProbes.get(probeId);
      if (pending !== undefined) {
        clearTimeout(pending.timer);
        this.pendingTabProbes.delete(probeId);
        pending.resolve(true);
      }
    }
  }
}
