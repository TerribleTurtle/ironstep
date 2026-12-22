import type { PeerLinkStatus } from '../sim/types.ts';

export type PeerLinkRoomPolicy = 'continue' | 'pause' | 'custom';

export interface PeerLinkThresholds {
  /** Elapsed active-match ms without liveness activity before marking a connected peer `'degraded'`. */
  readonly degradedAfterMs: number;
  /** Elapsed active-match ms without liveness activity before marking a connected peer `'stalled'`. */
  readonly stalledAfterMs: number;
  /** Heartbeat tick lag (`serverTick - heartbeatTick`) at or above which a connected peer is `'degraded'`. */
  readonly degradedLagTicks: number;
  /** Heartbeat tick lag (`serverTick - heartbeatTick`) at or above which a connected peer is `'stalled'`. */
  readonly stalledLagTicks: number;
}

export interface PeerLinkTransition {
  readonly slot: number;
  readonly prevStatus: PeerLinkStatus;
  readonly nextStatus: PeerLinkStatus;
}

export const DEFAULT_PEER_LINK_POLICY: PeerLinkRoomPolicy = 'continue';

export const DEFAULT_PEER_LINK_THRESHOLDS: PeerLinkThresholds = Object.freeze({
  degradedAfterMs: 3_000,
  stalledAfterMs: 6_000,
  degradedLagTicks: 20,
  stalledLagTicks: 45,
});

function sanitizePositiveInt(raw: number | undefined, fallback: number): number {
  if (raw === undefined || !Number.isFinite(raw) || raw < 1) {
    return fallback;
  }
  return Math.trunc(raw);
}

/**
 * Normalizes optional per-room peer-link thresholds into valid, monotonic bounds
 * (`1 <= degradedAfterMs <= stalledAfterMs` and `1 <= degradedLagTicks <= stalledLagTicks`).
 */
export function normalizePeerLinkThresholds(
  overrides?: Partial<PeerLinkThresholds>,
): PeerLinkThresholds {
  const degradedAfterMs = sanitizePositiveInt(
    overrides?.degradedAfterMs,
    DEFAULT_PEER_LINK_THRESHOLDS.degradedAfterMs,
  );
  const stalledAfterMs = Math.max(
    degradedAfterMs,
    sanitizePositiveInt(
      overrides?.stalledAfterMs,
      DEFAULT_PEER_LINK_THRESHOLDS.stalledAfterMs,
    ),
  );
  const degradedLagTicks = sanitizePositiveInt(
    overrides?.degradedLagTicks,
    DEFAULT_PEER_LINK_THRESHOLDS.degradedLagTicks,
  );
  const stalledLagTicks = Math.max(
    degradedLagTicks,
    sanitizePositiveInt(
      overrides?.stalledLagTicks,
      DEFAULT_PEER_LINK_THRESHOLDS.stalledLagTicks,
    ),
  );

  return {
    degradedAfterMs,
    stalledAfterMs,
    degradedLagTicks,
    stalledLagTicks,
  };
}

interface TrackedSlotState {
  connected: boolean;
  status: PeerLinkStatus;
  lastActivityAtMs: number;
  lastHeartbeatLagTicks: number;
}

/**
 * Pure, timer-free server-side tracker for per-slot peer link status across active
 * lockstep/rollback matches, disconnects, rewinds, pause/resume intervals, and DO hibernation.
 */
export class ServerPeerLinkTracker {
  private readonly thresholds: PeerLinkThresholds;
  private readonly slots = new Map<number, TrackedSlotState>();
  private suspendedAtMs: number | null = null;

  public constructor(thresholds?: Partial<PeerLinkThresholds>) {
    this.thresholds = normalizePeerLinkThresholds(thresholds);
  }

  public getThresholds(): PeerLinkThresholds {
    return this.thresholds;
  }

  public reset(
    connectedMask: number,
    maxPlayers: number,
    nowMs: number,
    activeTicking: boolean,
  ): void {
    this.slots.clear();
    this.suspendedAtMs = activeTicking ? null : nowMs;
    for (let slot = 1; slot <= maxPlayers; slot++) {
      if ((connectedMask & (1 << (slot - 1))) !== 0) {
        this.slots.set(slot, {
          connected: true,
          status: 'nominal',
          lastActivityAtMs: nowMs,
          lastHeartbeatLagTicks: 0,
        });
      }
    }
  }

  public rehydrate(
    connectedMask: number,
    claimedSlots: ReadonlySet<number>,
    maxPlayers: number,
    nowMs: number,
    activeTicking: boolean,
    seedDisconnectedClaimedSlots: boolean,
  ): void {
    this.slots.clear();
    this.suspendedAtMs = activeTicking ? null : nowMs;
    for (let slot = 1; slot <= maxPlayers; slot++) {
      const isConnected = (connectedMask & (1 << (slot - 1))) !== 0;
      if (isConnected) {
        this.slots.set(slot, {
          connected: true,
          status: 'nominal',
          lastActivityAtMs: nowMs,
          lastHeartbeatLagTicks: 0,
        });
      } else if (seedDisconnectedClaimedSlots && claimedSlots.has(slot)) {
        this.slots.set(slot, {
          connected: false,
          status: 'disconnected',
          lastActivityAtMs: nowMs,
          lastHeartbeatLagTicks: 0,
        });
      }
    }
  }

