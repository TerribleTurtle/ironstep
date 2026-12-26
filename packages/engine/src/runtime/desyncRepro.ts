import {
  cloneStateDigest,
  digestsEqual,
  firstDivergingDigestSlot,
} from '../sim/hash.ts';
import type { CommandPayloadComparator } from '../sim/inputPredictor.ts';
import { sortCommandsIfNeeded } from '../sim/replayCodec.ts';
import { Timeline } from '../sim/timeline.ts';
import type {
  BaseSimCommand,
  BaseSimConfig,
  RollbackSyncTestConfig,
  SimModule,
  StateDigest,
  StateDigestSlotIndex,
  SyncTestReproBundle,
} from '../sim/types.ts';
import { DirectSimHost } from './directSimHost.ts';
import { RollbackDriver, SyncTestMismatchError } from './rollbackDriver.ts';
import { bytesToLowerHex } from './runtimeHex.ts';
import type { RemoteTickEntry } from './workerProtocol.ts';

const DEFAULT_SLOT_LABELS: readonly [string, string, string, string, string] = [
  'slot0',
  'slot1',
  'slot2',
  'slot3',
  'slot4',
];
const EVEN_HEX_RE = /^(?:[0-9a-f]{2})*$/;
const EMPTY_COMMANDS: readonly never[] = Object.freeze([]);

