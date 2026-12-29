import { createImpairedOpenSocketFn as createEngineImpairedOpenSocketFn } from '@terribleturtles/ironstep/net';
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
  return createEngineImpairedOpenSocketFn({
    ...(options.baseOpenSocket !== undefined ? { baseOpenSocket: options.baseOpenSocket } : {}),
    sampleDelayMs: (direction, byteLength) => {
      const profile = options.getProfile();
      if (
        profile.rttMs <= 0 &&
        profile.jitterMs <= 0 &&
        profile.upMbps <= 0 &&
        profile.downMbps <= 0
      ) {
        return 0;
      }
      const bw = direction === 'up' ? profile.upMbps : profile.downMbps;
      const base = computeTransferDelayMs(byteLength, profile.rttMs, bw);
      const jitter =
        profile.jitterMs > 0
          ? Math.round((Math.random() * 2 - 1) * profile.jitterMs)
          : 0;
      return Math.max(0, base + jitter);
    },
  });
}
