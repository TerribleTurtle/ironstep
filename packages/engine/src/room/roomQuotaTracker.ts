import type { RoomQuotaPort } from './hostPort.ts';
import {
  createRoomCapacityLimitedError,
  createRoomRateLimitedError,
} from './roomHelpers.ts';
import type { NewRoomGateResult } from './roomTime.ts';

export const DEFAULT_QUOTA_WS_FLUSH_THRESHOLD = 200 as const;
export const DEFAULT_QUOTA_DIRECT_FLUSH_THRESHOLD = 20 as const;
const MAX_RETAINED_UNREPORTED_USAGE = 1_000_000 as const;
const QUOTA_RETRY_BASE_COOLDOWN_MS = 5_000 as const;
const QUOTA_RETRY_MAX_COOLDOWN_MS = 60_000 as const;

export interface QuotaStubLike {
  tryConsumeNewRoom(ipHash: string, nowMs?: number): Promise<NewRoomGateResult>;
  recordRoomUsage(
    wsMessages: number,
    directRequests?: number,
    nowMs?: number,
  ): Promise<void>;
}

export interface QuotaNamespaceBinding {
  getByName(name: string): QuotaStubLike;
}

export interface RoomQuotaTrackerDeps {
  readonly getQuotaBinding: () => QuotaNamespaceBinding | undefined;
  readonly getRoomIdLabel: () => string;
  readonly waitUntil: (promise: Promise<unknown>) => void;
  readonly wsFlushThreshold?: number;
  readonly directFlushThreshold?: number;
  readonly nowMs?: (() => number) | undefined;
}

function normalizePositiveThreshold(
  raw: number | undefined,
  fallback: number,
): number {
  if (raw === undefined || !Number.isFinite(raw)) {
    return fallback;
  }
  return Math.max(1, Math.trunc(raw));
}

/**
 * Buffers per-room WebSocket message and direct RPC request counters and flushes
 * them in batches to an optional quota binding, while gating new-room creation.
 */
export class RoomQuotaTracker implements RoomQuotaPort {
  private readonly deps: RoomQuotaTrackerDeps;
  private readonly wsFlushThreshold: number;
  private readonly directFlushThreshold: number;
  private readonly nowMs: () => number;
  private unreportedWsMessages = 0;
  private unreportedDirectRequests = 0;
  private nextWsAutoFlushAt: number;
  private nextDirectAutoFlushAt: number;
  private flushInFlight = false;
  private pendingExplicitFlush = false;
  private consecutiveFailures = 0;
  private retryNotBeforeMs = 0;

  public constructor(deps: RoomQuotaTrackerDeps) {
    this.deps = deps;
    this.wsFlushThreshold = normalizePositiveThreshold(
      deps.wsFlushThreshold,
      DEFAULT_QUOTA_WS_FLUSH_THRESHOLD,
    );
    this.directFlushThreshold = normalizePositiveThreshold(
      deps.directFlushThreshold,
      DEFAULT_QUOTA_DIRECT_FLUSH_THRESHOLD,
    );
    this.nowMs = deps.nowMs ?? (() => Date.now());
    this.nextWsAutoFlushAt = this.wsFlushThreshold;
    this.nextDirectAutoFlushAt = this.directFlushThreshold;
  }

  public get pendingWsMessages(): number {
    return this.unreportedWsMessages;
  }

  public get pendingDirectRequests(): number {
    return this.unreportedDirectRequests;
  }

