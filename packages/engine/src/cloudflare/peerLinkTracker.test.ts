import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PEER_LINK_POLICY,
  DEFAULT_PEER_LINK_THRESHOLDS,
  ServerPeerLinkTracker,
  normalizePeerLinkThresholds,
} from '../room/peerLinkTracker.ts';

describe('PeerLinkTracker pure state machine', () => {
  it('normalizes thresholds safely and enforces monotonic bounds', () => {
    expect(DEFAULT_PEER_LINK_POLICY).toBe('continue');
    expect(normalizePeerLinkThresholds()).toEqual(DEFAULT_PEER_LINK_THRESHOLDS);

    expect(
      normalizePeerLinkThresholds({
        degradedAfterMs: 5_000,
        stalledAfterMs: 2_000,
        degradedLagTicks: 30,
        stalledLagTicks: 10,
      }),
    ).toEqual({
      degradedAfterMs: 5_000,
      stalledAfterMs: 5_000,
      degradedLagTicks: 30,
      stalledLagTicks: 30,
    });

    expect(
      normalizePeerLinkThresholds({
        degradedAfterMs: -5,
        stalledAfterMs: Number.NaN,
        degradedLagTicks: 0,
        stalledLagTicks: Number.POSITIVE_INFINITY,
      }),
    ).toEqual(DEFAULT_PEER_LINK_THRESHOLDS);
  });

  it('tracks silence transitions nominal -> degraded -> stalled -> nominal in deterministic ascending slot order', () => {
    const tracker = new ServerPeerLinkTracker({
      degradedAfterMs: 1_000,
      stalledAfterMs: 2_500,
      degradedLagTicks: 10,
      stalledLagTicks: 25,
    });

    // Initial connect establishes baseline without emitting spurious transitions
    expect(tracker.onConnect(2, 10_000, true)).toBeNull();
    expect(tracker.onConnect(1, 10_000, true)).toBeNull();
    expect(tracker.getAllStatuses()).toEqual({ 1: 'nominal', 2: 'nominal' });

    // Below degraded threshold -> no transitions
    expect(tracker.sweep(10_999, 0b11)).toEqual([]);

    // At degraded threshold -> both transition in deterministic ascending slot order (1 then 2)
    expect(tracker.sweep(11_000, 0b11)).toEqual([
      { slot: 1, prevStatus: 'nominal', nextStatus: 'degraded' },
      { slot: 2, prevStatus: 'nominal', nextStatus: 'degraded' },
    ]);

    // Slot 1 sends live activity -> recovers to nominal; slot 2 stays silent -> stalls
    expect(tracker.recordActivity(1, 11_600, true)).toEqual({
      slot: 1,
      prevStatus: 'degraded',
      nextStatus: 'nominal',
    });
    expect(tracker.sweep(12_500, 0b11)).toEqual([
      { slot: 2, prevStatus: 'degraded', nextStatus: 'stalled' },
    ]);

    // Repeated sweeps while already stalled emit no duplicate transitions
    expect(tracker.recordActivity(1, 12_900, true)).toBeNull();
    expect(tracker.sweep(13_000, 0b11)).toEqual([]);

    // Slot 2 sends activity -> recovers to nominal
    expect(tracker.recordActivity(2, 13_200, true)).toEqual({
      slot: 2,
      prevStatus: 'stalled',
      nextStatus: 'nominal',
    });
    expect(tracker.getAllStatuses()).toEqual({ 1: 'nominal', 2: 'nominal' });
  });

  it('tracks heartbeat tick lag transitions without flapping on non-heartbeat commands', () => {
    const tracker = new ServerPeerLinkTracker({
      degradedAfterMs: 3_000,
      stalledAfterMs: 6_000,
      degradedLagTicks: 10,
      stalledLagTicks: 25,
    });

    tracker.onConnect(1, 1_000, true);
    expect(tracker.recordActivity(1, 1_100, true, 12)).toEqual({
      slot: 1,
      prevStatus: 'nominal',
      nextStatus: 'degraded',
    });
    expect(tracker.recordActivity(1, 1_200, true, 30)).toEqual({
      slot: 1,
      prevStatus: 'degraded',
      nextStatus: 'stalled',
    });

    // Non-heartbeat activity (e.g. commands) resets silence timer but keeps heartbeat lag status until sim catches up
    expect(tracker.recordActivity(1, 1_300, true)).toBeNull();
    expect(tracker.getStatus(1)).toBe('stalled');

    // Caught-up heartbeat recovers cleanly to nominal
    expect(tracker.recordActivity(1, 1_400, true, 3)).toEqual({
      slot: 1,
      prevStatus: 'stalled',
      nextStatus: 'nominal',
    });
  });

  it('preserves silence clocks across long pauses without false-stalling healthy peers or false-recovering stalled peers', () => {
    const tracker = new ServerPeerLinkTracker({
      degradedAfterMs: 1_000,
      stalledAfterMs: 2_000,
    });

    tracker.reset(0b11, 2, 10_000, true);
    // Slot 1 stays active at t=11_800; slot 2 stalls at t=12_000
    expect(tracker.recordActivity(1, 11_800, true)).toBeNull();
    expect(tracker.sweep(12_000, 0b11)).toEqual([
      { slot: 2, prevStatus: 'nominal', nextStatus: 'stalled' },
    ]);

    // Room pauses for 10 minutes
    tracker.setActiveTicking(false, 12_000);
    // Unpause at t=612_000
    tracker.setActiveTicking(true, 612_000);

    // Slot 1 has only 200ms effective silence (nominal); Slot 2 remains stalled without firing a duplicate transition
    expect(tracker.sweep(612_000, 0b11)).toEqual([]);
    expect(tracker.getAllStatuses()).toEqual({ 1: 'nominal', 2: 'stalled' });

    // Slot 1 hits degraded 800ms later (200 + 800 = 1_000ms)
    expect(tracker.sweep(612_800, 0b11)).toEqual([
      { slot: 1, prevStatus: 'nominal', nextStatus: 'degraded' },
    ]);

    // Slot 2 sends a live frame -> recovers cleanly
    expect(tracker.recordActivity(2, 612_900, true)).toEqual({
      slot: 2,
      prevStatus: 'stalled',
      nextStatus: 'nominal',
    });
  });

  it('handles disconnect, reconnect, rewind lag reset, and hibernation rehydration cleanly', () => {
    const tracker = new ServerPeerLinkTracker({
      degradedAfterMs: 1_000,
      stalledAfterMs: 2_000,
      degradedLagTicks: 10,
      stalledLagTicks: 25,
    });

    // Rehydrate mid-match after DO hibernation: slot 1 open, slot 2 previously joined but offline
    tracker.rehydrate(0b01, new Set([1, 2]), 4, 50_000, false, true);
    expect(tracker.getAllStatuses()).toEqual({ 1: 'nominal', 2: 'disconnected' });

    // Slot 2 reconnects -> emits disconnected -> nominal
    expect(tracker.onConnect(2, 55_000, true)).toEqual({
      slot: 2,
      prevStatus: 'disconnected',
      nextStatus: 'nominal',
    });
    // Slot 3 never joined before -> first connect establishes baseline without spurious transition
    expect(tracker.onConnect(3, 55_100, true)).toBeNull();
    expect(tracker.getAllStatuses()).toEqual({
      1: 'nominal',
      2: 'nominal',
      3: 'nominal',
    });

    // Disconnect emits transition once; duplicate disconnect is ignored
    expect(tracker.onDisconnect(2, 56_000, true)).toEqual({
      slot: 2,
      prevStatus: 'nominal',
      nextStatus: 'disconnected',
    });
    expect(tracker.onDisconnect(2, 56_100, true)).toBeNull();

    // Rewind clears stale heartbeat lag without inventing transitions
    tracker.recordActivity(1, 56_200, true, 30);
    expect(tracker.getStatus(1)).toBe('stalled');
    tracker.onRewind(56_500, true);
    expect(tracker.getStatus(1)).toBe('stalled');
    expect(tracker.recordActivity(1, 56_600, true)).toEqual({
      slot: 1,
      prevStatus: 'stalled',
      nextStatus: 'nominal',
    });

    // Slot 0 (spectator) is ignored
    expect(tracker.onConnect(0, 57_000, true)).toBeNull();
    expect(tracker.onDisconnect(0, 57_100, true)).toBeNull();
    expect(tracker.recordActivity(0, 57_200, true)).toBeNull();
  });
});
