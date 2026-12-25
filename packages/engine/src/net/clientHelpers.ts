import {
  LOCKSTEP_MATCH_ACTIVE,
} from '../protocol/index.ts';
import type {
  DefaultDigestSlotLabel,
  LockstepProtocolCodec,
} from '../protocol/index.ts';
import { DEFAULT_TICK_HZ } from '../sim/types.ts';
import type {
  BaseSimCommand,
  BaseSimConfig,
  PeerLinkState,
  StateDigest,
} from '../sim/types.ts';
import type { ReplayCodec } from '../sim/replayCodec.ts';
import { DEFAULT_RTC_MAX_PLAYERS } from './rtcPeerMesh.ts';
import type {
  LockstepClientAdapter,
  LockstepClientState,
  LockstepSimExportView,
} from './types.ts';

/** Structural frame metadata view matching `RenderFrame['meta']` without importing `/runtime`. */
export interface LockstepBridgeFrameMeta<THud = unknown> {
  readonly tick: number;
  readonly branchId: number;
  readonly hashes: StateDigest;
  readonly hud?: THud;
}

/** Structural render frame view matching `RenderFrame` without importing `/runtime`. */
export interface LockstepBridgeFrame<THud = unknown> {
  readonly meta: LockstepBridgeFrameMeta<THud>;
}

/** Structural confirmed-tick event matching `ConfirmedTickEvent` without importing `/runtime`. */
export interface LockstepBridgeConfirmedTick<THud = unknown> {
  readonly tick: number;
  readonly branchId: number;
  readonly hashes: StateDigest;
  readonly hud?: THud;
}

/** Structural telemetry view matching `WorkerTelemetry` without importing `/runtime`. */
export interface LockstepBridgeTelemetry {
  readonly sessionId: number;
  readonly clockMode?: 'local' | 'remote' | 'rollback';
  readonly confirmedTick?: number;
}

/** Minimal `LockstepClient` notification target accepted by `LockstepHostBridge`. */
export interface LockstepFrameTarget<TMatchStatus extends number = number> {
  readonly notifySimFrame: (
    sessionId: number,
    tick: number,
    branchId: number,
    hashes: StateDigest,
    matchStatus: TMatchStatus,
  ) => void;
  readonly notifyConfirmedTick: (
    sessionId: number,
    tick: number,
    branchId: number,
    hashes: StateDigest,
    matchStatus: TMatchStatus,
  ) => void;
}

export interface LockstepHostBridgeOptions<
  TMatchStatus extends number = number,
  THud = unknown,
> {
  readonly defaultMatchStatus: TMatchStatus;
  readonly resolveMatchStatus?: (
    hud: THud | undefined,
    tick: number,
  ) => TMatchStatus;
}

export interface LockstepHostBridge<
  TMatchStatus extends number = number,
  THud = unknown,
> {
  attach(target: LockstepFrameTarget<TMatchStatus> | null): void;
  detach(): void;
  getTarget(): LockstepFrameTarget<TMatchStatus> | null;
  onFrame(
    frame: LockstepBridgeFrame<THud>,
    telemetry: LockstepBridgeTelemetry,
  ): void;
  onConfirmedTick(
    event: LockstepBridgeConfirmedTick<THud>,
    telemetry: LockstepBridgeTelemetry,
  ): void;
}

/**
 * Creates a small attachable bridge eliminating the manual `let clientRef = null`
 * circular wiring between `DirectSimHost` / `WorkerHost` callbacks (`onFrame`,
 * `onConfirmedTick`) and `LockstepClient` (`notifySimFrame`, `notifyConfirmedTick`).
 */
export function createLockstepHostBridge<
  TMatchStatus extends number,
  THud = unknown,