function hexToBytes(hex: string, label: string): Uint8Array {
  const normalized = hex.trim().toLowerCase();
  if (!EVEN_HEX_RE.test(normalized)) {
    throw new RangeError(`Invalid hex string for ${label}`);
  }
  const out = new Uint8Array(normalized.length >>> 1);
  for (let i = 0; i < out.byteLength; i += 1) {
    out[i] = Number.parseInt(normalized.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function formatHexU32(value: number): string {
  return `0x${(value >>> 0).toString(16).padStart(8, '0')}`;
}

function resolveSubsystemLabel<TSlotLabel extends string>(
  slot: StateDigestSlotIndex | 'root' | null,
  slotLabels: readonly [TSlotLabel, TSlotLabel, TSlotLabel, TSlotLabel, TSlotLabel] | undefined,
): TSlotLabel | 'root' | null {
  if (slot === null) return null;
  if (slot === 'root') return 'root';
  if (slotLabels !== undefined) {
    return slotLabels[slot];
  }
  // Fallback when caller does not specify custom slot labels
  return null;
}

function formatSlotName(
  slot: StateDigestSlotIndex | 'root' | null,
  slotLabels: readonly [string, string, string, string, string] | undefined,
): string {
  if (slot === null) return 'none';
  if (slot === 'root') return 'root';
  const labels = slotLabels ?? DEFAULT_SLOT_LABELS;
  return labels[slot];
}

function byteArraysEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Structural subset of `RoomDesyncRecord` keeping `@terribleturtles/ironstep/runtime`
 * decoupled from `/protocol` and `/net` while accepting real `RoomBugBundle` payloads directly.
 */
export interface ReplayableDesyncRecord<TSlotLabel extends string = string> {
  readonly branchId: number;
  readonly tick: number;
  readonly slotA: number;
  readonly slotB: number;
  readonly subsystem: TSlotLabel | 'root';
  readonly hashesA: StateDigest;
  readonly hashesB: StateDigest;
}

/**
 * Structural subset of `RoomBugBundle` accepted directly by `replayBugBundle()`.
 */
export interface ReplayableRoomBugBundle<TSlotLabel extends string = string> {
  readonly roomId: string;
  readonly simVersion: string;
  readonly seed: number;
  readonly configHex: string;
  readonly branchId: number;
  readonly currentTick: number;
  readonly replayStreamHex: string;
  readonly desync: ReplayableDesyncRecord<TSlotLabel> | null;
}

/**
 * Structural subset of `ClientDiagnosticBugBundle` accepted directly by `replayBugBundle()`.
 */
export interface ReplayableClientDiagnosticBugBundle<
  TSlotLabel extends string = string,
> {
  readonly exportedAtIso: string;
  readonly clientSlot: number;
  readonly clientTick: number;
  readonly clientBranchId: number;
  readonly clientHashes: StateDigest | null;
  readonly desyncSubsystem: TSlotLabel | 'root' | null;
  readonly serverBundle: ReplayableRoomBugBundle<TSlotLabel>;
}

export type ReplayableBugBundleInput<TSlotLabel extends string = string> =
  | ReplayableRoomBugBundle<TSlotLabel>
  | ReplayableClientDiagnosticBugBundle<TSlotLabel>;

/**
 * Self-contained local reproduction bundle (e.g. from bot sweeps or solo playtests)
 * that is structurally compatible with `replayBugBundle()`.
 */
export interface LocalReproBundle extends ReplayableRoomBugBundle<string> {
  readonly kind: 'ironstep.localRepro';
  readonly version: 1;
  readonly hashes: StateDigest;
  readonly safeSpots: readonly never[];
  readonly label?: string;
  readonly metadata?: Readonly<Record<string, string | number | boolean>>;
}

export interface CreateLocalReproBundleOptions<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
> {
  readonly simVersion: string;
  readonly seed: number;
  readonly config: TConfig;
  readonly currentTick: number;
  readonly commands: readonly TCmd[];
  readonly hashes: StateDigest;
  readonly encodeConfig: (config: TConfig) => Uint8Array;
  readonly encodeReplayCommandStream: (
    commands: readonly TCmd[],
    config: TConfig,
  ) => Uint8Array;
  readonly roomId?: string;
  readonly branchId?: number;
  readonly label?: string;
  readonly metadata?: Readonly<Record<string, string | number | boolean>>;
}

/**
 * Build a `replayBugBundle()`-compatible local JSON reproduction bundle from a headless
 * run or bot sweep (zero server required).
 */
export function createLocalReproBundle<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
>(options: CreateLocalReproBundleOptions<TConfig, TCmd>): LocalReproBundle {
  const configBytes = options.encodeConfig(options.config);
  const streamBytes = options.encodeReplayCommandStream(
    options.commands,
    options.config,
  );
  return {
    kind: 'ironstep.localRepro',
    version: 1,
    roomId: options.roomId ?? 'local-repro',
    simVersion: options.simVersion,
    seed: options.seed >>> 0,
    configHex: bytesToLowerHex(configBytes),
    branchId: (options.branchId ?? 0) >>> 0,
    currentTick: options.currentTick >>> 0,
    replayStreamHex: bytesToLowerHex(streamBytes),
    desync: null,
    safeSpots: [],
    hashes: cloneStateDigest(options.hashes),
    ...(options.label !== undefined ? { label: options.label } : {}),
    ...(options.metadata !== undefined ? { metadata: options.metadata } : {}),
  };
}

export interface ReplayBugBundleOptions<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TWorldDelta = unknown,
  THud = undefined,
  TSlotLabel extends string = string,
  TQueryReq = never,
  TQueryRes = never,
> {
  /** Either a server `RoomBugBundle` (or `LocalReproBundle`) or a `ClientDiagnosticBugBundle`. */
  readonly bundle: ReplayableBugBundleInput<TSlotLabel>;
  /** Factory returning a fresh `SimModule` instance driven through `DirectSimHost`. */
  readonly createSim: () => SimModule<
    TConfig,
    TCmd,
    TWorldDelta,
    THud,
    TQueryReq,
    TQueryRes
  >;
  /** Binary config decoder matching `bundle.configHex`. */
  readonly decodeConfig: (bytes: Uint8Array) => TConfig;
  /** Binary command-stream decoder matching `bundle.replayStreamHex`. */
  readonly decodeReplayCommandStream: (
    bytes: Uint8Array,
    config: TConfig,
  ) => readonly TCmd[];
  /** Optional 5-slot subsystem labels (`['slot0'..'slot4']` fallback). */
  readonly digestSlotLabels?: readonly [
    TSlotLabel,
    TSlotLabel,
    TSlotLabel,
    TSlotLabel,
    TSlotLabel,
  ];
  /** Optional tick limit override (defaults to covering `currentTick`, `desync.tick`, and `clientTick`). */
  readonly targetTick?: number;
  /** Optional snapshot interval for the headless `DirectSimHost` (defaults to `40`). */
  readonly snapshotIntervalTicks?: number;
}

export interface ReplayDesyncComparison<TSlotLabel extends string = string> {
  readonly tick: number;
  readonly slotA: number;
  readonly slotB: number;
  readonly recordedSubsystem: TSlotLabel | 'root';
  readonly replayedHashes: StateDigest;
  readonly slotAMatches: boolean;
  readonly slotBMatches: boolean;
  readonly slotADivergingSlot: StateDigestSlotIndex | 'root' | null;
  readonly slotADivergingSubsystem: TSlotLabel | 'root' | null;
  readonly slotBDivergingSlot: StateDigestSlotIndex | 'root' | null;
  readonly slotBDivergingSubsystem: TSlotLabel | 'root' | null;
}

export interface ReplayClientComparison<TSlotLabel extends string = string> {
  readonly slot: number;
  readonly tick: number;
  readonly branchId: number;
  readonly replayedHashes: StateDigest;
  readonly clientHashes: StateDigest;
  readonly matches: boolean;
  readonly divergingSlot: StateDigestSlotIndex | 'root' | null;
  readonly divergingSubsystem: TSlotLabel | 'root' | null;
}

export type ReplayBugBundleVerdict =
  | 'clean'
  | 'slotA_drifted'
  | 'slotB_drifted'
  | 'both_drifted'
  | 'client_drifted'
  | 'no_reference_hashes';

export interface ReplayBugBundleResult<
  TConfig extends BaseSimConfig,
  TSlotLabel extends string = string,
> {
  readonly roomId: string;
  readonly simVersion: string;
  readonly seed: number;
  readonly branchId: number;
  readonly replayedTick: number;
  readonly commandCount: number;
  readonly config: TConfig;
  readonly finalHashes: StateDigest;
  readonly desyncComparison: ReplayDesyncComparison<TSlotLabel> | null;
  readonly clientComparison: ReplayClientComparison<TSlotLabel> | null;
  readonly driftedSlots: readonly number[];
  readonly driftedSubsystem: TSlotLabel | 'root' | null;
  readonly verdict: ReplayBugBundleVerdict;
  readonly hasDrift: boolean;
  readonly summary: string;
}

function isClientDiagnosticBundle<TSlotLabel extends string>(
  input: ReplayableBugBundleInput<TSlotLabel>,
): input is ReplayableClientDiagnosticBugBundle<TSlotLabel> {
  return 'serverBundle' in input;
}

function groupCommandsByTick<TCmd extends BaseSimCommand>(
  commands: readonly TCmd[],
  maxTick: number,
): Map<number, readonly TCmd[]> {
  const buckets = new Map<number, TCmd[]>();
  for (let i = 0; i < commands.length; i += 1) {
    const cmd = commands[i];
    if (cmd === undefined) continue;
    const t = cmd.tick >>> 0;
    if (t < 1 || t > maxTick) continue;
    let list = buckets.get(t);
    if (list === undefined) {
      list = [];
      buckets.set(t, list);
    }
    list.push(cmd);
  }
  const sorted = new Map<number, readonly TCmd[]>();
  for (const [tick, list] of buckets) {
    sorted.set(tick, sortCommandsIfNeeded(list));
  }
  return sorted;
}

/**
 * Headlessly replay a `RoomBugBundle` or `ClientDiagnosticBugBundle` through `DirectSimHost`
 * using `seed + configHex + replayStreamHex`, comparing canonical `StateDigest` hashes against
 * recorded peer/client digests to pinpoint which peer and subsystem drifted.
 */
export function replayBugBundle<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TWorldDelta = unknown,
  THud = undefined,
  TSlotLabel extends string = string,
  TQueryReq = never,
  TQueryRes = never,
>(
  options: ReplayBugBundleOptions<
    TConfig,
    TCmd,
    TWorldDelta,
    THud,
    TSlotLabel,
    TQueryReq,
    TQueryRes
  >,
): ReplayBugBundleResult<TConfig, TSlotLabel> {
  let clientBundle: ReplayableClientDiagnosticBugBundle<TSlotLabel> | null;
  let serverBundle: ReplayableRoomBugBundle<TSlotLabel>;
  if (isClientDiagnosticBundle(options.bundle)) {
    clientBundle = options.bundle;
    serverBundle = options.bundle.serverBundle;
  } else {
    clientBundle = null;
    serverBundle = options.bundle;
  }

  const seed = serverBundle.seed >>> 0;
  const branchId = serverBundle.branchId >>> 0;
  const configBytes = hexToBytes(serverBundle.configHex, 'bundle.configHex');
  const config = options.decodeConfig(configBytes);
  const streamBytes = hexToBytes(
    serverBundle.replayStreamHex,
    'bundle.replayStreamHex',
  );
  const decodedCommands =
    streamBytes.byteLength > 0
      ? options.decodeReplayCommandStream(streamBytes, config)
      : EMPTY_COMMANDS;

  const desyncRecord =
    serverBundle.desync !== null &&
    (serverBundle.desync.branchId >>> 0) === branchId
      ? serverBundle.desync
      : null;
  const desyncTick = desyncRecord !== null ? desyncRecord.tick >>> 0 : null;

  const comparableClient =
    clientBundle !== null &&
    clientBundle.clientHashes !== null &&
    (clientBundle.clientBranchId >>> 0) === branchId
      ? {
          slot: clientBundle.clientSlot,
          tick: clientBundle.clientTick >>> 0,
          branchId: clientBundle.clientBranchId >>> 0,
          hashes: clientBundle.clientHashes,
        }
      : null;

  const rawTargetTick =
    options.targetTick !== undefined
      ? options.targetTick
      : Math.max(
          serverBundle.currentTick >>> 0,
          desyncTick ?? 0,
          comparableClient !== null ? comparableClient.tick : 0,
        );
  if (!Number.isInteger(rawTargetTick) || rawTargetTick < 0 || rawTargetTick > 0xffffffff) {
    throw new RangeError(`replayBugBundle invalid targetTick: ${rawTargetTick}`);
  }
  const finalTick = rawTargetTick >>> 0;

  const commandsByTick = groupCommandsByTick(decodedCommands, finalTick);
  const commandTicks = Array.from(commandsByTick.keys()).sort((a, b) => a - b);

  const checkpointSet = new Set<number>([finalTick]);
  if (desyncTick !== null && desyncTick <= finalTick) {
    checkpointSet.add(desyncTick);
  }
  if (comparableClient !== null && comparableClient.tick <= finalTick) {
    checkpointSet.add(comparableClient.tick);
  }
  const checkpoints = Array.from(checkpointSet).sort((a, b) => a - b);

  let runtimeError: string | null = null;
  const sim = options.createSim();
  const host = new DirectSimHost(sim, {
    ...(config.tickHz !== undefined ? { tickHz: config.tickHz } : {}),
    ...(options.snapshotIntervalTicks !== undefined
      ? { snapshotIntervalTicks: options.snapshotIntervalTicks }
      : {}),
    onError: (message) => {
      if (runtimeError === null) {
        runtimeError = message;
      }
    },
  });

  const checkpointHashes = new Map<number, StateDigest>();
  try {
    host.init(seed, config, { clockMode: 'remote', paused: false });
    if (runtimeError !== null) {
      throw new Error(`replayBugBundle failed during init: ${runtimeError}`);
    }
    if (branchId > 0) {
      host.pushRemoteBranch(branchId, 0, false);
      if (runtimeError !== null) {
        throw new Error(`replayBugBundle failed during branch setup: ${runtimeError}`);
      }
    }

    const tickZeroFrame = host.getFrontFrame();
    if (tickZeroFrame === null) {
      throw new Error('replayBugBundle failed: DirectSimHost did not emit tick-0 frame');
    }
    checkpointHashes.set(0, cloneStateDigest(tickZeroFrame.meta.hashes));

    let prevTick = 0;
    let cmdCursor = 0;
    for (let i = 0; i < checkpoints.length; i += 1) {
      const cpTick = checkpoints[i];
      if (cpTick === undefined || cpTick <= prevTick) continue;

      const entries: RemoteTickEntry<TCmd>[] = [];
      while (cmdCursor < commandTicks.length) {
        const t = commandTicks[cmdCursor];
        if (t === undefined || t > cpTick) break;
        if (t > prevTick) {
          entries.push({
            tick: t,
            commands: commandsByTick.get(t) ?? EMPTY_COMMANDS,
          });
        }
        cmdCursor += 1;
      }

      const lastEntry = entries[entries.length - 1];
      if (lastEntry === undefined || lastEntry.tick < cpTick) {
        entries.push({ tick: cpTick, commands: EMPTY_COMMANDS });
      }

      host.pushRemoteCatchup(branchId, entries);
      if (runtimeError !== null) {
        throw new Error(
          `replayBugBundle failed while replaying tick ${cpTick}: ${runtimeError}`,
        );
      }
      const frame = host.getFrontFrame();
      if (frame === null) {
        throw new Error(
          `replayBugBundle failed: DirectSimHost missing frame at tick ${cpTick}`,
        );
      }
      checkpointHashes.set(cpTick, cloneStateDigest(frame.meta.hashes));
      prevTick = cpTick;
    }
  } finally {
    host.dispose();
  }

  const finalHashes = checkpointHashes.get(finalTick);
  if (finalHashes === undefined) {
    throw new Error(`replayBugBundle missing final hashes at tick ${finalTick}`);
  }

  let desyncComparison: ReplayDesyncComparison<TSlotLabel> | null = null;
  if (desyncRecord !== null && desyncTick !== null) {
    const refAtDesync = checkpointHashes.get(desyncTick);
    if (refAtDesync !== undefined) {
      const slotAMatches = digestsEqual(refAtDesync, desyncRecord.hashesA);
      const slotBMatches = digestsEqual(refAtDesync, desyncRecord.hashesB);
      const slotADivergingSlot = firstDivergingDigestSlot(
        refAtDesync,
        desyncRecord.hashesA,
      );
      const slotBDivergingSlot = firstDivergingDigestSlot(
        refAtDesync,
        desyncRecord.hashesB,
      );
      desyncComparison = {
        tick: desyncTick,
        slotA: desyncRecord.slotA,
        slotB: desyncRecord.slotB,
        recordedSubsystem: desyncRecord.subsystem,
        replayedHashes: refAtDesync,
        slotAMatches,
        slotBMatches,
        slotADivergingSlot,
        slotADivergingSubsystem: resolveSubsystemLabel(
          slotADivergingSlot,
          options.digestSlotLabels,
        ),
        slotBDivergingSlot,
        slotBDivergingSubsystem: resolveSubsystemLabel(
          slotBDivergingSlot,
          options.digestSlotLabels,
        ),
      };
    }
  }

  let clientComparison: ReplayClientComparison<TSlotLabel> | null = null;
  if (comparableClient !== null) {
    const refAtClient = checkpointHashes.get(comparableClient.tick);
    if (refAtClient !== undefined) {
      const matches = digestsEqual(refAtClient, comparableClient.hashes);
      const divergingSlot = firstDivergingDigestSlot(
        refAtClient,
        comparableClient.hashes,
      );
      clientComparison = {
        slot: comparableClient.slot,
        tick: comparableClient.tick,
        branchId: comparableClient.branchId,
        replayedHashes: refAtClient,
        clientHashes: cloneStateDigest(comparableClient.hashes),
        matches,
        divergingSlot,
        divergingSubsystem: resolveSubsystemLabel(
          divergingSlot,
          options.digestSlotLabels,
        ),
      };
    }
  }

  const driftedSlots: number[] = [];
  let verdict: ReplayBugBundleVerdict = 'no_reference_hashes';
  let driftedSubsystem: TSlotLabel | 'root' | null = null;

  if (desyncComparison !== null) {
    if (!desyncComparison.slotAMatches && !desyncComparison.slotBMatches) {
      verdict = 'both_drifted';
      driftedSlots.push(desyncComparison.slotA, desyncComparison.slotB);
      driftedSubsystem =
        desyncComparison.slotADivergingSubsystem ??
        desyncComparison.slotBDivergingSubsystem ??
        desyncComparison.recordedSubsystem;
    } else if (!desyncComparison.slotAMatches) {
      verdict = 'slotA_drifted';
      driftedSlots.push(desyncComparison.slotA);
      driftedSubsystem =
        desyncComparison.slotADivergingSubsystem ??
        desyncComparison.recordedSubsystem;
    } else if (!desyncComparison.slotBMatches) {
      verdict = 'slotB_drifted';
      driftedSlots.push(desyncComparison.slotB);
      driftedSubsystem =
        desyncComparison.slotBDivergingSubsystem ??
        desyncComparison.recordedSubsystem;
    } else {
      verdict = 'clean';
    }
  }

  if (clientComparison !== null) {
    if (!clientComparison.matches) {
      if (!driftedSlots.includes(clientComparison.slot)) {
        driftedSlots.push(clientComparison.slot);
      }
      if (driftedSubsystem === null) {
        driftedSubsystem = clientComparison.divergingSubsystem;
      }
      if (verdict === 'no_reference_hashes' || verdict === 'clean') {
        verdict = 'client_drifted';
      }
    } else if (verdict === 'no_reference_hashes') {
      verdict = 'clean';
    }
  }

  const hasDrift =
    verdict !== 'clean' && verdict !== 'no_reference_hashes';

  const summary = buildReplaySummary(
    serverBundle.roomId,
    finalTick,
    verdict,
    desyncComparison,
    clientComparison,
    options.digestSlotLabels,
  );

  let commandCount = 0;
  for (const list of commandsByTick.values()) {
    commandCount += list.length;
  }

  return {
    roomId: serverBundle.roomId,
    simVersion: serverBundle.simVersion,
    seed,
    branchId,
    replayedTick: finalTick,
    commandCount,
    config,
    finalHashes,
    desyncComparison,
    clientComparison,
    driftedSlots,
    driftedSubsystem,
    verdict,
    hasDrift,
    summary,
  };
}

function buildReplaySummary<TSlotLabel extends string>(
  roomId: string,
  replayedTick: number,
  verdict: ReplayBugBundleVerdict,
  desyncComparison: ReplayDesyncComparison<TSlotLabel> | null,
  clientComparison: ReplayClientComparison<TSlotLabel> | null,
  slotLabels: readonly [string, string, string, string, string] | undefined,
): string {
  if (verdict === 'no_reference_hashes') {
    return `Replayed room "${roomId}" to tick ${replayedTick} (no recorded peer or client hashes to compare).`;
  }
  if (verdict === 'clean') {
    return `Replayed room "${roomId}" to tick ${replayedTick}: all recorded digests match canonical simulation.`;
  }
  if (verdict === 'slotA_drifted' && desyncComparison !== null) {
    const sub =
      desyncComparison.slotADivergingSubsystem ??
      formatSlotName(desyncComparison.slotADivergingSlot, slotLabels);
    return `Peer slot #${desyncComparison.slotA} drifted at tick ${desyncComparison.tick} in subsystem "${sub}" (slot #${desyncComparison.slotB} matched canonical replay).`;
  }
  if (verdict === 'slotB_drifted' && desyncComparison !== null) {
    const sub =
      desyncComparison.slotBDivergingSubsystem ??
      formatSlotName(desyncComparison.slotBDivergingSlot, slotLabels);
    return `Peer slot #${desyncComparison.slotB} drifted at tick ${desyncComparison.tick} in subsystem "${sub}" (slot #${desyncComparison.slotA} matched canonical replay).`;
  }
  if (verdict === 'both_drifted' && desyncComparison !== null) {
    const subA =
      desyncComparison.slotADivergingSubsystem ??
      formatSlotName(desyncComparison.slotADivergingSlot, slotLabels);
    const subB =
      desyncComparison.slotBDivergingSubsystem ??
      formatSlotName(desyncComparison.slotBDivergingSlot, slotLabels);
    return `Both slot #${desyncComparison.slotA} (${subA}) and slot #${desyncComparison.slotB} (${subB}) differed from canonical replay at tick ${desyncComparison.tick}.`;
  }
  if (clientComparison !== null) {
    const sub =
      clientComparison.divergingSubsystem ??
      formatSlotName(clientComparison.divergingSlot, slotLabels);
    return `Client slot #${clientComparison.slot} drifted at tick ${clientComparison.tick} in subsystem "${sub}".`;
  }
  return `Drift detected while replaying room "${roomId}" at tick ${replayedTick}.`;
}

export type DeterminismCheckPhase =
  | 'replay_twice'
  | 'snapshot_restore'
  | 'snapshot_continuation'
  | 'serialize_into_parity'
  | 'deserialize_in_place_restore'
  | 'deserialize_in_place_continuation'
  | 'sync_test'
  | 'sync_test_final';

export interface DeterminismCheckFailure {
  readonly phase: DeterminismCheckPhase;
  readonly tick: number;
  readonly message: string;
  readonly expectedHashes?: StateDigest;
  readonly actualHashes?: StateDigest;
  readonly divergingSlot?: StateDigestSlotIndex | 'root' | null;
  readonly divergingSubsystem?: string | null;
}

export interface DeterminismCheckOptions<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TWorldDelta = unknown,
  THud = undefined,
  TQueryReq = never,
  TQueryRes = never,
> {
  /** Factory returning a fresh `SimModule` instance. */
  readonly createSim: () => SimModule<
    TConfig,
    TCmd,
    TWorldDelta,
    THud,
    TQueryReq,
    TQueryRes
  >;
  /** Initial PRNG seed (`u32`). */
  readonly seed: number;
  /** Simulation configuration. */
  readonly config: TConfig;
  /** Number of ticks to simulate (`>= 1`). */
  readonly totalTicks: number;
  /**
   * Deterministic command schedule: either a flat command list (grouped by `cmd.tick`)
   * or a callback `(tick: number) => readonly TCmd[]` queried for ticks `1..totalTicks`.
   */
  readonly commands?: readonly TCmd[] | ((tick: number) => readonly TCmd[]);
  /**
   * Checkpoint ticks (`1..totalTicks`) at which to assert `serialize`/`deserialize`
   * (plus `serializeInto`/`deserializeInPlace` when implemented) round-trip parity.
   * Defaults to `[Math.max(1, Math.floor(totalTicks / 2))]`.
   */
  readonly snapshotTicks?: readonly number[];
  /** Optional Fixed or Chaos rollback Sync-Test config verified via `RollbackDriver`. */
  readonly syncTest?: RollbackSyncTestConfig;
  /** Optional command payload comparator forwarded to `RollbackDriver` during Sync-Test. */
  readonly commandComparator?: CommandPayloadComparator<TCmd>;
  /** Optional config encoder used to populate `configHex` if Sync-Test emits a repro bundle. */
  readonly encodeConfig?: (config: TConfig) => Uint8Array;
  /** Optional command-stream encoder used to populate `replayStreamHex` if Sync-Test emits a repro bundle. */
  readonly encodeReplayCommandStream?: (
    commands: readonly TCmd[],
    config: TConfig,
  ) => Uint8Array;
  /** Optional 5-slot subsystem names for clearer failure reports. */
  readonly digestSlotLabels?: readonly [string, string, string, string, string];
  /** Throw `DeterminismCheckError` when any check fails (defaults to `true`). */
  readonly throwOnFailure?: boolean;
}

export interface DeterminismCheckSnapshotBytes {
  /** Smallest raw `serialize()` byte length observed across checked snapshots (including `totalTicks`). */
  readonly min: number;
  /** Largest raw `serialize()` byte length observed across checked snapshots (including `totalTicks`). */
  readonly max: number;
  /** Raw `serialize()` byte length captured at `totalTicks`. */
  readonly final: number;
}

export interface DeterminismCheckResult<
  TCmd extends BaseSimCommand = BaseSimCommand,
> {
  readonly ok: boolean;
  readonly seed: number;
  readonly totalTicks: number;
  readonly finalHashes: StateDigest;
  readonly snapshotTicksChecked: readonly number[];
  readonly snapshotBytes: DeterminismCheckSnapshotBytes;
  readonly checkedInPlaceRoundTrip: boolean;
  readonly syncTestChecks: number;
  readonly failures: readonly DeterminismCheckFailure[];
  readonly syncTestReproBundle: SyncTestReproBundle<TCmd> | null;
}

export class DeterminismCheckError<
  TCmd extends BaseSimCommand = BaseSimCommand,
> extends Error {
  public readonly result: DeterminismCheckResult<TCmd>;

  public constructor(message: string, result: DeterminismCheckResult<TCmd>) {
    super(message);
    this.name = 'DeterminismCheckError';
    this.result = result;
  }
}

function normalizeSnapshotTicks(
  rawTicks: readonly number[] | undefined,
  totalTicks: number,
): number[] {
  if (rawTicks === undefined) {
    return [Math.max(1, Math.floor(totalTicks / 2))];
  }
  const unique = new Set<number>();
  for (let i = 0; i < rawTicks.length; i += 1) {
    const tick = rawTicks[i];
    if (tick === undefined || !Number.isInteger(tick) || tick < 1 || tick > totalTicks) {
      throw new RangeError(
        `runDeterminismCheck snapshotTick (${String(tick)}) must be an integer in [1, ${totalTicks}]`,
      );
    }
    unique.add(tick);
  }
  return Array.from(unique).sort((a, b) => a - b);
}

function materializeCommandSchedule<TCmd extends BaseSimCommand>(
  input: readonly TCmd[] | ((tick: number) => readonly TCmd[]) | undefined,
  totalTicks: number,
): Map<number, readonly TCmd[]> {
  if (input === undefined) {
    return new Map<number, readonly TCmd[]>();
  }
  if (typeof input === 'function') {
    const byTick = new Map<number, readonly TCmd[]>();
    for (let t = 1; t <= totalTicks; t += 1) {
      const list = input(t);
      if (list.length > 0) {
        byTick.set(t, sortCommandsIfNeeded(list));
      }
    }
    return byTick;
  }
  return groupCommandsByTick(input, totalTicks);
}

/**
 * One-call determinism gate verifying:
 * 1. Replay-twice bit-exact `StateDigest` equality across `0..totalTicks`
 * 2. `serialize()` -> fresh `deserialize()` round-trip & post-restore continuation parity
 * 3. Zero-GC `serializeInto()` / `deserializeInPlace()` byte & hash parity whenever implemented
 * 4. Optional Fixed / Chaos nested-rollback Sync-Test parity via `RollbackDriver`
 */
export function runDeterminismCheck<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TWorldDelta = unknown,
  THud = undefined,
  TQueryReq = never,
  TQueryRes = never,
>(
  options: DeterminismCheckOptions<
    TConfig,
    TCmd,
    TWorldDelta,
    THud,
    TQueryReq,
    TQueryRes
  >,
): DeterminismCheckResult<TCmd> {
  if (!Number.isInteger(options.totalTicks) || options.totalTicks < 1) {
    throw new RangeError(
      `runDeterminismCheck totalTicks must be an integer >= 1, got ${options.totalTicks}`,
    );
  }
  const seed = options.seed >>> 0;
  const totalTicks = options.totalTicks;
  const snapshotTicks = normalizeSnapshotTicks(options.snapshotTicks, totalTicks);
  const snapshotTickSet = new Set<number>(snapshotTicks);
  const schedule = materializeCommandSchedule(options.commands, totalTicks);
  const failures: DeterminismCheckFailure[] = [];

  const getCommands = (tick: number): readonly TCmd[] =>
    schedule.get(tick) ?? EMPTY_COMMANDS;

  const compareDigest = (
    phase: DeterminismCheckPhase,
    tick: number,
    expected: StateDigest,
    actual: StateDigest,
  ): boolean => {
    if (digestsEqual(expected, actual)) {
      return true;
    }
    const slot = firstDivergingDigestSlot(expected, actual);
    const subsystem = formatSlotName(slot, options.digestSlotLabels);
    failures.push({
      phase,
      tick,
      expectedHashes: cloneStateDigest(expected),
      actualHashes: cloneStateDigest(actual),
      divergingSlot: slot,
      divergingSubsystem: subsystem,
      message: `Determinism failure in ${phase} at tick ${tick} (slot=${subsystem}): expected root ${formatHexU32(expected.root)}, got ${formatHexU32(actual.root)}`,
    });
    return false;
  };

  // 1. Reference uninterrupted run: 0 -> totalTicks
  const refHashesByTick = new Map<number, StateDigest>();
  const refSim = options.createSim();
  refSim.init(seed, options.config);
  refHashesByTick.set(0, cloneStateDigest(refSim.hash()));
  for (let t = 1; t <= totalTicks; t += 1) {
    refSim.step(t, getCommands(t));
    if (snapshotTickSet.has(t) || t === totalTicks) {
      refHashesByTick.set(t, cloneStateDigest(refSim.hash()));
    }
  }
  const refFinalHashes = refHashesByTick.get(totalTicks);
  if (refFinalHashes === undefined) {
    throw new Error('runDeterminismCheck failed to capture reference final digest');
  }
  const refFinalSnapshotBytes = snapshotTickSet.has(totalTicks)
    ? null
    : refSim.serialize().byteLength;

  // 2. Replay-twice run: fresh instance must match tick 0, every checkpoint, and finalTick
  const replaySim = options.createSim();
  replaySim.init(seed, options.config);
  const refTick0 = refHashesByTick.get(0);
  if (refTick0 !== undefined) {
    compareDigest('replay_twice', 0, refTick0, replaySim.hash());
  }
  for (let t = 1; t <= totalTicks; t += 1) {
    replaySim.step(t, getCommands(t));
    const expected = refHashesByTick.get(t);
    if (expected !== undefined) {
      compareDigest('replay_twice', t, expected, replaySim.hash());
    }
  }

  // 3. serialize()/deserialize() + optional zero-GC serializeInto()/deserializeInPlace() parity
  let checkedInPlaceRoundTrip = false;
  let minSnapshotBytes =
    refFinalSnapshotBytes !== null ? refFinalSnapshotBytes : Number.POSITIVE_INFINITY;
  let maxSnapshotBytes = refFinalSnapshotBytes ?? 0;
  let finalSnapshotBytes = refFinalSnapshotBytes ?? 0;
  for (let i = 0; i < snapshotTicks.length; i += 1) {
    const snapTick = snapshotTicks[i];
    if (snapTick === undefined) continue;
    const expectedAtSnap = refHashesByTick.get(snapTick);
    if (expectedAtSnap === undefined) continue;

    const srcSim = options.createSim();
    srcSim.init(seed, options.config);
    for (let t = 1; t <= snapTick; t += 1) {
      srcSim.step(t, getCommands(t));
    }
    const serialized = srcSim.serialize();
    const snapByteLen = serialized.byteLength;
    if (snapByteLen < minSnapshotBytes) {
      minSnapshotBytes = snapByteLen;
    }
    if (snapByteLen > maxSnapshotBytes) {
      maxSnapshotBytes = snapByteLen;
    }
    if (snapTick === totalTicks) {
      finalSnapshotBytes = snapByteLen;
    }

    const restoredSim = options.createSim();
    restoredSim.deserialize(serialized);
    compareDigest('snapshot_restore', snapTick, expectedAtSnap, restoredSim.hash());
    for (let t = snapTick + 1; t <= totalTicks; t += 1) {
      restoredSim.step(t, getCommands(t));
    }
    compareDigest('snapshot_continuation', totalTicks, refFinalHashes, restoredSim.hash());

    const hasSerializeInto = typeof srcSim.serializeInto === 'function';
    const hasDeserializeInPlace = typeof srcSim.deserializeInPlace === 'function';
    if (hasSerializeInto || hasDeserializeInPlace) {
      checkedInPlaceRoundTrip = true;
    }

    if (srcSim.serializeInto !== undefined) {
      const reportedMax = srcSim.getMaxSnapshotByteLength?.();
      if (
        reportedMax !== undefined &&
        (!Number.isInteger(reportedMax) || reportedMax < serialized.byteLength)
      ) {
        failures.push({
          phase: 'serialize_into_parity',
          tick: snapTick,
          message: `getMaxSnapshotByteLength() under-reported at tick ${snapTick}: returned ${reportedMax} bytes < serialize() ${serialized.byteLength} bytes`,
        });
      }
      const maxLen = Math.max(
        reportedMax !== undefined && Number.isFinite(reportedMax) ? reportedMax : 0,
        serialized.byteLength,
        1,
      );
      const dest = new Uint8Array(maxLen);
      const written = srcSim.serializeInto(dest);
      if (
        written !== serialized.byteLength ||
        !byteArraysEqual(dest.subarray(0, written), serialized)
      ) {
        failures.push({
          phase: 'serialize_into_parity',
          tick: snapTick,
          message: `serializeInto() byte mismatch at tick ${snapTick}: wrote ${written} bytes vs serialize() ${serialized.byteLength} bytes`,
        });
      }
    }

    if (srcSim.deserializeInPlace !== undefined) {
      // Mutate srcSim past snapTick before restoring in place so stale buffer fields cannot hide
      if (snapTick < totalTicks) {
        const dirtyEnd = Math.min(totalTicks, snapTick + 8);
        for (let t = snapTick + 1; t <= dirtyEnd; t += 1) {
          srcSim.step(t, getCommands(t));
        }
      } else {
        srcSim.init((seed ^ 0x5a5a5a5a) >>> 0, options.config);
        srcSim.step(1, EMPTY_COMMANDS);
      }

      srcSim.deserializeInPlace(serialized);
      compareDigest(
        'deserialize_in_place_restore',
        snapTick,
        expectedAtSnap,
        srcSim.hash(),
      );
      for (let t = snapTick + 1; t <= totalTicks; t += 1) {
        srcSim.step(t, getCommands(t));
      }
      compareDigest(
        'deserialize_in_place_continuation',
        totalTicks,
        refFinalHashes,
        srcSim.hash(),
      );
    }
  }

  // 4. Optional Fixed / Chaos Rollback Sync-Test verification via RollbackDriver
  let syncTestChecks = 0;
  let syncTestReproBundle: SyncTestReproBundle<TCmd> | null = null;
  const syncCfg = options.syncTest;
  const syncTestEnabled =
    syncCfg !== undefined &&
    ((syncCfg.fixedFrames ?? 0) > 0 || syncCfg.chaos === true);
  if (syncTestEnabled && syncCfg !== undefined) {
    const syncSim = options.createSim();
    syncSim.init(seed, options.config);
    const timeline = new Timeline<TCmd>({ maxSnapshots: 32 });
    const maxNeededWindow = Math.max(
      16,
      syncCfg.fixedFrames ?? 0,
      syncCfg.maxChaosFrames ?? 6,
    );
    const configHex =
      options.encodeConfig !== undefined
        ? bytesToLowerHex(options.encodeConfig(options.config))
        : '';
    const streamEncoder = options.encodeReplayCommandStream;
    const driver = new RollbackDriver<
      TConfig,
      TCmd,
      TWorldDelta,
      THud,
      TQueryReq,
      TQueryRes
    >({
      config: {
        maxRollbackFrames: maxNeededWindow,
        syncTest: syncCfg,
      },
      ...(options.commandComparator !== undefined
        ? { commandComparator: options.commandComparator }
        : {}),
      seed,
      configHex,
      ...(streamEncoder !== undefined
        ? {
            encodeReplayCommandStream: (cmds) => streamEncoder(cmds, options.config),
          }
        : {}),
    });
    driver.reset(0, syncSim, syncSim.hash());

    let syncTick = 0;
    try {
      for (let t = 1; t <= totalTicks; t += 1) {
        syncTick = t;
        const cmds = getCommands(t);
        if (cmds.length > 0) {
          timeline.recordCommands(cmds);
        }
        syncSim.step(t, cmds);
        driver.recordAndVerifyLocalTick(syncSim, t, syncSim.hash(), timeline, () => t);
      }
      compareDigest('sync_test_final', totalTicks, refFinalHashes, syncSim.hash());
    } catch (err: unknown) {
      const capturedBundle = driver.getLastSyncTestReproBundle();
      if (err instanceof SyncTestMismatchError && capturedBundle !== null) {
        syncTestReproBundle = capturedBundle;
        failures.push({
          phase: 'sync_test',
          tick: capturedBundle.tick,
          expectedHashes: capturedBundle.expectedHashes,
          actualHashes: capturedBundle.actualHashes,
          divergingSlot: capturedBundle.divergingSlot,
          divergingSubsystem: formatSlotName(
            capturedBundle.divergingSlot,
            options.digestSlotLabels,
          ),
          message: err.message,
        });
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        failures.push({
          phase: 'sync_test',
          tick: syncTick,
          message: `Sync-Test failed at tick ${syncTick}: ${msg}`,
        });
      }
    } finally {
      syncTestChecks = driver.getTelemetry().syncTestCheckCount;
    }
  }

  const snapshotBytes: DeterminismCheckSnapshotBytes = {
    min: Number.isFinite(minSnapshotBytes) ? minSnapshotBytes : finalSnapshotBytes,
    max: maxSnapshotBytes,
    final: finalSnapshotBytes,
  };

  const result: DeterminismCheckResult<TCmd> = {
    ok: failures.length === 0,
    seed,
    totalTicks,
    finalHashes: refFinalHashes,
    snapshotTicksChecked: snapshotTicks,
    snapshotBytes,
    checkedInPlaceRoundTrip,
    syncTestChecks,
    failures,
    syncTestReproBundle,
  };

  if (!result.ok && options.throwOnFailure !== false) {
    const first = failures[0];
    throw new DeterminismCheckError(
      first?.message ?? `runDeterminismCheck failed with ${failures.length} error(s)`,
      result,
    );
  }
  return result;
}
