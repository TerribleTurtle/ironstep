import { describe, expect, it, vi } from 'vitest';
import type { NewRoomGateResult } from './quotaDO.ts';
import {
  ROOM_ERR_TAG_CAPACITY_LIMITED,
  ROOM_ERR_TAG_RATE_LIMITED,
} from './index.ts';
import { RoomQuotaTracker } from '../room/roomQuotaTracker.ts';
import type {
  QuotaNamespaceBinding,
  QuotaStubLike,
} from '../room/roomQuotaTracker.ts';

function makeGateResult(
  overrides: Partial<NewRoomGateResult> = {},
): NewRoomGateResult {
  return {
    allowed: true,
    reason: 'ok',
    utcDay: '2026-12-22',
    billedRequests: 1,
    dailyBilledCap: 80_000,
    ipRoomsCreated: 1,
    ipDailyCap: 20,
    retryAfterSec: 3600,
    ...overrides,
  };
}

function createFakeQuotaBinding(
  stub: Partial<QuotaStubLike>,
): QuotaNamespaceBinding {
  const fullStub: QuotaStubLike = {
    tryConsumeNewRoom: stub.tryConsumeNewRoom ?? (async () => makeGateResult()),
    recordRoomUsage: stub.recordRoomUsage ?? (async () => {}),
  };
  return {
    getByName: () => fullStub,
  };
}

describe('RoomQuotaTracker', () => {
  it('buffers WS messages and direct requests and flushes at thresholds or explicit flush()', async () => {
    const recorded: Array<{ ws: number; direct: number }> = [];
    const waitUntilPromises: Promise<unknown>[] = [];

    const tracker = new RoomQuotaTracker({
      getQuotaBinding: () =>
        createFakeQuotaBinding({
          recordRoomUsage: async (ws, direct = 0) => {
            recorded.push({ ws, direct });
          },
        }),
      getRoomIdLabel: () => 'room-alpha',
      waitUntil: (p) => {
        waitUntilPromises.push(p);
      },
      wsFlushThreshold: 3,
      directFlushThreshold: 2,
    });

    tracker.recordWsMessage();
    tracker.recordWsMessage();
    expect(tracker.pendingWsMessages).toBe(2);
    expect(recorded).toHaveLength(0);

    // Hits wsFlushThreshold === 3 -> flushes immediately
    tracker.recordWsMessage();
    await Promise.all(waitUntilPromises);
    expect(tracker.pendingWsMessages).toBe(0);
    expect(recorded).toEqual([{ ws: 3, direct: 0 }]);

    // Direct request flush at threshold === 2
    tracker.recordDirectRequest();
    expect(tracker.pendingDirectRequests).toBe(1);
    tracker.recordDirectRequest();
    await Promise.all(waitUntilPromises);
    expect(tracker.pendingDirectRequests).toBe(0);
    expect(recorded).toEqual([
      { ws: 3, direct: 0 },
      { ws: 0, direct: 2 },
    ]);

    // Explicit flush with zero pending is a no-op
    tracker.flush();
    expect(recorded).toHaveLength(2);

    // Combined explicit flush
    tracker.recordWsMessage();
    tracker.recordDirectRequest();
    tracker.flush();
    await Promise.all(waitUntilPromises);
    expect(recorded).toEqual([
      { ws: 3, direct: 0 },
      { ws: 0, direct: 2 },
      { ws: 1, direct: 1 },
    ]);
  });

  it('enforces ip_daily_limit and global_daily_budget gates and fails open on QuotaDO RPC errors', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const rateLimitedTracker = new RoomQuotaTracker({
        getQuotaBinding: () =>
          createFakeQuotaBinding({
            tryConsumeNewRoom: async () =>
              makeGateResult({ allowed: false, reason: 'ip_daily_limit' }),
          }),
        getRoomIdLabel: () => 'room-rl',
        waitUntil: () => {},
      });
      await expect(
        rateLimitedTracker.assertAndConsumeNewRoom('iphash1'),
      ).rejects.toThrow(ROOM_ERR_TAG_RATE_LIMITED);

      const capLimitedTracker = new RoomQuotaTracker({
        getQuotaBinding: () =>
          createFakeQuotaBinding({
            tryConsumeNewRoom: async () =>
              makeGateResult({ allowed: false, reason: 'global_daily_budget' }),
          }),
        getRoomIdLabel: () => 'room-cap',
        waitUntil: () => {},
      });
      await expect(
        capLimitedTracker.assertAndConsumeNewRoom('iphash1'),
      ).rejects.toThrow(ROOM_ERR_TAG_CAPACITY_LIMITED);

      const outageTracker = new RoomQuotaTracker({
        getQuotaBinding: () =>
          createFakeQuotaBinding({
            tryConsumeNewRoom: async () => {
              throw new Error('quota DO unavailable');
            },
          }),
        getRoomIdLabel: () => 'room-outage',
        waitUntil: () => {},
      });
      await expect(
        outageTracker.assertAndConsumeNewRoom('iphash1'),
      ).resolves.toBeUndefined();
      expect(errSpy).toHaveBeenCalledTimes(1);

      // Unbound QUOTA_DO is a safe no-op
      const unboundTracker = new RoomQuotaTracker({
        getQuotaBinding: () => undefined,
        getRoomIdLabel: () => 'room-unbound',
        waitUntil: () => {},
      });
      await expect(
        unboundTracker.assertAndConsumeNewRoom('iphash1'),
      ).resolves.toBeUndefined();
      unboundTracker.recordWsMessage();
      unboundTracker.flush();
      expect(unboundTracker.pendingWsMessages).toBe(0);
    } finally {
      errSpy.mockRestore();
    }
  });
});