>(
  options: LockstepHostBridgeOptions<TMatchStatus, THud>,
): LockstepHostBridge<TMatchStatus, THud>;
export function createLockstepHostBridge<THud = unknown>(options?: {
  readonly defaultMatchStatus?: number;
  readonly resolveMatchStatus?: (hud: THud | undefined, tick: number) => number;
}): LockstepHostBridge<number, THud>;
export function createLockstepHostBridge<THud = unknown>(options?: {
  readonly defaultMatchStatus?: number;
  readonly resolveMatchStatus?: (hud: THud | undefined, tick: number) => number;
}): LockstepHostBridge<number, THud> {
  const defaultMatchStatus = options?.defaultMatchStatus ?? LOCKSTEP_MATCH_ACTIVE;
  const resolveMatchStatus = options?.resolveMatchStatus;

  let target: LockstepFrameTarget<number> | null = null;
  let lastSessionId = -1;
  let lastMatchStatus = defaultMatchStatus;
  const speculativeRing: (
    | {
        readonly branchId: number;
        readonly tick: number;
        readonly rootHash: number;
        readonly status: number;
      }
    | null
  )[] = new Array(128).fill(null);

  const syncSession = (sessionId: number): void => {
    if (sessionId !== lastSessionId) {
      lastSessionId = sessionId;
      lastMatchStatus = defaultMatchStatus;
      speculativeRing.fill(null);
    }
  };

  return {
    attach(nextTarget: LockstepFrameTarget<number> | null): void {
      target = nextTarget;
      lastSessionId = -1;
      lastMatchStatus = defaultMatchStatus;
      speculativeRing.fill(null);
    },
    detach(): void {
      target = null;
      lastSessionId = -1;
      lastMatchStatus = defaultMatchStatus;
      speculativeRing.fill(null);
    },
    getTarget(): LockstepFrameTarget<number> | null {
      return target;
    },
    onFrame(
      frame: LockstepBridgeFrame<THud>,
      telemetry: LockstepBridgeTelemetry,
    ): void {
      syncSession(telemetry.sessionId);
      const uTick = frame.meta.tick >>> 0;
      const uBranch = frame.meta.branchId >>> 0;
      const status =
        resolveMatchStatus !== undefined
          ? resolveMatchStatus(frame.meta.hud, frame.meta.tick)
          : defaultMatchStatus;
      const isSpeculative =
        telemetry.confirmedTick !== undefined &&
        uTick > (telemetry.confirmedTick >>> 0);
      if (!isSpeculative) {
        lastMatchStatus = status;
      } else {
        speculativeRing[uTick % 128] = {
          branchId: uBranch,
          tick: uTick,
          rootHash: frame.meta.hashes.root >>> 0,
          status,
        };
      }
      target?.notifySimFrame(
        telemetry.sessionId,
        frame.meta.tick,
        frame.meta.branchId,
        frame.meta.hashes,
        isSpeculative ? lastMatchStatus : status,
      );
    },
    onConfirmedTick(
      event: LockstepBridgeConfirmedTick<THud>,
      telemetry: LockstepBridgeTelemetry,
    ): void {
      syncSession(telemetry.sessionId);
      const uTick = event.tick >>> 0;
      const uBranch = event.branchId >>> 0;
      if (event.hud !== undefined && resolveMatchStatus !== undefined) {
        lastMatchStatus = resolveMatchStatus(event.hud, event.tick);
      } else {
        const cached = speculativeRing[uTick % 128];
        if (
          cached !== null &&
          cached !== undefined &&
          cached.branchId === uBranch &&
          cached.tick === uTick &&
          cached.rootHash === (event.hashes.root >>> 0)
        ) {
          lastMatchStatus = cached.status;
        }
      }
      target?.notifyConfirmedTick(
        telemetry.sessionId,
        event.tick,
        event.branchId,
        event.hashes,
        lastMatchStatus,
      );
    },
  };
}

export interface CreateLockstepClientAdapterSpec<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TSlotLabel extends string = DefaultDigestSlotLabel,
  TMatchStatus extends number = number,
  TCustomS2C = never,
> {
  readonly protocol: LockstepProtocolCodec<
    TConfig,
    TCmd,
    TSlotLabel,
    TMatchStatus,
    unknown,
    TCustomS2C
  >;
  readonly createDefaultConfig: () => TConfig;
  readonly activeMatchStatus: TMatchStatus;
  readonly clientName?: string;
  readonly simVersion?: string;
  readonly defaultTickHz?: number;
  readonly tabChannelName?: string;
  readonly tabMessagePrefix?: string;
  readonly replayCodec?: ReplayCodec<TConfig, TCmd>;
  readonly exportReplayFromLocalState?: (
    exported: LockstepSimExportView<TCmd>,
  ) => Uint8Array;
}

