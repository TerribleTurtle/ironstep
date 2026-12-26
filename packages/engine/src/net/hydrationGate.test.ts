import { describe, expect, it } from 'vitest';
import { NET_TUNING } from '../protocol/index.ts';
import type {
  CatchupTickEntry,
  RoomCatchupBundle,
  RoomSafeSpotRecord,
} from '../protocol/index.ts';
import type { BaseSimCommand, BaseSimConfig } from '../sim/types.ts';
import {
  HydrationGate,
  deduplicateSafeSpots,
  fetchCatchupBundle,
  hydrateCatchupBundle,
  normalizeCatchupRewindProposal,
} from './hydrationGate.ts';

interface StubConfig extends BaseSimConfig {
  readonly tickHz: 20;
}

interface StubCmd extends BaseSimCommand {
  readonly value: number;
}

function makeBundle(
  overrides: Partial<RoomCatchupBundle<StubConfig, StubCmd, number>> = {},
): RoomCatchupBundle<StubConfig, StubCmd, number> {
  return {
    simVersion: '1.0.0',
    seed: 42,
    config: { tickHz: 20 },
    branchId: 0,
    currentTick: 0,
    paused: false,
    matchStatus: 0,
    snapshot: null,
    tickCommands: [],
    safeSpots: [],
    ...overrides,
  };
}

