import type {
  BaseSimCommand,
  BaseSimConfig,
  ClockMode,
  DevBudgetAdvisorConfig,
  DevBudgetWarning,
  PackedFrameMeta,
  RollbackConfig,
  RollbackTelemetry,
  StateDigest,
  SyncTestReproBundle,
} from '../sim/types.ts';

export type WorkerFrameKind = 'live' | 'seek' | 'catchup';

/** Structural transferable buffer contract (satisfied by `ArrayBuffer` across ES2022, Node, Workers, and DOM). */
export type WorkerTransferableLike = ArrayBuffer;

/** Minimal message-event envelope satisfied by DOM/Worker `MessageEvent<TData>` and headless test stubs. */
export interface WorkerMessageEventLike<TData = unknown> {
  readonly data: TData;
}

/** Minimal error-event envelope satisfied by DOM/Worker `ErrorEvent` and headless test stubs. */
export interface WorkerErrorEventLike {
  readonly message?: string;
}

export interface ConfirmedTickEvent<THud = unknown> {
  readonly sessionId: number;
  readonly branchId: number;
  readonly tick: number;
  readonly hashes: StateDigest;
  readonly hud?: THud;
}

export interface WorkerTelemetry {
  readonly sessionId: number;
  readonly tick: number;
  readonly minReplayableTick: number;
  readonly maxRecordedTick: number;
  readonly branchId: number;
  readonly paused: boolean;
  readonly clockMode: ClockMode;
  readonly activeUnits: number;
  readonly simMs: number;
  readonly simEmaMs: number;
  readonly snapshotCount: number;
  /** Total byte length of all retained Timeline snapshots (pinned floor + ring). */
  readonly snapshotTotalBytes?: number;
  /** Configured byte cap for retained non-floor Timeline ring snapshots. */
  readonly maxTotalSnapshotBytes?: number;
  /** Cumulative count of Timeline snapshots evicted or skipped to respect `maxTotalSnapshotBytes`. */
  readonly snapshotByteEvictions?: number;
  readonly freeBufferCount: number;
  readonly droppedFrameCount: number;
  readonly lastSeekTicks: number;
  readonly lastSeekMs: number;
  /** Highest authoritative confirmed tick (equals `tick` in `'local'` and `'remote'` modes). */
  readonly confirmedTick?: number;
  /** Rollback driver metrics (present in `'rollback'` mode or when Sync-Test is active). */
  readonly rollback?: RollbackTelemetry;
}

export interface RemoteTickEntry<TCmd extends BaseSimCommand> {
  readonly tick: number;
  readonly commands: readonly TCmd[];
}

export interface PeerInputHintEntry<TCmd extends BaseSimCommand> {
  readonly tick: number;
  readonly commands: readonly TCmd[];
}

export interface ExportedWorkerState<TCmd extends BaseSimCommand = BaseSimCommand> {
  readonly sessionId: number;
  readonly requestId: number;
  readonly tick: number;
  readonly branchId: number;
  readonly minReplayableTick: number;
  readonly maxRecordedTick: number;
  readonly hashes: StateDigest;
  readonly snapshot: Uint8Array;
  readonly commands?: readonly TCmd[];
}

/**
 * Strictly POD / Transferable wire protocol between WorkerHost and WorkerRuntime.
 * Keeps the Worker seam free of class instances or closures so a WASM-backed SimModule drops in cleanly.
 */