export interface CreateDefaultStatusClientAdapterSpec<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TSlotLabel extends string = DefaultDigestSlotLabel,
  TCustomS2C = never,
> {
  readonly protocol: LockstepProtocolCodec<
    TConfig,
    TCmd,
    TSlotLabel,
    number,
    unknown,
    TCustomS2C
  >;
  readonly createDefaultConfig: () => TConfig;
  readonly activeMatchStatus?: number;
  readonly clientName?: string;
  readonly simVersion?: string;
  readonly defaultTickHz?: number;
  readonly tabChannelName?: string;
  readonly tabMessagePrefix?: string;
  readonly replayCodec?: ReplayCodec<TConfig, TCmd>;
  readonly exportReplayFromLocalState?: (
    exported: LockstepSimExportView<TCmd>,
  ) => Uint8Array;
}

/**
 * Convenience builder for `LockstepClientAdapter` that defaults `activeMatchStatus`
 * to `LOCKSTEP_MATCH_ACTIVE` (`0`), `simVersion` to `'0.1.0'`, and `defaultTickHz`
 * from `createDefaultConfig().tickHz ?? DEFAULT_TICK_HZ`.
 */
export function createLockstepClientAdapter<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TSlotLabel extends string = DefaultDigestSlotLabel,
  TCustomS2C = never,
>(
  spec: CreateDefaultStatusClientAdapterSpec<
    TConfig,
    TCmd,
    TSlotLabel,
    TCustomS2C
  >,
): LockstepClientAdapter<TConfig, TCmd, TSlotLabel, number, TCustomS2C>;
export function createLockstepClientAdapter<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TSlotLabel extends string = DefaultDigestSlotLabel,
  TMatchStatus extends number = number,
  TCustomS2C = never,
>(
  spec: CreateLockstepClientAdapterSpec<
    TConfig,
    TCmd,
    TSlotLabel,
    TMatchStatus,
    TCustomS2C
  >,
): LockstepClientAdapter<TConfig, TCmd, TSlotLabel, TMatchStatus, TCustomS2C>;
export function createLockstepClientAdapter<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TSlotLabel extends string = DefaultDigestSlotLabel,
  TCustomS2C = never,
>(
  spec: CreateDefaultStatusClientAdapterSpec<
    TConfig,
    TCmd,
    TSlotLabel,
    TCustomS2C
  >,
): LockstepClientAdapter<TConfig, TCmd, TSlotLabel, number, TCustomS2C> {
  const defaultTickHz =
    spec.defaultTickHz ?? spec.createDefaultConfig().tickHz ?? DEFAULT_TICK_HZ;
  return {
    protocol: spec.protocol,
    activeMatchStatus: spec.activeMatchStatus ?? LOCKSTEP_MATCH_ACTIVE,
    simVersion: spec.simVersion ?? '0.1.0',
    defaultTickHz,
    createDefaultConfig: spec.createDefaultConfig,
    ...(spec.clientName !== undefined ? { clientName: spec.clientName } : {}),
    ...(spec.tabChannelName !== undefined
      ? { tabChannelName: spec.tabChannelName }
      : {}),
    ...(spec.tabMessagePrefix !== undefined
      ? { tabMessagePrefix: spec.tabMessagePrefix }
      : {}),
    ...(spec.replayCodec !== undefined ? { replayCodec: spec.replayCodec } : {}),
    ...(spec.exportReplayFromLocalState !== undefined
      ? { exportReplayFromLocalState: spec.exportReplayFromLocalState }
      : {}),
  };
}

export type NetTransportMode = 'relay' | 'p2p' | 'mixed';
export type P2pClampReason = 'spectator' | 'team_size' | null;

export interface NetTransportSummary {
  readonly mode: NetTransportMode;
  readonly label: string;
  readonly title: string;
  readonly clampedReason: P2pClampReason;
  readonly p2pPeerCount: number;
  readonly remotePeerCount: number;
  readonly maxRttMs: number;
}

export interface SummarizeNetTransportOptions {
  readonly p2pEnabled: boolean;
  /** Maximum active players eligible for full-mesh P2P (defaults to `4`). */
  readonly maxP2pPlayers?: number;
  /** Optional current room player count used to report `'team_size'` clamp state. */
  readonly playerCount?: number;
}

