import type {
  DefaultDigestSlotLabel,
  RoomBugBundle,
  RoomCatchupBundle,
  ServerDesyncAlertPayload,
} from '../protocol/index.ts';
import type { ReplayCodec } from '../sim/replayCodec.ts';
import type { BaseSimCommand, BaseSimConfig, StateDigest } from '../sim/types.ts';
import type { RoomFetchFn } from './browserSocket.ts';
import type {
  ClientDiagnosticBugBundle,
  ExportedLockstepReplay,
  LockstepSimExportView,
  LockstepSimHost,
  VerifiedHashSample,
} from './types.ts';

export interface LockstepReplayExportContext<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TMatchStatus extends number = number,
> {
  readonly roomId: string | null;
  readonly host: Pick<LockstepSimHost<TConfig, TCmd>, 'exportState'>;
  readonly replayCodec: ReplayCodec<TConfig, TCmd> | undefined;
  readonly exportReplayFromLocalState:
    | ((exported: LockstepSimExportView<TCmd>) => Uint8Array)
    | undefined;
  readonly decodeTickCommands: (
    bytes: Uint8Array,
    tick: number,
    config: TConfig,
  ) => TCmd[];
  readonly fetchCatchupBundle: (
    roomId: string,
    ignoreSnapshots: boolean,
  ) => Promise<RoomCatchupBundle<TConfig, TCmd, TMatchStatus>>;
  readonly getLiveSession: () => {
    readonly simVersion: string;
    readonly seed: number;
    readonly config: TConfig;
    readonly branchId: number;
  };
}

export interface LockstepBugBundleExportContext<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TSlotLabel extends string = DefaultDigestSlotLabel,
> {
  readonly roomId: string | null;
  readonly baseOrigin: string;
  readonly fetchFn: RoomFetchFn;
  readonly sessionToken?: string | null | undefined;
  readonly host: Pick<LockstepSimHost<TConfig, TCmd>, 'exportState'>;
  readonly parseRoomBugBundle: (raw: unknown) => RoomBugBundle<TSlotLabel>;
  readonly getLiveDiagnostics: () => {
    readonly slot: number;
    readonly branchId: number;
    readonly appliedTick: number;
    readonly latestHashes: VerifiedHashSample | null;
    readonly desyncAlert: ServerDesyncAlertPayload<TSlotLabel> | null;
  };
  readonly nowIso?: () => string;
}

export async function buildFullReplay<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TMatchStatus extends number = number,
>(
  ctx: LockstepReplayExportContext<TConfig, TCmd, TMatchStatus>,
  explicitReplayCodec?: ReplayCodec<TConfig, TCmd>,
): Promise<ExportedLockstepReplay> {
  const activeRoomId = ctx.roomId;
  if (activeRoomId === null) {
    throw new Error('Not connected to a room');
  }
  const replayCodec = explicitReplayCodec ?? ctx.replayCodec;
  if (replayCodec === undefined) {
    throw new Error('No ReplayCodec configured on LockstepClient');
  }

  const exported = await ctx.host.exportState({ includeCommands: true });
  const finalTick = exported.tick >>> 0;
  const exportedBranch = exported.branchId >>> 0;
  const live = ctx.getLiveSession();
  if (exportedBranch !== live.branchId) {
    throw new Error(
      `Room branched during replay export (exported branch #${exportedBranch} vs active branch #${live.branchId}); retry export.`,
    );
  }

  if (exported.minReplayableTick === 0) {
    let bytes: Uint8Array;
    if (ctx.exportReplayFromLocalState !== undefined) {
      bytes = ctx.exportReplayFromLocalState(exported);
    } else {
      const localCommands = (exported.commands ?? []).filter((cmd) => {
        const t = cmd.tick >>> 0;
        return t >= 1 && t <= finalTick;
      });
      bytes = replayCodec.encode({
        simVersion: live.simVersion,
        seed: live.seed >>> 0,
        config: live.config,
        branchId: exportedBranch,
        finalTick,
        claimedRootHash: exported.hashes.root,
        commands: localCommands,
      });
    }
    return {
      bytes,
      seed: live.seed >>> 0,
      tick: finalTick,
      branchId: exportedBranch,
      usedCatchupHistory: false,
    };
  }

  const bundle = await ctx.fetchCatchupBundle(activeRoomId, true);
  const bundleBranch = bundle.branchId >>> 0;
  if (bundleBranch !== exportedBranch) {
    throw new Error(
      `Room branched during replay export (local branch #${exportedBranch} vs server branch #${bundleBranch}); retry export.`,
    );
  }
  if ((bundle.currentTick >>> 0) < finalTick) {
    throw new Error(
      `Server command history (tick ${bundle.currentTick}) is behind local replay tick (${finalTick}); retry export.`,
    );
  }

  const commands: TCmd[] = [];
  for (let i = 0; i < bundle.tickCommands.length; i++) {
    const row = bundle.tickCommands[i];
    if (row === undefined) continue;
    const tick = row.tick >>> 0;
    if (tick < 1 || tick > finalTick) {
      continue;
    }
    const tickCmds = ctx.decodeTickCommands(row.commandsBlob, tick, bundle.config);
    for (let j = 0; j < tickCmds.length; j++) {
      const cmd = tickCmds[j];
      if (cmd !== undefined) {
        commands.push(cmd);
      }
    }
  }

  const bytes = replayCodec.encode({
    simVersion: bundle.simVersion,
    seed: bundle.seed,
    config: bundle.config,
    branchId: exportedBranch,
    finalTick,
    claimedRootHash: exported.hashes.root,
    commands,
  });

  return {
    bytes,
    seed: bundle.seed >>> 0,
    tick: finalTick,
    branchId: exportedBranch,
    usedCatchupHistory: true,
  };
}

