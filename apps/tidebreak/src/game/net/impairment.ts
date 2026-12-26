import { defaultOpenBrowserSocket } from '@terribleturtles/ironstep/net';
import type { OpenRoomSocketFn, RoomFetchFn } from '@terribleturtles/ironstep/net';
import {
  SNAPSHOT_MODE_INLINE_LZ4,
  SNAPSHOT_MODE_INLINE_RAW,
} from '@terribleturtles/ironstep/protocol';

export type TidebreakNetworkProfileId = 'lan' | '4g' | 'slow4g' | 'jitter';

export interface TidebreakNetworkProfile {
  readonly id: TidebreakNetworkProfileId;
  readonly label: string;
  readonly rttMs: number;
  readonly jitterMs: number;
  readonly downMbps: number;
  readonly upMbps: number;
}

export const TIDEBREAK_NETWORK_PROFILES = {
  lan: {
    id: 'lan',
    label: 'LAN (0 ms)',
    rttMs: 0,
    jitterMs: 0,
    downMbps: 0,
    upMbps: 0,
  },
  '4g': {
    id: '4g',
    label: '4G (10 Mbps · 60 ms)',
    rttMs: 60,
    jitterMs: 12,
    downMbps: 10,
    upMbps: 5,
  },
  slow4g: {
    id: 'slow4g',
    label: 'Slow 4G (3 Mbps · 140 ms)',
    rttMs: 140,
    jitterMs: 28,
    downMbps: 3,
    upMbps: 1.5,
  },
  jitter: {
    id: 'jitter',
    label: 'Bad Wi-Fi (180 ms ±35 ms)',
    rttMs: 180,
    jitterMs: 35,
    downMbps: 8,
    upMbps: 3,
  },
} as const satisfies Record<TidebreakNetworkProfileId, TidebreakNetworkProfile>;

export const TIDEBREAK_NETWORK_PROFILE_LIST: readonly TidebreakNetworkProfile[] = [
  TIDEBREAK_NETWORK_PROFILES.lan,
  TIDEBREAK_NETWORK_PROFILES['4g'],
  TIDEBREAK_NETWORK_PROFILES.slow4g,
  TIDEBREAK_NETWORK_PROFILES.jitter,
];

export function parseTidebreakNetworkProfileId(raw: string | null): TidebreakNetworkProfileId {
  if (raw === '4g' || raw === 'slow4g' || raw === 'jitter') {
    return raw;
  }
  return 'lan';
}

export interface CatchupTransferMetrics {
  readonly wireBytes: number;
  readonly snapshotRawBytes: number;
  readonly snapshotWireBytes: number;
  readonly compression: 'lz4' | 'raw' | 'none';
  readonly transferMs: number;
  readonly simulatedDelayMs: number;
  readonly profileId: TidebreakNetworkProfileId;
}

interface QueueEntry {
  readonly deliverAt: number;
  readonly run: () => void;
}

/**
 * Strict FIFO delay queue preserving TCP/WebSocket frame ordering even under
 * high random jitter (`deliverAt = max(lastDeliverAt, now + delayMs)`).
 */