export type HostToWorkerMessage<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TQueryReq = never,
> =
  | {
      readonly type: 'init';
      readonly sessionId: number;
      readonly seed: number;
      readonly config: TConfig;
      readonly clockMode?: ClockMode;
      readonly paused?: boolean;
      readonly rollback?: RollbackConfig;
      readonly budgetAdvisor?: DevBudgetAdvisorConfig | true;
    }
  | {
      readonly type: 'loadSnapshot';
      readonly sessionId: number;
      readonly seed: number;
      readonly config: TConfig;
      readonly snapshotTick: number;
      readonly snapshot: Uint8Array;
      readonly expectedRootHash: number;
      readonly branchId?: number;
      readonly catchupTicks?: readonly RemoteTickEntry<TCmd>[];
      readonly clockMode?: ClockMode;
      readonly paused?: boolean;
      readonly rollback?: RollbackConfig;
      readonly budgetAdvisor?: DevBudgetAdvisorConfig | true;
    }
  | {
      readonly type: 'enqueue';
      readonly sessionId: number;
      readonly branchId?: number;
      readonly command: TCmd;
    }
  | {
      readonly type: 'enqueueBatch';
      readonly sessionId: number;
      readonly branchId?: number;
      readonly commands: readonly TCmd[];
    }
  | {
      readonly type: 'setPaused';
      readonly sessionId: number;
      readonly paused: boolean;
    }
  | {
      readonly type: 'stepOnce';
      readonly sessionId: number;
    }
  | {
      readonly type: 'remoteTick';
      readonly sessionId: number;
      readonly branchId: number;
      readonly tick: number;
      readonly commands: readonly TCmd[];
      readonly confirmed?: boolean;
    }
  | {
      readonly type: 'remoteCatchup';
      readonly sessionId: number;
      readonly branchId: number;
      readonly ticks: readonly RemoteTickEntry<TCmd>[];
    }
  | {
      readonly type: 'remoteBranch';
      readonly sessionId: number;
      readonly branchId: number;
      readonly targetTick: number;
      readonly pause?: boolean;
    }
  | {
      readonly type: 'peerInputHints';
      readonly sessionId: number;
      readonly branchId: number;
      readonly senderSlot: number;
      readonly entries: readonly PeerInputHintEntry<TCmd>[];
    }
  | {
      readonly type: 'clearPeerInputHints';
      readonly sessionId: number;
      readonly branchId: number;
      readonly senderSlot: number;
    }
  | {
      readonly type: 'seek';
      readonly sessionId: number;
      readonly targetTick: number;
      readonly pause?: boolean;
    }
  | {
      readonly type: 'branch';
      readonly sessionId: number;
      readonly targetTick: number;
      readonly pause?: boolean;
    }
  | {
      readonly type: 'exportState';
      readonly sessionId: number;
      readonly requestId: number;
      readonly includeCommands?: boolean;
      readonly targetTick?: number;
    }
  | {
      readonly type: 'query';
      readonly sessionId: number;
      readonly requestId: number;
      readonly request: TQueryReq;
    }
  | {
      readonly type: 'setClockDilation';
      readonly sessionId: number;
      readonly rateMultiplier: number;
    }
  | {
      readonly type: 'setInputDelay';
      readonly sessionId: number;
      readonly inputDelayTicks: number;
    }
  | {
      readonly type: 'recycle';
      readonly sessionId: number;
      readonly buf: ArrayBuffer;
    }
  | {
      readonly type: 'dispose';
    };

export type WorkerToHostMessage<
  TWorldDelta,
  THud = undefined,
  TCmd extends BaseSimCommand = BaseSimCommand,
  TQueryRes = never,
> =
  | {
      readonly type: 'frame';
      readonly sessionId: number;
      readonly meta: PackedFrameMeta<TWorldDelta, THud>;
      readonly unitBuf: ArrayBuffer;
      readonly telemetry: WorkerTelemetry;
      readonly frameKind: WorkerFrameKind;
      readonly confirmedEvents?: readonly ConfirmedTickEvent<THud>[];
    }
  | {
      readonly type: 'status';
      readonly sessionId: number;
      readonly telemetry: WorkerTelemetry;
      readonly confirmedEvents?: readonly ConfirmedTickEvent<THud>[];
    }
  | ({
      readonly type: 'exportedState';
    } & ExportedWorkerState<TCmd>)
  | {
      readonly type: 'queryResult';
      readonly sessionId: number;
      readonly requestId: number;
      readonly result: TQueryRes;
    }
  | {
      readonly type: 'queryError';
      readonly sessionId: number;
      readonly requestId: number;
      readonly message: string;
    }
  | {
      readonly type: 'budgetWarning';
      readonly sessionId: number;
      readonly warning: DevBudgetWarning;
    }
  | {
      readonly type: 'error';
      readonly sessionId: number;
      readonly message: string;
      readonly syncTestRepro?: SyncTestReproBundle<TCmd>;
    };

export interface WorkerTransport<
  TWorldDelta,
  THud = undefined,
  TCmd extends BaseSimCommand = BaseSimCommand,
  TQueryRes = never,
> {
  postMessage(
    message: WorkerToHostMessage<TWorldDelta, THud, TCmd, TQueryRes>,
    transfer?: WorkerTransferableLike[],
  ): void;
}