  public async assertAndConsumeNewRoom(
    creatorIpHash: string | undefined,
  ): Promise<void> {
    let quotaBinding: QuotaNamespaceBinding | undefined;
    try {
      quotaBinding = this.deps.getQuotaBinding();
    } catch (err: unknown) {
      console.error({
        event: 'quota_gate_check_failed',
        roomId: this.deps.getRoomIdLabel(),
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    if (
      creatorIpHash === undefined ||
      creatorIpHash.length === 0 ||
      quotaBinding === undefined
    ) {
      return;
    }
    let gate: NewRoomGateResult;
    try {
      gate = await quotaBinding
        .getByName('global')
        .tryConsumeNewRoom(creatorIpHash);
    } catch (err: unknown) {
      console.error({
        event: 'quota_gate_check_failed',
        roomId: this.deps.getRoomIdLabel(),
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    if (!gate.allowed) {
      if (gate.reason === 'ip_daily_limit') {
        throw createRoomRateLimitedError();
      }
      if (gate.reason === 'global_daily_budget') {
        throw createRoomCapacityLimitedError();
      }
    }
  }

  public recordWsMessage(): void {
    this.unreportedWsMessages++;
    this.maybeAutoFlush();
  }

  public recordDirectRequest(): void {
    this.unreportedDirectRequests++;
    this.maybeAutoFlush();
  }

  public flush(): void {
    if (this.flushInFlight) {
      this.pendingExplicitFlush = true;
      return;
    }
    this.executeFlush();
  }

  private maybeAutoFlush(): void {
    if (this.flushInFlight) {
      return;
    }
    if (
      this.unreportedWsMessages < this.nextWsAutoFlushAt &&
      this.unreportedDirectRequests < this.nextDirectAutoFlushAt
    ) {
      return;
    }
    if (this.retryNotBeforeMs > 0 && this.nowMs() < this.retryNotBeforeMs) {
      return;
    }
    this.executeFlush();
  }

  private resetBackoff(): void {
    this.consecutiveFailures = 0;
    this.retryNotBeforeMs = 0;
    this.nextWsAutoFlushAt = this.wsFlushThreshold;
    this.nextDirectAutoFlushAt = this.directFlushThreshold;
  }

  private armRetryBackoff(): void {
    this.consecutiveFailures += 1;
    const exponent = Math.min(4, this.consecutiveFailures - 1);
    const cooldownMs = Math.min(
      QUOTA_RETRY_MAX_COOLDOWN_MS,
      QUOTA_RETRY_BASE_COOLDOWN_MS * 2 ** exponent,
    );
    this.retryNotBeforeMs = this.nowMs() + cooldownMs;
    this.nextWsAutoFlushAt = Math.min(
      MAX_RETAINED_UNREPORTED_USAGE,
      this.unreportedWsMessages + this.wsFlushThreshold,
    );
    this.nextDirectAutoFlushAt = Math.min(
      MAX_RETAINED_UNREPORTED_USAGE,
      this.unreportedDirectRequests + this.directFlushThreshold,
    );
  }

  private executeFlush(): void {
    const wsDelta = this.unreportedWsMessages;
    const directDelta = this.unreportedDirectRequests;
    if (wsDelta <= 0 && directDelta <= 0) {
      return;
    }
    let quotaBinding: QuotaNamespaceBinding | undefined;
    try {
      quotaBinding = this.deps.getQuotaBinding();
    } catch (err: unknown) {
      this.armRetryBackoff();
      console.error({
        event: 'quota_usage_report_failed',
        roomId: this.deps.getRoomIdLabel(),
        wsMessages: wsDelta,
        directRequests: directDelta,
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    this.unreportedWsMessages = 0;
    this.unreportedDirectRequests = 0;
    if (quotaBinding === undefined) {
      this.resetBackoff();
      return;
    }
    const restoreDelta = (err: unknown): void => {
      this.unreportedWsMessages = Math.min(
        MAX_RETAINED_UNREPORTED_USAGE,
        this.unreportedWsMessages + wsDelta,
      );
      this.unreportedDirectRequests = Math.min(
        MAX_RETAINED_UNREPORTED_USAGE,
        this.unreportedDirectRequests + directDelta,
      );
      this.armRetryBackoff();
      console.error({
        event: 'quota_usage_report_failed',
        roomId: this.deps.getRoomIdLabel(),
        wsMessages: wsDelta,
        directRequests: directDelta,
        error: err instanceof Error ? err.message : String(err),
      });
    };
    this.flushInFlight = true;
    this.pendingExplicitFlush = false;
    let reportPromise: Promise<unknown>;
    try {
      reportPromise = Promise.resolve(
        quotaBinding.getByName('global').recordRoomUsage(wsDelta, directDelta),
      ).then(
        () => {
          this.flushInFlight = false;
          this.resetBackoff();
          if (this.pendingExplicitFlush) {
            this.pendingExplicitFlush = false;
            this.executeFlush();
          } else {
            this.maybeAutoFlush();
          }
        },
        (err: unknown) => {
          this.flushInFlight = false;
          this.pendingExplicitFlush = false;
          restoreDelta(err);
        },
      );
    } catch (err: unknown) {
      this.flushInFlight = false;
      this.pendingExplicitFlush = false;
      restoreDelta(err);
      return;
    }
    try {
      this.deps.waitUntil(reportPromise);
    } catch {
      // reportPromise already catches rejections; ignore waitUntil context errors safely.
    }
  }
}