export class FifoTransportDelayQueue {
  private readonly queue: QueueEntry[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastDeliverAt = 0;
  private disposed = false;

  public isEmpty(): boolean {
    return this.queue.length === 0;
  }

  public enqueue(delayMs: number, run: () => void): void {
    if (this.disposed) return;
    if (delayMs <= 0 && this.queue.length === 0) {
      run();
      return;
    }
    const now = performance.now();
    const deliverAt = Math.max(this.lastDeliverAt, now + Math.max(0, delayMs));
    this.lastDeliverAt = deliverAt;
    this.queue.push({ deliverAt, run });
    if (this.timer === null) {
      this.scheduleNext(now);
    }
  }

  private scheduleNext(now: number): void {
    const head = this.queue[0];
    if (head === undefined || this.disposed) {
      this.timer = null;
      return;
    }
    const waitMs = Math.max(1, Math.ceil(head.deliverAt - now));
    this.timer = globalThis.setTimeout(() => {
      this.timer = null;
      this.drain();
    }, waitMs);
  }

  private drain(): void {
    if (this.disposed) {
      this.queue.length = 0;
      return;
    }
    const now = performance.now();
    while (this.queue.length > 0) {
      const head = this.queue[0];
      if (head === undefined) break;
      if (head.deliverAt - now > 0.5) {
        this.scheduleNext(now);
        return;
      }
      this.queue.shift();
      head.run();
      if (this.disposed) {
        this.queue.length = 0;
        return;
      }
    }
  }

  public dispose(): void {
    this.disposed = true;
    this.queue.length = 0;
    if (this.timer !== null) {
      globalThis.clearTimeout(this.timer);
      this.timer = null;
    }
  }
}

export function computeTransferDelayMs(
  bytes: number,
  rttMs: number,
  bandwidthMbps: number,
): number {
  const halfRtt = Math.max(0, rttMs) * 0.5;
  const serializationMs =
    bandwidthMbps > 0 && bytes > 0 ? (bytes * 8) / (bandwidthMbps * 1_000) : 0;
  return Math.round(halfRtt + serializationMs);
}

/**
 * Parse snapshot mode & wire/raw sizes from an Ironstep Catchup Bundle v3 header
 * without decompressing the payload.
 */
export function inspectCatchupBundleWireSummary(bytes: Uint8Array): {
  readonly compression: 'lz4' | 'raw' | 'none';
  readonly snapshotRawBytes: number;
  readonly snapshotWireBytes: number;
} {
  if (bytes.byteLength < 28) {
    return { compression: 'none', snapshotRawBytes: 0, snapshotWireBytes: 0 };
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const verLen = dv.getUint16(6, true);
  // Header layout: magic(4) + ver(2) + verLen(2) + ver(verLen) + seed/branch/tick(12)
  //                + paused(1) + matchStatus(1) + snapshotMode(1) + pausedBySlot(1)
  //                + cfgLen(2) + cfg(cfgLen) + snapshot(...)
  const modeOffset = 8 + verLen + 14;
  const cfgLenOffset = modeOffset + 2;
  if (cfgLenOffset + 2 > bytes.byteLength) {
    return { compression: 'none', snapshotRawBytes: 0, snapshotWireBytes: 0 };
  }
  const mode = bytes[modeOffset] ?? 0;
  const cfgLen = dv.getUint16(cfgLenOffset, true);
  const snapStart = cfgLenOffset + 2 + cfgLen;
  // Snapshot prefix: tick(4) + branchId(4) + rootHash(4) + rawLen(4) [+ lz4Len(4)]
  if (mode === SNAPSHOT_MODE_INLINE_RAW && snapStart + 16 <= bytes.byteLength) {
    const rawLen = dv.getUint32(snapStart + 12, true);
    return {
      compression: 'raw',
      snapshotRawBytes: rawLen,
      snapshotWireBytes: rawLen,
    };
  }
  if (mode === SNAPSHOT_MODE_INLINE_LZ4 && snapStart + 20 <= bytes.byteLength) {
    const compressedLen = dv.getUint32(snapStart + 12, true);
    const rawLen = dv.getUint32(snapStart + 16, true);
    return {
      compression: 'lz4',
      snapshotRawBytes: rawLen,
      snapshotWireBytes: compressedLen,
    };
  }
  return { compression: 'none', snapshotRawBytes: 0, snapshotWireBytes: 0 };
}

function delayMsPromise(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    globalThis.setTimeout(resolve, ms);
  });
}