  public setActiveTicking(active: boolean, nowMs: number): void {
    if (!active) {
      if (this.suspendedAtMs === null) {
        this.suspendedAtMs = nowMs;
      }
      return;
    }

    if (this.suspendedAtMs !== null) {
      const pausedDeltaMs = Math.max(0, nowMs - this.suspendedAtMs);
      if (pausedDeltaMs > 0) {
        for (const entry of this.slots.values()) {
          if (entry.connected) {
            entry.lastActivityAtMs = Math.min(
              nowMs,
              entry.lastActivityAtMs + pausedDeltaMs,
            );
          }
        }
      }
      this.suspendedAtMs = null;
    }
  }

  public onRewind(nowMs: number, activeTicking: boolean): void {
    for (const entry of this.slots.values()) {
      entry.lastHeartbeatLagTicks = 0;
    }
    this.setActiveTicking(activeTicking, nowMs);
  }

  public onConnect(
    slot: number,
    nowMs: number,
    emitTransitions: boolean,
  ): PeerLinkTransition | null {
    if (!Number.isInteger(slot) || slot < 1) {
      return null;
    }
    const existing = this.slots.get(slot);
    if (existing === undefined) {
      this.slots.set(slot, {
        connected: true,
        status: 'nominal',
        lastActivityAtMs: nowMs,
        lastHeartbeatLagTicks: 0,
      });
      return null;
    }

    const prevStatus = existing.status;
    existing.connected = true;
    existing.lastActivityAtMs = nowMs;
    existing.lastHeartbeatLagTicks = 0;
    existing.status = 'nominal';
    if (emitTransitions && prevStatus !== 'nominal') {
      return { slot, prevStatus, nextStatus: 'nominal' };
    }
    return null;
  }

  public onDisconnect(
    slot: number,
    nowMs: number,
    emitTransitions: boolean,
  ): PeerLinkTransition | null {
    if (!Number.isInteger(slot) || slot < 1) {
      return null;
    }
    const existing = this.slots.get(slot);
    if (existing === undefined) {
      this.slots.set(slot, {
        connected: false,
        status: 'disconnected',
        lastActivityAtMs: nowMs,
        lastHeartbeatLagTicks: 0,
      });
      if (emitTransitions) {
        return { slot, prevStatus: 'nominal', nextStatus: 'disconnected' };
      }
      return null;
    }

    const prevStatus = existing.status;
    existing.connected = false;
    existing.lastHeartbeatLagTicks = 0;
    existing.status = 'disconnected';
    if (emitTransitions && prevStatus !== 'disconnected') {
      return { slot, prevStatus, nextStatus: 'disconnected' };
    }
    return null;
  }

  public recordActivity(
    slot: number,
    nowMs: number,
    emitTransitions: boolean,
    heartbeatLagTicks?: number,
  ): PeerLinkTransition | null {
    if (!Number.isInteger(slot) || slot < 1) {
      return null;
    }
    let existing = this.slots.get(slot);
    if (existing === undefined) {
      existing = {
        connected: true,
        status: 'nominal',
        lastActivityAtMs: nowMs,
        lastHeartbeatLagTicks: 0,
      };
      this.slots.set(slot, existing);
    }

    const prevStatus = existing.status;
    existing.connected = true;
    existing.lastActivityAtMs = nowMs;
    if (heartbeatLagTicks !== undefined) {
      existing.lastHeartbeatLagTicks = Math.max(0, Math.trunc(heartbeatLagTicks));
    }

    const nextStatus = this.classify(existing, nowMs);
    existing.status = nextStatus;
    if (emitTransitions && prevStatus !== nextStatus) {
      return { slot, prevStatus, nextStatus };
    }
    return null;
  }

  public sweep(nowMs: number, connectedMask: number): PeerLinkTransition[] {
    this.setActiveTicking(true, nowMs);
    const transitions: PeerLinkTransition[] = [];
    const sortedSlots = Array.from(this.slots.keys()).sort((a, b) => a - b);

    for (let i = 0; i < sortedSlots.length; i++) {
      const slot = sortedSlots[i];
      if (slot === undefined) continue;
      const entry = this.slots.get(slot);
      if (entry === undefined) continue;

      const isConnected = (connectedMask & (1 << (slot - 1))) !== 0;
      if (!isConnected && entry.connected) {
        entry.connected = false;
        entry.lastHeartbeatLagTicks = 0;
      }

      const nextStatus = this.classify(entry, nowMs);
      if (nextStatus !== entry.status) {
        const prevStatus = entry.status;
        entry.status = nextStatus;
        transitions.push({ slot, prevStatus, nextStatus });
      }
    }

    return transitions;
  }

  public getStatus(slot: number): PeerLinkStatus | undefined {
    return this.slots.get(slot)?.status;
  }

  public getAllStatuses(): Readonly<Record<number, PeerLinkStatus>> {
    const out: Record<number, PeerLinkStatus> = {};
    const sortedSlots = Array.from(this.slots.keys()).sort((a, b) => a - b);
    for (let i = 0; i < sortedSlots.length; i++) {
      const slot = sortedSlots[i];
      if (slot === undefined) continue;
      const entry = this.slots.get(slot);
      if (entry !== undefined) {
        out[slot] = entry.status;
      }
    }
    return out;
  }

  private classify(entry: TrackedSlotState, nowMs: number): PeerLinkStatus {
    if (!entry.connected) {
      return 'disconnected';
    }
    const silentMs = Math.max(0, nowMs - entry.lastActivityAtMs);
    if (
      silentMs >= this.thresholds.stalledAfterMs ||
      entry.lastHeartbeatLagTicks >= this.thresholds.stalledLagTicks
    ) {
      return 'stalled';
    }
    if (
      silentMs >= this.thresholds.degradedAfterMs ||
      entry.lastHeartbeatLagTicks >= this.thresholds.degradedLagTicks
    ) {
      return 'degraded';
    }
    return 'nominal';
  }
}