/**
 * Resolves an opt-in WebRTC P2P preference (off by default):
 * `?p2p=1` / `?p2p=true` forces on, `?p2p=0` / `?p2p=false` forces off,
 * otherwise falls back to persisted storage value `'1'`.
 */
export function resolveP2pPreference(
  search: string,
  storedValue: string | null,
  queryParam = 'p2p',
): boolean {
  try {
    const raw = new URLSearchParams(search).get(queryParam);
    if (raw !== null) {
      const norm = raw.trim().toLowerCase();
      if (norm === '1' || norm === 'true') return true;
      if (norm === '0' || norm === 'false') return false;
    }
  } catch {
    // Ignore malformed query string
  }
  return storedValue === '1';
}

/**
 * Summarizes the active room transport mode (`RELAY`, `P2P`, or `P2P · MIX`)
 * from `LockstepClientState` and `getPeerLinkStates()`, including spectator and
 * room-size clamp explanations.
 */
export function summarizeNetTransport(
  roomState:
    | Pick<LockstepClientState<BaseSimConfig>, 'phase' | 'role' | 'slot'>
    | null
    | undefined,
  peerLinks: readonly PeerLinkState[],
  options: SummarizeNetTransportOptions,
): NetTransportSummary {
  const maxP2pPlayers = options.maxP2pPlayers ?? DEFAULT_RTC_MAX_PLAYERS;
  if (roomState === null || roomState === undefined || roomState.phase !== 'connected') {
    return {
      mode: 'relay',
      label: 'RELAY',
      title: 'WebSocket Relay',
      clampedReason: null,
      p2pPeerCount: 0,
      remotePeerCount: 0,
      maxRttMs: 0,
    };
  }
  if (roomState.role === 'spectator') {
    return {
      mode: 'relay',
      label: 'RELAY',
      title: 'Spectators always use WS Relay',
      clampedReason: 'spectator',
      p2pPeerCount: 0,
      remotePeerCount: 0,
      maxRttMs: 0,
    };
  }
  if (
    options.playerCount !== undefined &&
    options.playerCount > maxP2pPlayers
  ) {
    return {
      mode: 'relay',
      label: 'RELAY',
      title: `Auto-Relay above ${maxP2pPlayers}P (Direct P2P supports 2–${maxP2pPlayers}P)`,
      clampedReason: 'team_size',
      p2pPeerCount: 0,
      remotePeerCount: 0,
      maxRttMs: 0,
    };
  }

  let remotePeerCount = 0;
  let p2pPeerCount = 0;
  let maxRttMs = 0;
  for (let i = 0; i < peerLinks.length; i++) {
    const link = peerLinks[i];
    if (link === undefined || link.slot === roomState.slot || !link.connected) {
      continue;
    }
    remotePeerCount += 1;
    if (link.transport === 'p2p') {
      p2pPeerCount += 1;
      if (Number.isFinite(link.rttMs) && link.rttMs > maxRttMs) {
        maxRttMs = link.rttMs;
      }
    }
  }

  if (options.p2pEnabled && p2pPeerCount > 0) {
    const rttSuffix = maxRttMs > 0 ? ` · ${Math.round(maxRttMs)} ms RTT` : '';
    if (p2pPeerCount >= remotePeerCount) {
      return {
        mode: 'p2p',
        label: 'P2P',
        title: `Direct P2P DataChannel active${rttSuffix} (WS authoritative)`,
        clampedReason: null,
        p2pPeerCount,
        remotePeerCount,
        maxRttMs,
      };
    }
    return {
      mode: 'mixed',
      label: 'P2P · MIX',
      title: `Direct P2P (${p2pPeerCount}/${remotePeerCount} peers${rttSuffix}; others on WS Relay)`,
      clampedReason: null,
      p2pPeerCount,
      remotePeerCount,
      maxRttMs,
    };
  }

  return {
    mode: 'relay',
    label: 'RELAY',
    title: options.p2pEnabled
      ? 'WS Relay active (waiting for mutual P2P or NAT fallback)'
      : 'WS Relay active (Direct P2P disabled)',
    clampedReason: null,
    p2pPeerCount: 0,
    remotePeerCount,
    maxRttMs: 0,
  };
}