describe('HydrationGate & catch-up hydration helpers', () => {
  it('resolves synchronously when startSessionFn emits the predicted sessionId (including u32 wrap)', async () => {
    const gate = new HydrationGate();
    await gate.run(
      () => 0xffffffff,
      () => {
        expect(gate.isPending()).toBe(true);
        // Wraparound predicts sessionId === 1
        expect(gate.settle(2)).toBe(false);
        expect(gate.settle(1)).toBe(true);
        return 1;
      },
    );
    expect(gate.isPending()).toBe(false);
  });

  it('rejects synchronously when reject() is called or startSessionFn throws', async () => {
    const gate = new HydrationGate();
    await expect(
      gate.run(
        () => 4,
        () => {
          expect(gate.reject('bad snapshot hash')).toBe(true);
          return 5;
        },
      ),
    ).rejects.toThrow('bad snapshot hash');
    expect(gate.isPending()).toBe(false);

    await expect(
      gate.run(
        () => 5,
        () => {
          throw new Error('host init failed');
        },
      ),
    ).rejects.toThrow('host init failed');
    expect(gate.isPending()).toBe(false);
  });

  it('settles asynchronously strictly on actualSessionId and handles cancel()', async () => {
    const gate = new HydrationGate();
    const p1 = gate.run(
      () => 1,
      () => 99,
    );
    expect(gate.isPending()).toBe(true);
    expect(gate.settle(2)).toBe(false);
    expect(gate.settle(99)).toBe(true);
    await p1;
    expect(gate.isPending()).toBe(false);

    const p2 = gate.run(
      () => 99,
      () => 100,
    );
    gate.cancel('Client disconnected during hydration');
    await expect(p2).rejects.toThrow('Client disconnected during hydration');
    expect(gate.isPending()).toBe(false);

    // Silent cancel disarms without rejecting
    let settled = false;
    const p3 = gate.run(
      () => 100,
      () => 101,
    );
    void p3.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    gate.cancel();
    expect(gate.isPending()).toBe(false);
    await Promise.resolve();
    expect(settled).toBe(false);
  });

  it('deduplicates safe spots by id and caps at NET_TUNING.maxSafeSpots', () => {
    const spots: RoomSafeSpotRecord[] = [];
    for (let i = 0; i < NET_TUNING.maxSafeSpots + 5; i += 1) {
      spots.push({
        id: i === 2 ? 1 : i,
        branchId: 0,
        tick: i * 10,
        reason: `disconnect:slot-${(i % 4) + 1}`,
        createdAt: 1000 + i,
      });
    }
    const deduped = deduplicateSafeSpots(spots);
    expect(deduped).toHaveLength(NET_TUNING.maxSafeSpots);
    expect(new Set(deduped.map((s) => s.id)).size).toBe(NET_TUNING.maxSafeSpots);
  });

  it('normalizes catch-up rewind proposals cleanly', () => {
    expect(normalizeCatchupRewindProposal(null)).toBeNull();
    expect(
      normalizeCatchupRewindProposal({
        proposerSlot: 1,
        votesRequired: 2,
        votedMask: 0b01,
        declinedMask: 0,
        branchId: 3,
        targetTick: 40,
      }),
    ).toEqual({
      proposerSlot: 1,
      votesRequired: 2,
      votedMask: 0b01,
      branchId: 3,
      targetTick: 40,
    });
    expect(
      normalizeCatchupRewindProposal({
        proposerSlot: 2,
        votesRequired: 2,
        votedMask: 0b10,
        declinedMask: 0b01,
        pause: true,
        reason: 'desync',
        branchId: 3,
        targetTick: 40,
      }),
    ).toEqual({
      proposerSlot: 2,
      votesRequired: 2,
      votedMask: 0b10,
      declinedMask: 0b01,
      pause: true,
      reason: 'desync',
      branchId: 3,
      targetTick: 40,
    });
  });

  it('builds /catchup query params, forwards optional Bearer sessionToken, and surfaces HTTP error status', async () => {
    const seenCalls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const expected = makeBundle({ currentTick: 15 });
    const fetched = await fetchCatchupBundle({
      baseOrigin: 'https://example.test',
      roomId: 'room_1',
      ignoreSnapshots: true,
      fromTick: 10,
      fetchFn: async (url, init) => {
        seenCalls.push({ url, init });
        return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
      },
      decodeCatchupBundle: (bytes) => {
        expect(Array.from(bytes)).toEqual([1, 2, 3]);
        return expected;
      },
    });
    expect(fetched).toBe(expected);
    expect(seenCalls).toEqual([
      {
        url: 'https://example.test/api/rooms/room_1/catchup?ignoreSnapshots=1&fromTick=10',
        init: undefined,
      },
    ]);

    const authedCalls: Array<{ url: string; authHeader: string | null }> = [];
    const token = 'a'.repeat(64);
    await fetchCatchupBundle({
      baseOrigin: 'https://example.test',
      roomId: 'room_1',
      ignoreSnapshots: false,
      sessionToken: token,
      fetchFn: async (url, init) => {
        authedCalls.push({
          url,
          authHeader: new Headers(init?.headers).get('Authorization'),
        });
        return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
      },
      decodeCatchupBundle: () => expected,
    });
    expect(authedCalls).toEqual([
      {
        url: 'https://example.test/api/rooms/room_1/catchup',
        authHeader: `Bearer ${token}`,
      },
    ]);

    const lz4Calls: string[] = [];
    await fetchCatchupBundle({
      baseOrigin: 'https://example.test',
      roomId: 'room_1',
      ignoreSnapshots: false,
      snapshotCompression: 'lz4',
      fetchFn: async (url) => {
        lz4Calls.push(url);
        return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
      },
      decodeCatchupBundle: () => expected,
    });
    await fetchCatchupBundle({
      baseOrigin: 'https://example.test',
      roomId: 'room_1',
      ignoreSnapshots: true,
      snapshotCompression: 'lz4',
      fetchFn: async (url) => {
        lz4Calls.push(url);
        return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
      },
      decodeCatchupBundle: () => expected,
    });
    expect(lz4Calls).toEqual([
      'https://example.test/api/rooms/room_1/catchup?snapshotCompression=lz4',
      'https://example.test/api/rooms/room_1/catchup?ignoreSnapshots=1',
    ]);

    await expect(
      fetchCatchupBundle({
        baseOrigin: 'https://example.test',
        roomId: 'room_1',
        ignoreSnapshots: false,
        fetchFn: async () => new Response('boom', { status: 503 }),
        decodeCatchupBundle: () => expected,
      }),
    ).rejects.toThrow('Failed to fetch catch-up bundle (503)');
  });

  it('falls back to tick 0 when snapshot hydration fails on a live socket, and aborts or rethrows on stale epoch / closed socket', async () => {
    const gate = new HydrationGate();
    const events: string[] = [];
    let session = 0;

    const snapBundle = makeBundle({
      branchId: 2,
      currentTick: 25,
      paused: true,
      snapshot: {
        tick: 20,
        branchId: 2,
        rootHash: 0xdeadbeef,
        stateBlob: new Uint8Array([9, 8, 7]),
      },
      pendingCommands: [{ tick: 26, seq: 0, playerId: 1, kind: 1, value: 7 }],
    });

    const fallbackBundle = makeBundle({
      branchId: 2,
      currentTick: 25,
      paused: true,
      pendingCommands: [{ tick: 26, seq: 0, playerId: 1, kind: 1, value: 9 }],
    });

    const res = await hydrateCatchupBundle(gate, snapBundle, {
      getPreviousSessionId: () => session,
      initHostFromSnapshotSession: () => {
        session += 1;
        gate.reject('snapshot checksum mismatch');
        return session;
      },
      initHostSession: () => {
        session += 1;
        events.push(`initHost:${session}`);
        gate.settle(session);
        return session;
      },
      pushRemoteBranch: (branchId, targetTick, paused) => {
        events.push(`branch:${branchId}:${targetTick}:${paused}`);
      },
      pushRemoteCatchup: (branchId, entries: readonly CatchupTickEntry<StubCmd>[]) => {
        events.push(`catchup:${branchId}:${entries.length}`);
      },
      expandCatchupTickEntries: (_b, startAfterTick) => [
        { tick: startAfterTick + 1, commands: [] },
      ],
      onClearConfirmedHashes: () => events.push('clearConfirmed'),
      onClearLatestHashes: () => events.push('clearLatest'),
      isEpochCurrent: () => true,
      hasActiveSocket: () => true,
      onSnapshotFallback: () => events.push('fallback'),
      fetchFallbackBundle: async () => fallbackBundle,
    });

    expect(res).toEqual({
      status: 'hydrated',
      hydratedSnapshotTick: null,
      appliedTick: 25,
      pausedPendingCommands: [{ tick: 26, seq: 0, playerId: 1, kind: 1, value: 9 }],
    });
    expect(events).toEqual([
      'fallback',
      'clearConfirmed',
      'initHost:2',
      'clearLatest',
      'branch:2:0:true',
      'clearLatest',
      'catchup:2:1',
    ]);

    // Stale epoch on snapshot failure aborts cleanly without fallback
    let fallbackCalled = false;
    const aborted = await hydrateCatchupBundle(gate, snapBundle, {
      getPreviousSessionId: () => session,
      initHostFromSnapshotSession: () => {
        session += 1;
        gate.reject('stale epoch reject');
        return session;
      },
      initHostSession: () => ++session,
      pushRemoteBranch: () => undefined,
      pushRemoteCatchup: () => undefined,
      expandCatchupTickEntries: () => [],
      onClearConfirmedHashes: () => undefined,
      onClearLatestHashes: () => undefined,
      isEpochCurrent: () => false,
      hasActiveSocket: () => true,
      onSnapshotFallback: () => {
        fallbackCalled = true;
      },
      fetchFallbackBundle: async () => fallbackBundle,
    });
    expect(aborted).toEqual({ status: 'aborted' });
    expect(fallbackCalled).toBe(false);

    // Closed socket on snapshot failure rethrows the original error without fallback
    await expect(
      hydrateCatchupBundle(gate, snapBundle, {
        getPreviousSessionId: () => session,
        initHostFromSnapshotSession: () => {
          session += 1;
          gate.reject('socket closed mid-connect');
          return session;
        },
        initHostSession: () => ++session,
        pushRemoteBranch: () => undefined,
        pushRemoteCatchup: () => undefined,
        expandCatchupTickEntries: () => [],
        onClearConfirmedHashes: () => undefined,
        onClearLatestHashes: () => undefined,
        isEpochCurrent: () => true,
        hasActiveSocket: () => false,
        onSnapshotFallback: () => {
          fallbackCalled = true;
        },
        fetchFallbackBundle: async () => fallbackBundle,
      }),
    ).rejects.toThrow('socket closed mid-connect');
    expect(fallbackCalled).toBe(false);
  });

  it('does not deadlock on snapshot fallback when DirectSimHost increments sessionId to 2 while getTelemetry() is still null', async () => {
    const gate = new HydrationGate();
    let internalHostSessionId = 0;
    let publishedTelemetrySessionId: number | null = null;

    const snapBundle = makeBundle({
      currentTick: 10,
      paused: true,
      snapshot: {
        tick: 8,
        branchId: 0,
        rootHash: 0xbad00000,
        stateBlob: new Uint8Array([1, 2, 3]),
      },
    });
    const fallbackBundle = makeBundle({
      currentTick: 10,
      paused: true,
      snapshot: null,
    });

    const outcome = await hydrateCatchupBundle(gate, snapBundle, {
      // Mirrors `() => this.host.getTelemetry()?.sessionId ?? 0` in LockstepClient:
      // still returns 0 after attempt 1 fails before any telemetry frame is emitted!
      getPreviousSessionId: () => publishedTelemetrySessionId ?? 0,
      initHostFromSnapshotSession: () => {
        internalHostSessionId += 1; // 0 -> 1
        gate.reject('root hash mismatch');
        return internalHostSessionId;
      },
      initHostSession: () => {
        internalHostSessionId += 1; // 1 -> 2 (while predictedSession from 0 was 1!)
        publishedTelemetrySessionId = internalHostSessionId;
        gate.settle(internalHostSessionId);
        return internalHostSessionId;
      },
      pushRemoteBranch: () => undefined,
      pushRemoteCatchup: () => undefined,
      expandCatchupTickEntries: () => [],
      onClearConfirmedHashes: () => undefined,
      onClearLatestHashes: () => undefined,
      isEpochCurrent: () => true,
      hasActiveSocket: () => true,
      onSnapshotFallback: () => undefined,
      fetchFallbackBundle: async () => fallbackBundle,
    });

    expect(outcome.status).toBe('hydrated');
    expect(gate.isPending()).toBe(false);
  });
});
