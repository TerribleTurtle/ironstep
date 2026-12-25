import type { RoomQuotaPort } from './hostPort.ts';
import {
  createRoomCapacityLimitedError,
  createRoomRateLimitedError,
} from './roomHelpers.ts';
import type { NewRoomGateResult } from './roomTime.ts';

export const DEFAULT_QUOTA_WS_FLUSH_THRESHOLD = 200 as const;
export const DEFAULT_QUOTA_DIRECT_FLUSH_THRESHOLD = 20 as const;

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
}

/**
 * Buffers per-room WebSocket message and direct RPC request counters and flushes
 * them in batches to an optional quota binding, while gating new-room creation.
 */
export class RoomQuotaTracker implements RoomQuotaPort {
  private readonly deps: RoomQuotaTrackerDeps;
  private readonly wsFlushThreshold: number;
  private readonly directFlushThreshold: number;
  private unreportedWsMessages = 0;
  private unreportedDirectRequests = 0;

  public constructor(deps: RoomQuotaTrackerDeps) {
    this.deps = deps;
    this.wsFlushThreshold =
      deps.wsFlushThreshold ?? DEFAULT_QUOTA_WS_FLUSH_THRESHOLD;
    this.directFlushThreshold =
      deps.directFlushThreshold ?? DEFAULT_QUOTA_DIRECT_FLUSH_THRESHOLD;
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
    const quotaBinding = this.deps.getQuotaBinding();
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
    if (this.unreportedWsMessages >= this.wsFlushThreshold) {
      this.flush();
    }
  }

  public recordDirectRequest(): void {
    this.unreportedDirectRequests++;
    if (this.unreportedDirectRequests >= this.directFlushThreshold) {
      this.flush();
    }
  }

  public flush(): void {
    const wsDelta = this.unreportedWsMessages;
    const directDelta = this.unreportedDirectRequests;
    if (wsDelta <= 0 && directDelta <= 0) {
      return;
    }
    this.unreportedWsMessages = 0;
    this.unreportedDirectRequests = 0;
    const quotaBinding = this.deps.getQuotaBinding();
    if (quotaBinding === undefined) {
      return;
    }
    const quotaStub = quotaBinding.getByName('global');
    this.deps.waitUntil(
      quotaStub.recordRoomUsage(wsDelta, directDelta).catch((err: unknown) => {
        console.error({
          event: 'quota_usage_report_failed',
          roomId: this.deps.getRoomIdLabel(),
          wsMessages: wsDelta,
          directRequests: directDelta,
          error: err instanceof Error ? err.message : String(err),
        });
      }),
    );
  }
}