export function createImpairedFetchFn(options: {
  readonly getProfile: () => TidebreakNetworkProfile;
  readonly baseFetch?: RoomFetchFn;
  readonly onCatchupMeasured?: (metrics: CatchupTransferMetrics) => void;
}): RoomFetchFn {
  const baseFetch = options.baseFetch ?? ((input, init) => fetch(input, init));
  return async (input, init) => {
    const profile = options.getProfile();
    const isCatchup = input.includes('/catchup');
    const startedMs = performance.now();
    const res = await baseFetch(input, init);
    if (!isCatchup || !res.ok) {
      if (profile.rttMs > 0) {
        await delayMsPromise(Math.round(profile.rttMs * 0.5));
      }
      return res;
    }

    const buf = new Uint8Array(await res.arrayBuffer());
    const summary = inspectCatchupBundleWireSummary(buf);
    const simulatedDelayMs = computeTransferDelayMs(
      buf.byteLength,
      profile.rttMs,
      profile.downMbps,
    );
    if (simulatedDelayMs > 0) {
      await delayMsPromise(simulatedDelayMs);
    }
    const transferMs = Math.max(0, performance.now() - startedMs);
    options.onCatchupMeasured?.({
      wireBytes: buf.byteLength,
      snapshotRawBytes: summary.snapshotRawBytes,
      snapshotWireBytes: summary.snapshotWireBytes,
      compression: summary.compression,
      transferMs,
      simulatedDelayMs,
      profileId: profile.id,
    });
    return new Response(buf, {
      status: res.status,
      headers: res.headers,
    });
  };
}

export function createImpairedOpenSocketFn(options: {
  readonly getProfile: () => TidebreakNetworkProfile;
  readonly baseOpenSocket?: OpenRoomSocketFn;
}): OpenRoomSocketFn {
  const baseOpenSocket = options.baseOpenSocket ?? defaultOpenBrowserSocket;
  return async (url, protocols, handlers) => {
    let closed = false;
    const upQueue = new FifoTransportDelayQueue();
    const downQueue = new FifoTransportDelayQueue();

    const sampleDelay = (bytes: number, direction: 'up' | 'down'): number => {
      const profile = options.getProfile();
      if (profile.rttMs <= 0 && profile.jitterMs <= 0 && profile.upMbps <= 0 && profile.downMbps <= 0) {
        return 0;
      }
      const bw = direction === 'up' ? profile.upMbps : profile.downMbps;
      const base = computeTransferDelayMs(bytes, profile.rttMs, bw);
      const jitter =
        profile.jitterMs > 0
          ? Math.round((Math.random() * 2 - 1) * profile.jitterMs)
          : 0;
      return Math.max(0, base + jitter);
    };

    const inner = await baseOpenSocket(url, protocols, {
      onOpen: () => handlers.onOpen(),
      onClose: (code, reason) => {
        closed = true;
        upQueue.dispose();
        downQueue.dispose();
        handlers.onClose(code, reason);
      },
      onError: (msg) => handlers.onError(msg),
      onMessage: (data) => {
        const byteLen =
          typeof data === 'string'
            ? data.length
            : data instanceof ArrayBuffer
              ? data.byteLength
              : data.byteLength;
        const delayMs = sampleDelay(byteLen, 'down');
        downQueue.enqueue(delayMs, () => {
          if (!closed) handlers.onMessage(data);
        });
      },
    });

    return {
      send: (payload) => {
        if (closed) return;
        if (typeof payload === 'string') {
          inner.send(payload);
          return;
        }
        const delayMs = sampleDelay(payload.byteLength, 'up');
        if (delayMs <= 0 && upQueue.isEmpty()) {
          inner.send(payload);
          return;
        }
        const copy = new Uint8Array(payload.byteLength);
        copy.set(payload);
        upQueue.enqueue(delayMs, () => {
          if (!closed) inner.send(copy);
        });
      },
      close: (code, reason) => {
        closed = true;
        upQueue.dispose();
        downQueue.dispose();
        inner.close(code, reason);
      },
    };
  };
}