export interface FrozenDesyncBugBundleCaptureContext<
  TSlotLabel extends string = DefaultDigestSlotLabel,
> {
  readonly roomId: string;
  readonly baseOrigin: string;
  readonly fetchFn: RoomFetchFn;
  readonly sessionToken?: string | null | undefined;
  readonly parseRoomBugBundle: (raw: unknown) => RoomBugBundle<TSlotLabel>;
  readonly capturedSlot: number;
  readonly capturedTick: number;
  readonly capturedBranchId: number;
  readonly capturedHashes: StateDigest | null;
  readonly desyncAlert: ServerDesyncAlertPayload<TSlotLabel>;
  readonly nowIso?: () => string;
}

function fetchRoomBugBundleResponse(
  fetchFn: RoomFetchFn,
  url: string,
  sessionToken: string | null | undefined,
): Promise<Response> {
  if (
    sessionToken !== undefined &&
    sessionToken !== null &&
    sessionToken.length > 0
  ) {
    return fetchFn(url, {
      headers: { Authorization: `Bearer ${sessionToken}` },
    });
  }
  return fetchFn(url);
}

export async function captureFrozenDesyncBugBundle<
  TSlotLabel extends string = DefaultDigestSlotLabel,
>(
  ctx: FrozenDesyncBugBundleCaptureContext<TSlotLabel>,
): Promise<ClientDiagnosticBugBundle<TSlotLabel>> {
  const res = await fetchRoomBugBundleResponse(
    ctx.fetchFn,
    `${ctx.baseOrigin}/api/rooms/${encodeURIComponent(ctx.roomId)}/bug-bundle`,
    ctx.sessionToken,
  );
  if (!res.ok) {
    throw new Error(`Failed to fetch room bug bundle (${res.status})`);
  }
  const serverBundle = ctx.parseRoomBugBundle(await res.json());
  const nowIso = ctx.nowIso ?? (() => new Date().toISOString());
  return {
    exportedAtIso: nowIso(),
    clientSlot: ctx.capturedSlot,
    clientTick: ctx.capturedTick,
    clientBranchId: ctx.capturedBranchId,
    clientHashes: ctx.capturedHashes,
    desyncSubsystem:
      ctx.desyncAlert.subsystem ?? serverBundle.desync?.subsystem ?? null,
    serverBundle,
  };
}

export async function buildDesyncBugBundle<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TSlotLabel extends string = DefaultDigestSlotLabel,
>(
  ctx: LockstepBugBundleExportContext<TConfig, TCmd, TSlotLabel>,
): Promise<ClientDiagnosticBugBundle<TSlotLabel>> {
  if (ctx.roomId === null) {
    throw new Error('Not connected to a room');
  }
  const res = await fetchRoomBugBundleResponse(
    ctx.fetchFn,
    `${ctx.baseOrigin}/api/rooms/${encodeURIComponent(ctx.roomId)}/bug-bundle`,
    ctx.sessionToken,
  );
  if (!res.ok) {
    throw new Error(`Failed to fetch room bug bundle (${res.status})`);
  }
  const serverBundle = ctx.parseRoomBugBundle(await res.json());

  const live = ctx.getLiveDiagnostics();
  const sample = live.latestHashes;
  let localHashes =
    sample !== null && sample.branchId === live.branchId ? sample.hashes : null;
  let localTick =
    sample !== null && sample.branchId === live.branchId
      ? sample.tick
      : live.appliedTick;
  let localBranch = live.branchId;
  try {
    const exported = await ctx.host.exportState();
    localHashes = exported.hashes;
    localTick = exported.tick;
    localBranch = exported.branchId;
  } catch {
    // Fall back to latest observed frame telemetry if Worker is mid-reset
  }

  const nowIso = ctx.nowIso ?? (() => new Date().toISOString());
  const finalLive = ctx.getLiveDiagnostics();
  return {
    exportedAtIso: nowIso(),
    clientSlot: finalLive.slot,
    clientTick: localTick,
    clientBranchId: localBranch,
    clientHashes: localHashes,
    desyncSubsystem:
      finalLive.desyncAlert?.subsystem ?? serverBundle.desync?.subsystem ?? null,
    serverBundle,
  };
}
