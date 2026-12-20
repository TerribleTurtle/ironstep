import { SIM_TICK_MS } from '../../engine/sim/types.ts';
import type { SubsystemHashes } from '../../engine/sim/types.ts';
import {
  decodeTickCommands,
  encodeSwmrReplay,
  readSwarmConfigLE,
} from '../sim/codec.ts';
import { exportSwmrReplayFromState } from '../sim/replay.ts';
import {
  BUILDING_WALL,
  CMD_PLACE_BUILDING,
  CMD_REMOVE_BUILDING,
  MATCH_STATUS_ACTIVE,
  PLACEABLE_BUILDING_IDS,
  PRESET_STANDARD,
  createPlaceBuildingCmd,
  createRemoveBuildingCmd,
  getPresetConfig,
} from '../sim/config.ts';
import type {
  MatchStatus,
  PlaceableBuildingId,
  SwarmCommand,
  SwarmSimConfig,
} from '../sim/config.ts';
import {
  NET_TUNING,
  buildClientWsProtocols,
  coerceBinaryPayload,
  decodeCatchupBundle,
  decodeServerWsFrame,
  encodeClientCommandsFrame,
  encodeClientContinueSandboxFrame,
  encodeClientCursorFrame,
  encodeClientDismissSafeSpotFrame,
  encodeClientHeartbeatFrame,
  encodeClientHostResetFrame,
  encodeClientPauseFrame,
  encodeClientRewindCancelFrame,
  encodeClientRewindVoteFrame,
  encodeClientSnapshotUploadFrame,
  expandCatchupTickEntries,
  formatDefaultPlayerName,
  hexToBytes,
  isValidRoomId,
  parseJoinRoomResponse,
  toUint8Array,
} from './protocol.ts';
import type {
  CatchupTickEntry,
  ClientCursorPayload,
  ClientHostResetPayload,
  DesyncSubsystemName,
  JoinRoomRequest,
  PeerCursorTool,
  RewindProposalReason,
  RoomBugBundle,
  RoomCatchupBundle,
  RoomPlayerProfile,
  RoomRole,
  RoomSafeSpotRecord,
  ServerDesyncAlertPayload,
  ServerRewindProposalPayload,
} from './protocol.ts';

export type BlueprintToolMode = 'place' | 'remove';

export interface PendingBlueprint {
  readonly tileX: number;
  readonly tileY: number;
  readonly tool: BlueprintToolMode;
  readonly buildingId: PlaceableBuildingId;
  readonly playerId: number;
  readonly plannerName: string;
  readonly paused: boolean;
  readonly createdTick: number;
  readonly expiresAtTick: number;
}

export interface TeammateCursorState {
  readonly slot: number;
  readonly displayName: string;
  readonly tool: PeerCursorTool;
  readonly buildingId: number;
  readonly tileX: number;
  readonly tileY: number;
  readonly updatedAtMs: number;
}

export interface PlacementFlashEvent {
  readonly tileX: number;
  readonly tileY: number;
  readonly playerId: number;
  readonly buildingId: PlaceableBuildingId;
}

export interface RoomSimTelemetryView {
  readonly sessionId: number;
  readonly tick: number;
  readonly minReplayableTick: number;
  readonly maxRecordedTick: number;
  readonly branchId: number;
  readonly paused: boolean;
  readonly clockMode: 'local' | 'remote';
}

export interface RoomSimExportView {
  readonly sessionId: number;
  readonly requestId: number;
  readonly tick: number;
  readonly branchId: number;
  readonly minReplayableTick: number;
  readonly maxRecordedTick: number;
  readonly hashes: SubsystemHashes;
  readonly snapshot: Uint8Array;
  readonly commands?: readonly SwarmCommand[];
}

/**
 * Structural subset of `WorkerHost` used by `RoomClient`, keeping `src/game/net/`
 * free of DOM/WebWorker global dependencies so both browser builds and `workerd`
 * multi-client Vitest suites run the exact same production `RoomClient`.
 */
export interface RoomSimHost {
  init(
    seed: number,
    config: SwarmSimConfig,
    options?: { readonly clockMode?: 'local' | 'remote'; readonly paused?: boolean },
  ): number;
  initFromSnapshot(
    seed: number,
    config: SwarmSimConfig,
    options: {
      readonly snapshotTick: number;
      readonly snapshot: Uint8Array;
      readonly expectedRootHash: number;
      readonly branchId?: number;
      readonly catchupTicks?: readonly CatchupTickEntry[];
      readonly clockMode?: 'local' | 'remote';
      readonly paused?: boolean;
      readonly transferSnapshot?: boolean;
    },
  ): number;
  setPaused(paused: boolean): void;
  pushRemoteTick(
    branchId: number,
    tick: number,
    commands: readonly SwarmCommand[],
  ): void;
  pushRemoteCatchup(branchId: number, ticks: readonly CatchupTickEntry[]): void;
  pushRemoteBranch(branchId: number, targetTick: number, pause?: boolean): void;
  exportState(options?: { readonly includeCommands?: boolean }): Promise<RoomSimExportView>;
  getTelemetry(): RoomSimTelemetryView | null;
}

export interface RoomSocketHandlers {
  readonly onOpen: () => void;
  readonly onMessage: (data: ArrayBuffer | Uint8Array | string) => void;
  readonly onClose: (code: number, reason: string) => void;
  readonly onError: (message: string) => void;
}

export interface RoomSocketConnection {
  send(data: Uint8Array | string): void;
  close(code?: number, reason?: string): void;
}

export type OpenRoomSocketFn = (
  wsUrl: string,
  protocols: readonly string[],
  handlers: RoomSocketHandlers,
) => RoomSocketConnection | Promise<RoomSocketConnection>;

export type RoomFetchFn = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

export interface TabBroadcastChannel {
  postMessage(message: unknown): void;
  addEventListener(
    type: 'message',
    listener: (ev: { readonly data: unknown }) => void,
  ): void;
  removeEventListener(
    type: 'message',
    listener: (ev: { readonly data: unknown }) => void,
  ): void;
  close(): void;
}

export type CreateTabChannelFn = (channelName: string) => TabBroadcastChannel | null;

const TAB_SESSION_CHANNEL_NAME = 'pylonfall.room.tabs.v1' as const;
const DEFAULT_TAB_PROBE_TIMEOUT_MS = 100 as const;
const DEFAULT_CURSOR_THROTTLE_MS = 165 as const;

function coercePlaceableBuildingId(raw: number): PlaceableBuildingId {
  return PLACEABLE_BUILDING_IDS.find((id) => id === raw) ?? BUILDING_WALL;
}

let tabIdFallbackCounter = 0;

function generateTabId(): string {
  const cryptoObj: unknown = Reflect.get(globalThis, 'crypto');
  if (typeof cryptoObj === 'object' && cryptoObj !== null) {
    const randomUuid: unknown = Reflect.get(cryptoObj, 'randomUUID');
    if (typeof randomUuid === 'function') {
      const value: unknown = Reflect.apply(randomUuid, cryptoObj, []);
      if (typeof value === 'string' && value.length > 0) {
        return value;
      }
    }
  }
  tabIdFallbackCounter += 1;
  return `tab-${Date.now().toString(36)}-${tabIdFallbackCounter.toString(36)}-${Math.floor(Math.random() * 1e9).toString(36)}`;
}

function fingerprintRoomToken(roomId: string, token: string): string {
  const input = `${roomId}\0${token}`;
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= ch + (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16)}:${h2.toString(16)}:${token.length}`;
}

function formatDisconnectReason(
  roomId: string | null,
  code: number,
  reason: string,
): string {
  if (reason === 'Superseded by reconnect') {
    return 'Disconnected: this room seat was opened in another tab or window.';
  }
  if (reason.length > 0) {
    return `Disconnected: ${reason}`;
  }
  const label = roomId !== null && roomId.length > 0 ? ` "${roomId}"` : '';
  return `Disconnected from room${label} (code ${code}).`;
}

export type RoomConnectionPhase =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'error';

export interface RoomClientState {
  readonly phase: RoomConnectionPhase;
  readonly roomId: string | null;
  readonly slot: number;
  readonly role: RoomRole | null;
  readonly playerUid: string | null;
  readonly connectedPlayerCount: number;
  readonly connectedMask: number;
  readonly uploaderSlot: number;
  readonly seed: number;
  readonly config: SwarmSimConfig;
  readonly branchId: number;
  readonly serverTick: number;
  readonly appliedTick: number;
  readonly paused: boolean;
  readonly pausedBySlot: number;
  readonly matchStatus: MatchStatus;
  readonly spectatorCount: number;
  readonly players: readonly RoomPlayerProfile[];
  readonly usedSnapshotFallback: boolean;
  readonly hydratedSnapshotTick: number | null;
  readonly latestSafeSpots: readonly RoomSafeSpotRecord[];
  readonly rewindProposal: ServerRewindProposalPayload | null;
  readonly desyncAlert: ServerDesyncAlertPayload | null;
  readonly lastError: string | null;
}

export interface ClientDiagnosticBugBundle {
  readonly exportedAtIso: string;
  readonly clientSlot: number;
  readonly clientTick: number;
  readonly clientBranchId: number;
  readonly clientHashes: SubsystemHashes | null;
  readonly desyncSubsystem: DesyncSubsystemName | null;
  readonly serverBundle: RoomBugBundle;
}

export interface ExportedRoomSwmrReplay {
  readonly bytes: Uint8Array;
  readonly seed: number;
  readonly tick: number;
  readonly branchId: number;
  readonly usedCatchupHistory: boolean;
}

export interface RoomClientOptions {
  readonly baseOrigin?: string;
  readonly fetchFn?: RoomFetchFn;
  readonly openSocketFn?: OpenRoomSocketFn;
  readonly jitterBufferTicks?: number;
  readonly heartbeatIntervalTicks?: number;
  readonly snapshotUploadIntervalTicks?: number;
  readonly autoUploadSnapshots?: boolean;
  readonly readStoredToken?: (roomId: string) => string | null;
  readonly writeStoredToken?: (roomId: string, token: string) => void;
  readonly createTabChannel?: CreateTabChannelFn;
  readonly tabProbeTimeoutMs?: number;
  readonly cursorThrottleMs?: number;
  readonly onStateChange?: (state: RoomClientState) => void;
  readonly onPendingBlueprintsChange?: (
    blueprints: readonly PendingBlueprint[],
  ) => void;
  readonly onTeammateCursorsChange?: (
    cursors: readonly TeammateCursorState[],
  ) => void;
  readonly onPlacementFlashes?: (
    flashes: readonly PlacementFlashEvent[],
  ) => void;
  readonly onSessionConfig?: (seed: number, config: SwarmSimConfig) => void;
  readonly onError?: (message: string) => void;
}

interface PendingHydrationGate {
  readonly expectedSessionId: number;
  settled: boolean;
  readonly resolve: () => void;
  readonly reject: (err: Error) => void;
}

interface VerifiedHashSample {
  readonly branchId: number;
  readonly tick: number;
  readonly hashes: SubsystemHashes;
}

function deduplicateSafeSpots(
  spots: readonly RoomSafeSpotRecord[],
): RoomSafeSpotRecord[] {
  const seen = new Set<number>();
  const out: RoomSafeSpotRecord[] = [];
  for (let i = 0; i < spots.length; i++) {
    const spot = spots[i];
    if (spot === undefined || seen.has(spot.id)) continue;
    seen.add(spot.id);
    out.push(spot);
    if (out.length >= NET_TUNING.maxSafeSpots) break;
  }
  return out;
}

function countBits(mask: number): number {
  let m = mask >>> 0;
  let c = 0;
  while (m !== 0) {
    c += m & 1;
    m >>>= 1;
  }
  return c;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseRoomBugBundleChecked(raw: unknown): RoomBugBundle {
  if (!isPlainRecord(raw)) {
    throw new TypeError('Invalid RoomBugBundle response');
  }
  const roomId = typeof raw['roomId'] === 'string' ? raw['roomId'] : '';
  const simVersion = typeof raw['simVersion'] === 'string' ? raw['simVersion'] : '';
  const seed = typeof raw['seed'] === 'number' ? raw['seed'] >>> 0 : 0;
  const configHex = typeof raw['configHex'] === 'string' ? raw['configHex'] : '';
  const branchId = typeof raw['branchId'] === 'number' ? raw['branchId'] >>> 0 : 0;
  const currentTick =
    typeof raw['currentTick'] === 'number' ? raw['currentTick'] >>> 0 : 0;
  const replayStreamHex =
    typeof raw['replayStreamHex'] === 'string' ? raw['replayStreamHex'] : '';

  let desync: RoomBugBundle['desync'] = null;
  const rawDesync = raw['desync'];
  if (isPlainRecord(rawDesync)) {
    const sub = rawDesync['subsystem'];
    const hA = rawDesync['hashesA'];
    const hB = rawDesync['hashesB'];
    if (
      (sub === 'units' ||
        sub === 'buildings' ||
        sub === 'economy' ||
        sub === 'rng' ||
        sub === 'flow' ||
        sub === 'root') &&
      isPlainRecord(hA) &&
      isPlainRecord(hB)
    ) {
      desync = {
        branchId:
          typeof rawDesync['branchId'] === 'number'
            ? rawDesync['branchId'] >>> 0
            : 0,
        tick: typeof rawDesync['tick'] === 'number' ? rawDesync['tick'] >>> 0 : 0,
        slotA: typeof rawDesync['slotA'] === 'number' ? rawDesync['slotA'] : 0,
        slotB: typeof rawDesync['slotB'] === 'number' ? rawDesync['slotB'] : 0,
        subsystem: sub,
        hashesA: {
          units: typeof hA['units'] === 'number' ? hA['units'] >>> 0 : 0,
          buildings: typeof hA['buildings'] === 'number' ? hA['buildings'] >>> 0 : 0,
          economy: typeof hA['economy'] === 'number' ? hA['economy'] >>> 0 : 0,
          rng: typeof hA['rng'] === 'number' ? hA['rng'] >>> 0 : 0,
          flow: typeof hA['flow'] === 'number' ? hA['flow'] >>> 0 : 0,
          root: typeof hA['root'] === 'number' ? hA['root'] >>> 0 : 0,
        },
        hashesB: {
          units: typeof hB['units'] === 'number' ? hB['units'] >>> 0 : 0,
          buildings: typeof hB['buildings'] === 'number' ? hB['buildings'] >>> 0 : 0,
          economy: typeof hB['economy'] === 'number' ? hB['economy'] >>> 0 : 0,
          rng: typeof hB['rng'] === 'number' ? hB['rng'] >>> 0 : 0,
          flow: typeof hB['flow'] === 'number' ? hB['flow'] >>> 0 : 0,
          root: typeof hB['root'] === 'number' ? hB['root'] >>> 0 : 0,
        },
      };
    }
  }

  const safeSpots: RoomSafeSpotRecord[] = [];
  if (Array.isArray(raw['safeSpots'])) {
    for (let i = 0; i < raw['safeSpots'].length; i++) {
      const item: unknown = raw['safeSpots'][i];
      if (!isPlainRecord(item)) continue;
      if (
        typeof item['id'] === 'number' &&
        typeof item['branchId'] === 'number' &&
        typeof item['tick'] === 'number' &&
        typeof item['reason'] === 'string' &&
        typeof item['createdAt'] === 'number'
      ) {
        safeSpots.push({
          id: item['id'] >>> 0,
          branchId: item['branchId'] >>> 0,
          tick: item['tick'] >>> 0,
          reason: item['reason'],
          createdAt: item['createdAt'],
        });
      }
    }
  }

  return {
    roomId,
    simVersion,
    seed,
    configHex,
    branchId,
    currentTick,
    replayStreamHex,
    desync,
    safeSpots,
  };
}

function defaultOpenBrowserSocket(
  wsUrl: string,
  protocols: readonly string[],
  handlers: RoomSocketHandlers,
): Promise<RoomSocketConnection> {
  return new Promise<RoomSocketConnection>((resolve, reject) => {
    const ws = new WebSocket(wsUrl, [...protocols]);
    ws.binaryType = 'arraybuffer';
    let opened = false;
    let settled = false;
    let inboundChain = Promise.resolve();

    const connection: RoomSocketConnection = {
      send(data) {
        if (ws.readyState !== 1) {
          return;
        }
        if (typeof data === 'string') {
          ws.send(data);
        } else if (data.buffer instanceof ArrayBuffer) {
          ws.send(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
        } else {
          ws.send(new Uint8Array(data));
        }
      },
      close(code, reason) {
        try {
          if (code !== undefined) {
            ws.close(code, reason);
          } else {
            ws.close();
          }
        } catch {
          // Ignore close on already-closed socket
        }
      },
    };

    ws.addEventListener('message', (event: MessageEvent) => {
      const payload: unknown = event.data;
      if (typeof payload === 'string') {
        handlers.onMessage(payload);
        return;
      }
      const binary = coerceBinaryPayload(payload);
      if (binary !== null) {
        handlers.onMessage(binary);
      } else if (typeof Blob !== 'undefined' && payload instanceof Blob) {
        inboundChain = inboundChain.then(async () => {
          const buf = await payload.arrayBuffer();
          handlers.onMessage(new Uint8Array(buf));
        });
      }
    });

    ws.addEventListener('open', () => {
      if (settled) return;
      settled = true;
      opened = true;
      handlers.onOpen();
      resolve(connection);
    });

    ws.addEventListener('close', (event: CloseEvent) => {
      const code = typeof event.code === 'number' ? event.code : 1006;
      const reason = typeof event.reason === 'string' ? event.reason : '';
      if (!opened) {
        if (!settled) {
          settled = true;
          const detail = reason.length > 0 ? `: ${reason}` : '';
          reject(
            new Error(
              `Room WebSocket handshake closed before open (code ${code}${detail})`,
            ),
          );
        }
        return;
      }
      handlers.onClose(code, reason);
    });

    ws.addEventListener('error', () => {
      if (!opened) {
        if (!settled) {
          settled = true;
          reject(new Error('Room WebSocket handshake failed'));
        }
        return;
      }
      handlers.onError('Room WebSocket transport error');
    });
  });
}

function resolveDefaultOrigin(): string {
  const g: unknown = globalThis;
  if (isPlainRecord(g) && isPlainRecord(g['location'])) {
    const origin = g['location']['origin'];
    if (typeof origin === 'string' && origin.length > 0) {
      return origin;
    }
  }
  return 'http://example.com';
}

function toWebSocketOrigin(httpOrigin: string): string {
  if (httpOrigin.startsWith('https://')) {
    return `wss://${httpOrigin.slice('https://'.length)}`;
  }
  if (httpOrigin.startsWith('http://')) {
    return `ws://${httpOrigin.slice('http://'.length)}`;
  }
  return httpOrigin;
}

/**
 * Client-side multiplayer room coordinator binding `RoomDO` WebSockets & catch-up HTTP
 * routes to `WorkerHost` (`initFromSnapshot`, `pushRemoteTick`, `pushRemoteCatchup`,
 * `pushRemoteBranch`, and `exportState`), a 2-tick playback jitter buffer, and
 * render-only pending blueprint ghosts.
 */
export class RoomClient {
  private readonly host: RoomSimHost;
  private readonly baseOrigin: string;
  private readonly fetchFn: RoomFetchFn;
  private readonly openSocketFn: OpenRoomSocketFn;
  private readonly jitterBufferTicks: number;
  private readonly heartbeatIntervalTicks: number;
  private readonly snapshotUploadIntervalTicks: number;
  private readonly autoUploadSnapshots: boolean;
  private readonly readStoredToken: ((roomId: string) => string | null) | undefined;
  private readonly writeStoredToken:
    | ((roomId: string, token: string) => void)
    | undefined;
  private readonly createTabChannel: CreateTabChannelFn | undefined;
  private readonly tabProbeTimeoutMs: number;
  private readonly cursorThrottleMs: number;
  private readonly tabId: string;
  private readonly onStateChange: ((state: RoomClientState) => void) | undefined;
  private readonly onPendingBlueprintsChange:
    | ((blueprints: readonly PendingBlueprint[]) => void)
    | undefined;
  private readonly onTeammateCursorsChange:
    | ((cursors: readonly TeammateCursorState[]) => void)
    | undefined;
  private readonly onPlacementFlashes:
    | ((flashes: readonly PlacementFlashEvent[]) => void)
    | undefined;
  private readonly onSessionConfig:
    | ((seed: number, config: SwarmSimConfig) => void)
    | undefined;
  private readonly onError: ((message: string) => void) | undefined;

  private phase: RoomConnectionPhase = 'disconnected';
  private roomId: string | null = null;
  private sessionToken: string | null = null;
  private slot = 0;
  private role: RoomRole | null = null;
  private playerUid: string | null = null;
  private connectedMask = 0;
  private uploaderSlot = 0;
  private seed = 1337;
  private config: SwarmSimConfig = getPresetConfig(PRESET_STANDARD);
  private branchId = 0;
  private serverTick = 0;
  private appliedTick = 0;
  private paused = false;
  private pausedBySlot = 0;
  private matchStatus: MatchStatus = MATCH_STATUS_ACTIVE;
  private spectatorCount = 0;
  private players: RoomPlayerProfile[] = [];
  private usedSnapshotFallback = false;
  private hydratedSnapshotTick: number | null = null;
  private latestSafeSpots: RoomSafeSpotRecord[] = [];
  private rewindProposal: ServerRewindProposalPayload | null = null;
  private desyncAlert: ServerDesyncAlertPayload | null = null;
  private lastError: string | null = null;

  private socket: RoomSocketConnection | null = null;
  private hydrating = false;
  private hydrationGate: PendingHydrationGate | null = null;
  private preHydrationFrames: Uint8Array[] = [];
  private jitterQueue: CatchupTickEntry[] = [];
  private jitterTimer: ReturnType<typeof setTimeout> | null = null;
  private jitterCushionPrimed = false;

  private pendingBlueprints: PendingBlueprint[] = [];
  private readonly teammateCursors = new Map<number, TeammateCursorState>();
  private cursorThrottleTimer: ReturnType<typeof setTimeout> | null = null;
  private queuedCursor: ClientCursorPayload | null = null;
  private lastCursorSendAtMs = -Infinity;
  private lastSentCursorTileX = -1;
  private lastSentCursorTileY = -1;
  private lastSentCursorTool: PeerCursorTool = 'inspect';
  private lastSentCursorBuildingId = 0;
  private lastHeartbeatTick = -1;
  private lastReportedMatchStatus: MatchStatus = MATCH_STATUS_ACTIVE;
  private lastUploadedSnapshotTick = -1;
  private uploadInFlight = false;
  private latestHashes: VerifiedHashSample | null = null;
  private connectionEpoch = 0;
  private disposed = false;

  private tabChannel: TabBroadcastChannel | null = null;
  private tabChannelInitialized = false;
  private readonly tabChannelListener = (ev: { readonly data: unknown }): void => {
    this.handleTabChannelMessage(ev.data);
  };
  private activeTokenRoomId: string | null = null;
  private activeTokenFingerprint: string | null = null;
  private activeTokenOwned = false;
  private tabProbeSeq = 0;
  private readonly pendingTabProbes = new Map<
    string,
    {
      readonly resolve: (claimed: boolean) => void;
      readonly timer: ReturnType<typeof setTimeout>;
    }
  >();

  public constructor(host: RoomSimHost, options: RoomClientOptions = {}) {
    this.host = host;
    this.baseOrigin = options.baseOrigin ?? resolveDefaultOrigin();
    this.fetchFn = options.fetchFn ?? ((input, init) => fetch(input, init));
    this.openSocketFn = options.openSocketFn ?? defaultOpenBrowserSocket;
    this.jitterBufferTicks = Math.max(
      0,
      options.jitterBufferTicks ?? NET_TUNING.jitterBufferTicks,
    );
    this.heartbeatIntervalTicks = Math.max(
      1,
      options.heartbeatIntervalTicks ?? NET_TUNING.heartbeatIntervalTicks,
    );
    this.snapshotUploadIntervalTicks = Math.max(
      1,
      options.snapshotUploadIntervalTicks ?? NET_TUNING.snapshotUploadIntervalTicks,
    );
    this.autoUploadSnapshots = options.autoUploadSnapshots ?? true;
    this.readStoredToken = options.readStoredToken;
    this.writeStoredToken = options.writeStoredToken;
    this.createTabChannel = options.createTabChannel;
    this.tabProbeTimeoutMs = Math.max(
      1,
      options.tabProbeTimeoutMs ?? DEFAULT_TAB_PROBE_TIMEOUT_MS,
    );
    this.cursorThrottleMs = Math.max(
      0,
      options.cursorThrottleMs ?? DEFAULT_CURSOR_THROTTLE_MS,
    );
    this.tabId = generateTabId();
    this.onStateChange = options.onStateChange;
    this.onPendingBlueprintsChange = options.onPendingBlueprintsChange;
    this.onTeammateCursorsChange = options.onTeammateCursorsChange;
    this.onPlacementFlashes = options.onPlacementFlashes;
    this.onSessionConfig = options.onSessionConfig;
    this.onError = options.onError;
  }

  public isConnected(): boolean {
    return this.phase === 'connected' && this.socket !== null;
  }

  public isActiveOrConnecting(): boolean {
    return this.phase === 'connecting' || this.phase === 'connected';
  }

  public getSessionToken(): string | null {
    return this.sessionToken;
  }

  public getPendingBlueprints(): readonly PendingBlueprint[] {
    return this.pendingBlueprints;
  }

  public getTeammateCursors(): readonly TeammateCursorState[] {
    return [...this.teammateCursors.values()];
  }

  public resolvePlayerName(slot: number): string {
    for (let i = 0; i < this.players.length; i++) {
      const p = this.players[i];
      if (p !== undefined && p.slot === slot) {
        return p.displayName;
      }
    }
    return formatDefaultPlayerName(slot);
  }

  public getState(): RoomClientState {
    return {
      phase: this.phase,
      roomId: this.roomId,
      slot: this.slot,
      role: this.role,
      playerUid: this.playerUid,
      connectedPlayerCount: countBits(this.connectedMask),
      connectedMask: this.connectedMask,
      uploaderSlot: this.uploaderSlot,
      seed: this.seed,
      config: this.config,
      branchId: this.branchId,
      serverTick: this.serverTick,
      appliedTick: this.appliedTick,
      paused: this.paused,
      pausedBySlot: this.pausedBySlot,
      matchStatus: this.matchStatus,
      spectatorCount: this.spectatorCount,
      players: this.players,
      usedSnapshotFallback: this.usedSnapshotFallback,
      hydratedSnapshotTick: this.hydratedSnapshotTick,
      latestSafeSpots: this.latestSafeSpots,
      rewindProposal: this.rewindProposal,
      desyncAlert: this.desyncAlert,
      lastError: this.lastError,
    };
  }

  public async connect(
    rawRoomId: string,
    joinOptions: JoinRoomRequest = {},
  ): Promise<RoomClientState> {
    if (this.disposed) {
      throw new Error('RoomClient has already been disposed');
    }
    const roomId = rawRoomId.trim();
    if (!isValidRoomId(roomId)) {
      throw new Error(
        `Invalid room code "${roomId}" (use 3..32 letters, numbers, "-" or "_")`,
      );
    }

    this.disconnectInternal(false);
    const epoch = ++this.connectionEpoch;
    let connectInFlight = true;
    let closedDuringConnectError: string | null = null;

    this.phase = 'connecting';
    this.roomId = roomId;
    this.lastError = null;
    this.usedSnapshotFallback = false;
    this.hydratedSnapshotTick = null;
    this.rewindProposal = null;
    this.desyncAlert = null;
    this.emitState();

    try {
      const wantsSpectator = joinOptions.spectator === true;
      let storedToken: string | undefined;
      if (joinOptions.sessionToken !== undefined) {
        storedToken = joinOptions.sessionToken;
        if (!wantsSpectator) {
          this.claimActiveToken(roomId, storedToken, true);
        }
      } else if (!wantsSpectator) {
        const candidateToken = this.readStoredToken?.(roomId) ?? null;
        if (candidateToken !== null && candidateToken.length > 0) {
          const claimedElsewhere = await this.probeStoredTokenInOtherTabs(
            roomId,
            candidateToken,
            epoch,
          );
          if (epoch !== this.connectionEpoch || this.disposed) {
            return this.getState();
          }
          if (!claimedElsewhere) {
            storedToken = candidateToken;
            this.claimActiveToken(roomId, storedToken, true);
          } else {
            this.clearActiveTokenClaim();
          }
        }
      }

      const joinPayload: JoinRoomRequest = {
        ...joinOptions,
        ...(storedToken !== undefined ? { sessionToken: storedToken } : {}),
      };

      const joinRes = await this.fetchFn(
        `${this.baseOrigin}/api/rooms/${encodeURIComponent(roomId)}/join`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(joinPayload),
        },
      );
      if (!joinRes.ok) {
        const errText = await joinRes.text();
        throw new Error(`Failed to join room "${roomId}" (${joinRes.status}): ${errText}`);
      }
      if (epoch !== this.connectionEpoch) {
        return this.getState();
      }

      const joined = parseJoinRoomResponse(await joinRes.json());
      const decodedConfig = readSwarmConfigLE(hexToBytes(joined.configHex));

      this.sessionToken = joined.sessionToken;
      if (joined.role !== 'spectator') {
        this.claimActiveToken(roomId, joined.sessionToken, true);
      }
      this.slot = joined.slot;
      this.role = joined.role;
      this.playerUid = joined.playerUid;
      this.seed = joined.seed;
      this.config = decodedConfig;
      this.branchId = joined.branchId;
      this.serverTick = joined.currentTick;
      this.paused = joined.paused;
      this.matchStatus = joined.matchStatus;
      if (joined.role !== 'spectator') {
        this.writeStoredToken?.(roomId, joined.sessionToken);
      }

      this.hydrating = true;
      this.preHydrationFrames = [];

      // Open authenticated WebSocket before or alongside catch-up so zero live ticks slip past
      const wsOrigin = toWebSocketOrigin(this.baseOrigin);
      const wsUrl = `${wsOrigin}/api/rooms/${encodeURIComponent(roomId)}/ws`;
      const protocols = buildClientWsProtocols(joined.sessionToken);

      const socket = await this.openSocketFn(wsUrl, protocols, {
        onOpen: () => {
          // Wait until hydration completes before transitioning phase -> connected
        },
        onMessage: (data) => {
          if (epoch !== this.connectionEpoch) return;
          this.handleRawSocketMessage(data);
        },
        onClose: (code, reason) => {
          if (epoch !== this.connectionEpoch) return;
          const message = formatDisconnectReason(this.roomId, code, reason);
          if (connectInFlight) {
            closedDuringConnectError = message;
            this.socket = null;
            if (this.hydrationGate !== null && !this.hydrationGate.settled) {
              this.hydrationGate.settled = true;
              const gate = this.hydrationGate;
              this.hydrationGate = null;
              gate.reject(new Error(message));
            }
            // Let connect()'s catch handler emit the single error transition
            return;
          }
          if (this.phase !== 'disconnected') {
            this.connectionEpoch++;
            this.clearActiveSessionState({ gateRejectMessage: message });
            this.phase = 'error';
            this.lastError = message;
            this.emitState();
            this.onError?.(message);
          }
        },
        onError: (msg) => {
          if (epoch !== this.connectionEpoch) return;
          this.reportError(msg);
        },
      });

      if (epoch !== this.connectionEpoch) {
        socket.close(1000, 'Superseded');
        return this.getState();
      }
      this.socket = socket;

      // Download catch-up bundle (nearest Snapshot v6 + delta tick_commands) and hydrate WorkerHost
      const catchupBundle = await this.fetchCatchupBundle(roomId, false);
      if (epoch !== this.connectionEpoch) {
        return this.getState();
      }
      if (closedDuringConnectError !== null) {
        throw new Error(closedDuringConnectError);
      }

      await this.hydrateWorkerFromBundle(roomId, catchupBundle, epoch);
      if (epoch !== this.connectionEpoch) {
        return this.getState();
      }
      if (closedDuringConnectError !== null) {
        throw new Error(closedDuringConnectError);
      }

      connectInFlight = false;
      this.hydrating = false;
      this.phase = 'connected';

      // Replay any WebSocket frames that arrived while Snapshot v6 hydration was in progress
      const buffered = this.preHydrationFrames;
      this.preHydrationFrames = [];
      for (let i = 0; i < buffered.length; i++) {
        const raw = buffered[i];
        if (raw !== undefined) {
          this.processDecodedServerFrame(raw);
        }
      }

      this.emitState();
      return this.getState();
    } catch (err: unknown) {
      connectInFlight = false;
      if (epoch === this.connectionEpoch) {
        this.connectionEpoch++;
        const message = err instanceof Error ? err.message : String(err);
        this.clearActiveSessionState({ closeSocketReason: 'Connect failed' });
        this.latestSafeSpots = [];
        this.phase = 'error';
        this.lastError = message;
        this.emitState();
        this.onError?.(message);
      }
      throw err;
    }
  }

  public disconnect(): void {
    this.disconnectInternal(true);
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.disconnectInternal(false);
    this.closeTabChannel();
  }

  /**
   * Forwarded by main thread whenever `WorkerHost.onFrame` delivers a simulation frame.
   * Settles snapshot hydration gates, drives periodic hash heartbeats, prunes expired
   * pending blueprint ghosts, and triggers designated peer Snapshot v6 uploads.
   */
  public notifySimFrame(
    sessionId: number,
    tick: number,
    branchId: number,
    hashes: SubsystemHashes,
    matchStatus: MatchStatus,
  ): void {
    if (this.disposed) return;

    if (
      this.hydrationGate !== null &&
      !this.hydrationGate.settled &&
      sessionId === this.hydrationGate.expectedSessionId
    ) {
      this.hydrationGate.settled = true;
      const gate = this.hydrationGate;
      this.hydrationGate = null;
      gate.resolve();
    }

    if (this.phase !== 'connected' && !this.hydrating) {
      return;
    }
    const verifiedBranchId = branchId >>> 0;
    if (verifiedBranchId !== this.branchId) {
      return;
    }

    const verifiedTick = tick >>> 0;
    this.appliedTick = verifiedTick;
    this.latestHashes = {
      branchId: verifiedBranchId,
      tick: verifiedTick,
      hashes,
    };
    this.matchStatus = matchStatus;
    this.pruneExpiredBlueprints(this.appliedTick);

    if (this.socket === null || this.slot < 1 || this.role === 'spectator') {
      return;
    }

    const statusTransitioned =
      matchStatus !== this.lastReportedMatchStatus &&
      matchStatus !== MATCH_STATUS_ACTIVE;
    const dueForPeriodicHeartbeat =
      this.appliedTick > 0 &&
      this.appliedTick !== this.lastHeartbeatTick &&
      (this.appliedTick % this.heartbeatIntervalTicks === 0 ||
        this.appliedTick % this.snapshotUploadIntervalTicks === 0);

    if (statusTransitioned || dueForPeriodicHeartbeat) {
      this.lastHeartbeatTick = this.appliedTick;
      this.lastReportedMatchStatus = matchStatus;
      this.socket.send(
        encodeClientHeartbeatFrame({
          branchId: this.branchId,
          tick: this.appliedTick,
          matchStatus,
          hashes,
        }),
      );
    } else if (matchStatus === MATCH_STATUS_ACTIVE) {
      this.lastReportedMatchStatus = MATCH_STATUS_ACTIVE;
    }

    if (
      this.autoUploadSnapshots &&
      this.slot === this.uploaderSlot &&
      this.appliedTick > 0 &&
      this.appliedTick !== this.lastUploadedSnapshotTick &&
      this.appliedTick % this.snapshotUploadIntervalTicks === 0 &&
      !this.uploadInFlight
    ) {
      void this.uploadSnapshotNow();
    }
  }

  /**
   * Forwarded by main thread whenever `WorkerHost.onError` fires.
   * Rejects an active `initFromSnapshot` hydration gate so `RoomClient` can
   * automatically fall back to trustless tick-0 `tick_commands` replay.
   */
  public notifySimError(message: string): boolean {
    if (this.hydrationGate !== null && !this.hydrationGate.settled) {
      this.hydrationGate.settled = true;
      const gate = this.hydrationGate;
      this.hydrationGate = null;
      gate.reject(new Error(message));
      return true;
    }
    return false;
  }

  public sendTileAction(
    tool: BlueprintToolMode,
    tileX: number,
    tileY: number,
    buildingId: PlaceableBuildingId,
  ): boolean {
    if (!this.isConnected() || this.slot < 1 || this.role === 'spectator') {
      return false;
    }

    const cmd =
      tool === 'place'
        ? createPlaceBuildingCmd(0, 0, this.slot, tileX, tileY, buildingId)
        : createRemoveBuildingCmd(0, 0, this.slot, tileX, tileY);

    if (this.paused && tool === 'remove') {
      const existingPlaceIdx = this.pendingBlueprints.findIndex(
        (bp) =>
          bp.paused &&
          bp.tool === 'place' &&
          bp.tileX === tileX &&
          bp.tileY === tileY,
      );
      if (existingPlaceIdx !== -1) {
        const next = this.pendingBlueprints.slice();
        next.splice(existingPlaceIdx, 1);
        this.pendingBlueprints = next;
        this.onPendingBlueprintsChange?.(this.pendingBlueprints);
        this.sendCommands([cmd]);
        return true;
      }
    }

    this.recordPendingBlueprint({
      tileX,
      tileY,
      tool,
      buildingId,
      playerId: this.slot,
      plannerName: this.resolvePlayerName(this.slot),
      paused: this.paused,
      createdTick: this.appliedTick,
      expiresAtTick: this.paused
        ? Number.MAX_SAFE_INTEGER
        : this.appliedTick + NET_TUNING.pendingBlueprintTtlTicks,
    });

    this.sendCommands([cmd]);
    return true;
  }

  public sendCommands(commands: readonly SwarmCommand[]): boolean {
    if (
      !this.isConnected() ||
      this.socket === null ||
      this.slot < 1 ||
      this.role === 'spectator' ||
      commands.length === 0
    ) {
      return false;
    }

    const normalized = commands.map((cmd, idx) => ({
      ...cmd,
      tick: 0,
      seq: idx >>> 0,
      playerId: this.slot,
    }));
    const bytes = encodeClientCommandsFrame(
      {
        branchId: this.branchId,
        tick: 0,
        commands: normalized,
      },
      this.config,
    );
    this.socket.send(bytes);
    return true;
  }

  public sendPause(paused: boolean): boolean {
    if (
      !this.isConnected() ||
      this.socket === null ||
      this.slot < 1 ||
      this.role === 'spectator'
    ) {
      return false;
    }
    this.socket.send(encodeClientPauseFrame(this.branchId, paused));
    return true;
  }

  public sendContinueSandbox(): boolean {
    if (
      !this.isConnected() ||
      this.socket === null ||
      this.slot < 1 ||
      this.role === 'spectator'
    ) {
      return false;
    }
    this.socket.send(encodeClientContinueSandboxFrame(this.branchId));
    return true;
  }

  public requestRewind(
    targetTick: number,
    pause?: boolean,
    reason?: RewindProposalReason,
  ): boolean {
    if (
      !this.isConnected() ||
      this.socket === null ||
      this.slot < 1 ||
      this.role === 'spectator'
    ) {
      return false;
    }
    const clamped = Math.max(0, Math.min(this.serverTick, Math.trunc(targetTick)));
    this.socket.send(
      encodeClientRewindVoteFrame(this.branchId, clamped, pause, reason),
    );
    return true;
  }

  public approvePendingRewind(): boolean {
    if (
      this.rewindProposal === null ||
      this.slot < 1 ||
      this.role === 'spectator'
    ) {
      return false;
    }
    return this.requestRewind(
      this.rewindProposal.targetTick,
      this.rewindProposal.pause,
      this.rewindProposal.reason,
    );
  }

  public cancelOrDeclineRewind(): boolean {
    if (
      !this.isConnected() ||
      this.socket === null ||
      this.slot < 1 ||
      this.role === 'spectator' ||
      this.rewindProposal === null
    ) {
      return false;
    }
    this.socket.send(encodeClientRewindCancelFrame(this.branchId));
    return true;
  }

  public dismissSafeSpot(safeSpotId: number): boolean {
    if (
      !this.isConnected() ||
      this.socket === null ||
      this.slot < 1 ||
      this.role === 'spectator'
    ) {
      return false;
    }
    const cleanId = safeSpotId >>> 0;
    const next = this.latestSafeSpots.filter((spot) => spot.id !== cleanId);
    if (next.length !== this.latestSafeSpots.length) {
      this.latestSafeSpots = next;
      this.emitState();
    }
    this.socket.send(encodeClientDismissSafeSpotFrame(this.branchId, cleanId));
    return true;
  }

  public sendHostReset(payload: ClientHostResetPayload): boolean {
    if (
      !this.isConnected() ||
      this.socket === null ||
      this.slot !== 1 ||
      this.role !== 'host'
    ) {
      return false;
    }
    this.socket.send(encodeClientHostResetFrame(payload));
    return true;
  }

  /**
   * Throttled (`~6 Hz`, tile-change only) ephemeral hover cursor relay.
   * Sends `0` packets when idle or within the same tile so Cloudflare DO Hibernation stays clean.
   */
  public sendCursorHover(
    tileX: number,
    tileY: number,
    tool: PeerCursorTool,
    buildingId = 0,
  ): boolean {
    if (
      !this.isConnected() ||
      this.socket === null ||
      this.slot < 1 ||
      this.role === 'spectator'
    ) {
      return false;
    }

    const isLeave =
      !Number.isInteger(tileX) ||
      !Number.isInteger(tileY) ||
      tileX < 0 ||
      tileY < 0 ||
      tileX >= this.config.width ||
      tileY >= this.config.height;
    const normX = isLeave ? -1 : tileX;
    const normY = isLeave ? -1 : tileY;
    const normTool: PeerCursorTool = isLeave ? 'inspect' : tool;
    const normBuilding = isLeave || normTool !== 'place' ? 0 : buildingId & 0xff;

    if (
      normX === this.lastSentCursorTileX &&
      normY === this.lastSentCursorTileY &&
      normTool === this.lastSentCursorTool &&
      normBuilding === this.lastSentCursorBuildingId
    ) {
      this.clearPendingCursorTimerOnly();
      return false;
    }

    const payload: ClientCursorPayload = {
      tool: normTool,
      buildingId: normBuilding,
      tileX: normX,
      tileY: normY,
    };

    if (isLeave || this.cursorThrottleMs === 0) {
      this.clearPendingCursorTimerOnly();
      return this.dispatchCursorPayloadNow(payload, performance.now());
    }

    const now = performance.now();
    const elapsed = now - this.lastCursorSendAtMs;
    if (elapsed >= this.cursorThrottleMs) {
      this.clearPendingCursorTimerOnly();
      return this.dispatchCursorPayloadNow(payload, now);
    }

    this.queuedCursor = payload;
    if (this.cursorThrottleTimer === null) {
      const delay = Math.max(1, Math.ceil(this.cursorThrottleMs - elapsed));
      this.cursorThrottleTimer = setTimeout(() => {
        this.cursorThrottleTimer = null;
        const pending = this.queuedCursor;
        this.queuedCursor = null;
        if (
          pending === null ||
          this.disposed ||
          !this.isConnected() ||
          this.socket === null ||
          this.slot < 1 ||
          this.role === 'spectator'
        ) {
          return;
        }
        this.dispatchCursorPayloadNow(pending, performance.now());
      }, delay);
    }
    return true;
  }

  /**
   * Export live Snapshot v6 bytes from `WorkerHost.exportState()` and upload
   * to `RoomDO` for `inspectSnapshotHeader` validation and SQLite persistence.
   */
  public async uploadSnapshotNow(): Promise<boolean> {
    if (
      !this.isConnected() ||
      this.socket === null ||
      this.slot < 1 ||
      this.role === 'spectator' ||
      this.uploadInFlight
    ) {
      return false;
    }

    this.uploadInFlight = true;
    try {
      const exported = await this.host.exportState();
      if (
        this.disposed ||
        !this.isConnected() ||
        this.socket === null ||
        (exported.branchId >>> 0) !== this.branchId
      ) {
        return false;
      }

      // Send matching heartbeat right before snapshot upload so RoomDO always has local hash truth
      this.socket.send(
        encodeClientHeartbeatFrame({
          branchId: exported.branchId,
          tick: exported.tick,
          matchStatus: this.matchStatus,
          hashes: exported.hashes,
        }),
      );

      this.socket.send(
        encodeClientSnapshotUploadFrame({
          branchId: exported.branchId,
          tick: exported.tick,
          rootHash: exported.hashes.root,
          stateBlob: exported.snapshot,
        }),
      );
      this.lastUploadedSnapshotTick = exported.tick;
      return true;
    } finally {
      this.uploadInFlight = false;
    }
  }

  /**
   * Assemble a full tick-0 verifiable `.swmr` replay for any co-op peer — including
   * late joiners hydrated from a mid-match Snapshot v6 (`minReplayableTick > 0`) — by
   * fetching sparse `1..T` `tick_commands` via `/catchup?ignoreSnapshots=1`, filtering
   * strictly to `1..exported.tick`, and pairing with verified local Worker `hashes.root`.
   */
  public async exportFullSwmrReplay(): Promise<ExportedRoomSwmrReplay> {
    const activeRoomId = this.roomId;
    if (activeRoomId === null) {
      throw new Error('Not connected to a room');
    }

    const exported = await this.host.exportState({ includeCommands: true });
    const finalTick = exported.tick >>> 0;
    const exportedBranch = exported.branchId >>> 0;

    if (exported.minReplayableTick === 0) {
      return {
        bytes: exportSwmrReplayFromState(exported),
        seed: this.seed >>> 0,
        tick: finalTick,
        branchId: exportedBranch,
        usedCatchupHistory: false,
      };
    }

    const bundle = await this.fetchCatchupBundle(activeRoomId, true);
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

    const commands: SwarmCommand[] = [];
    for (let i = 0; i < bundle.tickCommands.length; i++) {
      const row = bundle.tickCommands[i];
      if (row === undefined) continue;
      const tick = row.tick >>> 0;
      if (tick < 1 || tick > finalTick) {
        continue;
      }
      const tickCmds = decodeTickCommands(row.commandsBlob, tick, bundle.config);
      for (let j = 0; j < tickCmds.length; j++) {
        const cmd = tickCmds[j];
        if (cmd !== undefined) {
          commands.push(cmd);
        }
      }
    }

    const bytes = encodeSwmrReplay({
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

  /**
   * Build a complete desync/repro diagnostic bundle combining `RoomDO`'s `0..T`
   * canonical command stream & diverging peer `SubsystemHashes` with local `WorkerHost.exportState()`.
   */
  public async exportDesyncBugBundle(): Promise<ClientDiagnosticBugBundle> {
    if (this.roomId === null) {
      throw new Error('Not connected to a room');
    }
    const res = await this.fetchFn(
      `${this.baseOrigin}/api/rooms/${encodeURIComponent(this.roomId)}/bug-bundle`,
    );
    if (!res.ok) {
      throw new Error(`Failed to fetch room bug bundle (${res.status})`);
    }
    const serverBundle = parseRoomBugBundleChecked(await res.json());

    const sample = this.latestHashes;
    let localHashes =
      sample !== null && sample.branchId === this.branchId ? sample.hashes : null;
    let localTick =
      sample !== null && sample.branchId === this.branchId
        ? sample.tick
        : this.appliedTick;
    let localBranch = this.branchId;
    try {
      const exported = await this.host.exportState();
      localHashes = exported.hashes;
      localTick = exported.tick;
      localBranch = exported.branchId;
    } catch {
      // Fall back to latest observed frame telemetry if Worker is mid-reset
    }

    return {
      exportedAtIso: new Date().toISOString(),
      clientSlot: this.slot,
      clientTick: localTick,
      clientBranchId: localBranch,
      clientHashes: localHashes,
      desyncSubsystem:
        this.desyncAlert?.subsystem ?? serverBundle.desync?.subsystem ?? null,
      serverBundle,
    };
  }

  // --- Internal Hydration, Jitter Buffer & Frame Handlers ---

  private async fetchCatchupBundle(
    roomId: string,
    ignoreSnapshots: boolean,
    fromTick?: number,
  ): Promise<RoomCatchupBundle> {
    const url = new URL(
      `${this.baseOrigin}/api/rooms/${encodeURIComponent(roomId)}/catchup`,
    );
    if (ignoreSnapshots) {
      url.searchParams.set('ignoreSnapshots', '1');
    }
    if (fromTick !== undefined) {
      url.searchParams.set('fromTick', String(fromTick));
    }
    const res = await this.fetchFn(url.toString());
    if (!res.ok) {
      throw new Error(`Failed to fetch catch-up bundle (${res.status})`);
    }
    const buf = await res.arrayBuffer();
    return decodeCatchupBundle(new Uint8Array(buf));
  }

  private async hydrateWorkerFromBundle(
    roomId: string,
    bundle: RoomCatchupBundle,
    epoch: number,
  ): Promise<void> {
    this.seed = bundle.seed;
    this.config = bundle.config;
    this.branchId = bundle.branchId;
    this.serverTick = bundle.currentTick;
    this.paused = bundle.paused;
    this.pausedBySlot = bundle.paused ? (bundle.pausedBySlot ?? 0) : 0;
    this.matchStatus = bundle.matchStatus;
    this.latestSafeSpots = deduplicateSafeSpots(bundle.safeSpots);
    if (bundle.players !== undefined && bundle.players.length > 0) {
      this.players = [...bundle.players];
    }
    if (bundle.spectatorCount !== undefined) {
      this.spectatorCount = bundle.spectatorCount;
    }
    if (bundle.rewindProposal !== undefined) {
      this.rewindProposal =
        bundle.rewindProposal === null
          ? null
          : {
              proposerSlot: bundle.rewindProposal.proposerSlot,
              votesRequired: bundle.rewindProposal.votesRequired,
              votedMask: bundle.rewindProposal.votedMask,
              ...(bundle.rewindProposal.declinedMask !== 0
                ? { declinedMask: bundle.rewindProposal.declinedMask }
                : {}),
              ...(bundle.rewindProposal.pause !== undefined
                ? { pause: bundle.rewindProposal.pause }
                : {}),
              ...(bundle.rewindProposal.reason !== undefined
                ? { reason: bundle.rewindProposal.reason }
                : {}),
              branchId: bundle.rewindProposal.branchId,
              targetTick: bundle.rewindProposal.targetTick,
            };
    }
    this.lastHeartbeatTick = -1;
    this.lastUploadedSnapshotTick = -1;
    this.lastReportedMatchStatus = bundle.matchStatus;
    this.latestHashes = null;
    this.clearJitterQueue();
    this.clearPendingBlueprints();
    this.clearTeammateCursors();

    this.onSessionConfig?.(bundle.seed, bundle.config);

    if (bundle.snapshot !== null) {
      const snap = bundle.snapshot;
      const catchupTicks = expandCatchupTickEntries(bundle, snap.tick);
      try {
        await this.runGatedHydration(() =>
          this.host.initFromSnapshot(bundle.seed, bundle.config, {
            snapshotTick: snap.tick,
            snapshot: snap.stateBlob,
            expectedRootHash: snap.rootHash,
            branchId: bundle.branchId,
            catchupTicks,
            clockMode: 'remote',
            paused: bundle.paused,
          }),
        );
        this.hydratedSnapshotTick = snap.tick;
        this.appliedTick = bundle.currentTick;
        if (bundle.paused && (bundle.pendingCommands?.length ?? 0) > 0) {
          this.applyAuthoritativePausedCommands(bundle.pendingCommands ?? []);
        }
        return;
      } catch (snapErr: unknown) {
        // Peer snapshot failed expectedRootHash or deserialize validation ->
        // automatically fall back to trustless tick-0 command stream replay!
        if (epoch !== this.connectionEpoch) return;
        if (this.socket === null) {
          throw snapErr;
        }
        this.usedSnapshotFallback = true;
        const fallbackBundle = await this.fetchCatchupBundle(roomId, true);
        if (epoch !== this.connectionEpoch || this.socket === null) return;
        await this.hydrateFromTickZero(fallbackBundle);
        if (
          fallbackBundle.paused &&
          (fallbackBundle.pendingCommands?.length ?? 0) > 0
        ) {
          this.applyAuthoritativePausedCommands(fallbackBundle.pendingCommands ?? []);
        }
        return;
      }
    }

    await this.hydrateFromTickZero(bundle);
    if (bundle.paused && (bundle.pendingCommands?.length ?? 0) > 0) {
      this.applyAuthoritativePausedCommands(bundle.pendingCommands ?? []);
    }
  }

  private async hydrateFromTickZero(bundle: RoomCatchupBundle): Promise<void> {
    this.latestHashes = null;
    await this.runGatedHydration(() =>
      this.host.init(bundle.seed, bundle.config, {
        clockMode: 'remote',
        paused: bundle.paused,
      }),
    );
    if (bundle.branchId > 0) {
      this.latestHashes = null;
      this.host.pushRemoteBranch(bundle.branchId, 0, bundle.paused);
    }
    if (bundle.currentTick > 0) {
      this.latestHashes = null;
      const entries = expandCatchupTickEntries(bundle, 0);
      this.host.pushRemoteCatchup(bundle.branchId, entries);
    }
    this.hydratedSnapshotTick = null;
    this.appliedTick = bundle.currentTick;
  }

  private runGatedHydration(startSessionFn: () => number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const outcome: {
        state: 'pending' | 'resolved' | 'rejected';
        error: Error | null;
      } = {
        state: 'pending',
        error: null,
      };
      let gateRef: PendingHydrationGate | null = null;

      const prevSession = this.host.getTelemetry()?.sessionId ?? 0;
      const predictedSession = ((prevSession + 1) >>> 0) || 1;
      const activeGate: PendingHydrationGate = {
        expectedSessionId: predictedSession,
        settled: false,
        resolve: () => {
          if (gateRef !== null) {
            resolve();
          } else {
            outcome.state = 'resolved';
          }
        },
        reject: (err) => {
          if (gateRef !== null) {
            reject(err);
          } else {
            outcome.state = 'rejected';
            outcome.error = err;
          }
        },
      };
      this.hydrationGate = activeGate;

      let actualSessionId: number;
      try {
        actualSessionId = startSessionFn();
      } catch (err: unknown) {
        this.hydrationGate = null;
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }

      if (activeGate.settled) {
        this.hydrationGate = null;
        if (outcome.state === 'resolved') {
          resolve();
        } else if (outcome.error !== null) {
          reject(outcome.error);
        }
        return;
      }

      gateRef = {
        expectedSessionId: actualSessionId,
        settled: false,
        resolve,
        reject,
      };
      this.hydrationGate = gateRef;
    });
  }

  private handleRawSocketMessage(data: ArrayBuffer | Uint8Array | string): void {
    if (typeof data === 'string') {
      return;
    }
    if (this.phase !== 'connected' && !this.hydrating) {
      return;
    }
    const bytes = toUint8Array(data);
    if (this.hydrating) {
      this.preHydrationFrames.push(bytes);
      return;
    }
    this.processDecodedServerFrame(bytes);
  }

  private processDecodedServerFrame(bytes: Uint8Array): void {
    let frame;
    try {
      frame = decodeServerWsFrame(bytes, this.config);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.reportError(`Invalid server frame: ${msg}`);
      return;
    }

    switch (frame.type) {
      case 'welcome': {
        this.slot = frame.slot;
        this.role = frame.role;
        this.connectedMask = frame.connectedMask;
        this.uploaderSlot = frame.uploaderSlot;
        const isStaleTimeline =
          frame.branchId < this.branchId ||
          (frame.branchId === this.branchId && frame.currentTick < this.serverTick);
        if (!isStaleTimeline) {
          this.branchId = frame.branchId;
          this.paused = frame.paused;
          this.pausedBySlot = frame.paused ? (frame.pausedBySlot ?? 0) : 0;
          this.matchStatus = frame.matchStatus;
          if (frame.currentTick > this.serverTick) {
            this.serverTick = frame.currentTick;
          }
          this.host.setPaused(frame.paused);
        }
        this.emitState();
        return;
      }

      case 'tick': {
        if (frame.branchId !== this.branchId) {
          return;
        }
        if (frame.tick > this.serverTick) {
          this.serverTick = frame.tick;
        }
        this.enqueueJitterTick(frame.tick, frame.commands);
        return;
      }

      case 'pauseState': {
        if (frame.branchId !== this.branchId) {
          return;
        }
        this.paused = frame.paused;
        this.pausedBySlot = frame.paused ? frame.actorSlot : 0;
        this.matchStatus = frame.matchStatus;
        if (frame.currentTick > this.serverTick) {
          this.serverTick = frame.currentTick;
        }
        if (frame.paused) {
          // Drain buffered ticks immediately so all paused peers settle on exact currentTick
          this.flushAllJitterTicks();
        } else {
          // Transition shared paused blueprints into tick-expiring jitter ghosts so they never flicker on unpause
          this.promotePausedBlueprintsForLiveDrain();
        }
        this.host.setPaused(frame.paused);
        this.emitState();
        return;
      }

      case 'rewindProposal': {
        if (frame.branchId !== this.branchId) {
          return;
        }
        this.rewindProposal = frame.cancelled === true ? null : frame;
        this.emitState();
        return;
      }

      case 'remoteBranch': {
        if (frame.branchId <= this.branchId) {
          return;
        }
        this.applyAuthoritativeRemoteBranch(
          frame.branchId,
          frame.targetTick,
          frame.paused,
          frame.actorSlot,
        );
        return;
      }

      case 'peerRoster': {
        if (frame.branchId !== this.branchId) {
          return;
        }
        this.connectedMask = frame.connectedMask;
        this.uploaderSlot = frame.uploaderSlot;
        if (frame.currentTick > this.serverTick) {
          this.serverTick = frame.currentTick;
        }
        this.emitState();
        return;
      }

      case 'safeSpot': {
        if (
          frame.branchId !== this.branchId ||
          this.latestSafeSpots.some((existing) => existing.id === frame.safeSpotId)
        ) {
          return;
        }
        const spot: RoomSafeSpotRecord = {
          id: frame.safeSpotId,
          branchId: frame.branchId,
          tick: frame.tick,
          reason: `disconnect:slot-${frame.disconnectedSlot}`,
          createdAt: Date.now(),
        };
        this.latestSafeSpots = [spot, ...this.latestSafeSpots].slice(
          0,
          NET_TUNING.maxSafeSpots,
        );
        this.emitState();
        return;
      }

      case 'desyncAlert': {
        if (frame.branchId !== this.branchId) {
          return;
        }
        this.desyncAlert = frame;
        this.paused = true;
        this.pausedBySlot = 0;
        this.flushAllJitterTicks();
        this.host.setPaused(true);
        const msg = `Desync detected at tick ${frame.tick} (${frame.subsystem}: slot #${frame.slotA} vs #${frame.slotB})`;
        this.reportError(msg);
        return;
      }

      case 'error': {
        this.reportError(frame.message);
        return;
      }

      case 'hashCheck': {
        const sample = this.latestHashes;
        if (
          frame.branchId !== this.branchId ||
          this.socket === null ||
          this.slot < 1 ||
          this.role === 'spectator' ||
          sample === null ||
          sample.branchId !== frame.branchId ||
          sample.tick !== frame.tick ||
          this.appliedTick !== frame.tick
        ) {
          return;
        }
        this.lastHeartbeatTick = sample.tick;
        this.lastReportedMatchStatus = this.matchStatus;
        this.socket.send(
          encodeClientHeartbeatFrame({
            branchId: sample.branchId,
            tick: sample.tick,
            matchStatus: this.matchStatus,
            hashes: sample.hashes,
          }),
        );
        return;
      }

      case 'playerDirectory': {
        if (frame.branchId !== this.branchId) {
          return;
        }
        this.spectatorCount = frame.spectatorCount;
        this.players = [...frame.players];
        this.refreshDisplayNamesInOverlays();
        this.emitState();
        return;
      }

      case 'pendingCommands': {
        if (frame.branchId !== this.branchId || frame.tick <= this.appliedTick) {
          return;
        }
        this.applyAuthoritativePausedCommands(frame.commands);
        return;
      }

      case 'peerCursor': {
        if (frame.slot === this.slot || frame.slot < 1) {
          return;
        }
        if (
          frame.tileX < 0 ||
          frame.tileY < 0 ||
          frame.tileX >= this.config.width ||
          frame.tileY >= this.config.height
        ) {
          if (this.teammateCursors.delete(frame.slot)) {
            this.onTeammateCursorsChange?.(this.getTeammateCursors());
          }
          return;
        }
        this.teammateCursors.set(frame.slot, {
          slot: frame.slot,
          displayName: this.resolvePlayerName(frame.slot),
          tool: frame.tool,
          buildingId: frame.buildingId,
          tileX: frame.tileX,
          tileY: frame.tileY,
          updatedAtMs: performance.now(),
        });
        this.onTeammateCursorsChange?.(this.getTeammateCursors());
        return;
      }

      case 'safeSpotDismissed': {
        if (frame.branchId !== this.branchId) {
          return;
        }
        const filtered = this.latestSafeSpots.filter(
          (spot) => spot.id !== frame.safeSpotId,
        );
        if (filtered.length !== this.latestSafeSpots.length) {
          this.latestSafeSpots = filtered;
          this.emitState();
        }
        return;
      }

      case 'roomReset': {
        if (frame.branchId <= this.branchId) {
          return;
        }
        this.applyAuthoritativeRoomReset(frame);
        return;
      }
    }
  }

  private applyAuthoritativeRoomReset(frame: {
    readonly actorSlot: number;
    readonly paused: boolean;
    readonly seed: number;
    readonly branchId: number;
    readonly config: SwarmSimConfig;
  }): void {
    this.seed = frame.seed;
    this.config = frame.config;
    this.branchId = frame.branchId;
    this.serverTick = 0;
    this.appliedTick = 0;
    this.paused = frame.paused;
    this.pausedBySlot = frame.paused && frame.actorSlot >= 1 ? frame.actorSlot : 0;
    this.matchStatus = MATCH_STATUS_ACTIVE;
    this.usedSnapshotFallback = false;
    this.hydratedSnapshotTick = null;
    this.latestSafeSpots = [];
    this.rewindProposal = null;
    this.desyncAlert = null;
    this.lastHeartbeatTick = -1;
    this.lastUploadedSnapshotTick = -1;
    this.lastReportedMatchStatus = MATCH_STATUS_ACTIVE;
    this.latestHashes = null;
    this.clearJitterQueue();
    this.clearPendingBlueprints();
    this.clearCursorThrottleState();
    this.clearTeammateCursors();

    this.onSessionConfig?.(frame.seed, frame.config);

    this.host.init(frame.seed, frame.config, {
      clockMode: 'remote',
      paused: frame.paused,
    });
    if (frame.branchId > 0) {
      this.host.pushRemoteBranch(frame.branchId, 0, frame.paused);
    }

    this.emitState();
  }

  private applyAuthoritativeRemoteBranch(
    nextBranchId: number,
    targetTick: number,
    paused: boolean,
    actorSlot: number,
  ): void {
    this.branchId = nextBranchId;
    this.serverTick = targetTick;
    this.paused = paused;
    this.pausedBySlot = paused && actorSlot >= 1 ? actorSlot : 0;
    this.matchStatus = MATCH_STATUS_ACTIVE;
    this.rewindProposal = null;
    this.desyncAlert = null;
    this.lastHeartbeatTick = -1;
    this.lastUploadedSnapshotTick = -1;
    this.lastReportedMatchStatus = MATCH_STATUS_ACTIVE;
    this.latestHashes = null;
    this.latestSafeSpots = this.latestSafeSpots
      .filter((spot) => spot.tick < targetTick)
      .map((spot) => ({ ...spot, branchId: nextBranchId }));
    this.clearJitterQueue();
    this.clearPendingBlueprints();

    const tel = this.host.getTelemetry();
    const canBranchLocally =
      tel !== null &&
      targetTick >= tel.minReplayableTick &&
      targetTick <= tel.maxRecordedTick;

    if (canBranchLocally) {
      this.host.pushRemoteBranch(nextBranchId, targetTick, paused);
      this.appliedTick = targetTick;
      this.emitState();
      return;
    }

    // Late-joining peer rewound prior to its local snapshot floor -> re-hydrate from catch-up endpoint
    const activeRoom = this.roomId;
    const epoch = this.connectionEpoch;
    if (activeRoom !== null) {
      this.hydrating = true;
      this.preHydrationFrames = [];
      void this.fetchCatchupBundle(activeRoom, false)
        .then(async (bundle) => {
          if (epoch !== this.connectionEpoch) return;
          await this.hydrateWorkerFromBundle(activeRoom, bundle, epoch);
          if (epoch !== this.connectionEpoch) return;
          this.hydrating = false;
          const queued = this.preHydrationFrames;
          this.preHydrationFrames = [];
          for (let i = 0; i < queued.length; i++) {
            const raw = queued[i];
            if (raw !== undefined) {
              this.processDecodedServerFrame(raw);
            }
          }
          this.emitState();
        })
        .catch((err: unknown) => {
          if (epoch !== this.connectionEpoch) return;
          this.hydrating = false;
          this.preHydrationFrames = [];
          const msg = err instanceof Error ? err.message : String(err);
          this.reportError(`Rewind re-hydration failed: ${msg}`);
        });
    }
  }

  private enqueueJitterTick(
    tick: number,
    commands: readonly SwarmCommand[],
  ): void {
    const lastQueued = this.jitterQueue[this.jitterQueue.length - 1]?.tick ?? this.appliedTick;
    if (tick <= lastQueued) {
      return;
    }
    this.jitterQueue.push({ tick, commands });

    if (this.jitterBufferTicks === 0 || this.paused) {
      this.flushAllJitterTicks();
      return;
    }

    if (!this.jitterCushionPrimed) {
      if (this.jitterQueue.length >= this.jitterBufferTicks) {
        this.jitterCushionPrimed = true;
        this.scheduleJitterDrain();
      }
      return;
    }

    // If network burst exceeded cushion + 2 ticks, batch-drain excess immediately
    if (this.jitterQueue.length > this.jitterBufferTicks + 2) {
      const drainCount = this.jitterQueue.length - this.jitterBufferTicks;
      const batch = this.jitterQueue.splice(0, drainCount);
      for (let i = 0; i < batch.length; i++) {
        const entry = batch[i];
        if (entry !== undefined) {
          this.handleDrainedTickCommands(entry.commands);
        }
      }
      this.host.pushRemoteCatchup(this.branchId, batch);
    }
    this.scheduleJitterDrain();
  }

  private scheduleJitterDrain(): void {
    if (this.jitterTimer !== null || this.jitterQueue.length === 0) {
      return;
    }
    this.jitterTimer = setTimeout(() => {
      this.jitterTimer = null;
      if (this.disposed || this.jitterQueue.length === 0) {
        this.jitterCushionPrimed = false;
        return;
      }
      const next = this.jitterQueue.shift();
      if (next !== undefined) {
        this.handleDrainedTickCommands(next.commands);
        this.host.pushRemoteTick(this.branchId, next.tick, next.commands);
      }
      if (this.jitterQueue.length > 0) {
        this.scheduleJitterDrain();
      } else {
        this.jitterCushionPrimed = false;
      }
    }, SIM_TICK_MS);
  }

  private flushAllJitterTicks(): void {
    this.clearJitterTimer();
    this.jitterCushionPrimed = false;
    if (this.jitterQueue.length === 0) {
      return;
    }
    const batch = this.jitterQueue;
    this.jitterQueue = [];
    for (let i = 0; i < batch.length; i++) {
      const entry = batch[i];
      if (entry !== undefined) {
        this.handleDrainedTickCommands(entry.commands);
      }
    }
    if (batch.length === 1 && batch[0] !== undefined) {
      this.host.pushRemoteTick(this.branchId, batch[0].tick, batch[0].commands);
    } else {
      this.host.pushRemoteCatchup(this.branchId, batch);
    }
  }

  private clearJitterQueue(): void {
    this.clearJitterTimer();
    this.jitterCushionPrimed = false;
    this.jitterQueue = [];
  }

  private clearJitterTimer(): void {
    if (this.jitterTimer !== null) {
      clearTimeout(this.jitterTimer);
      this.jitterTimer = null;
    }
  }

  private handleDrainedTickCommands(commands: readonly SwarmCommand[]): void {
    this.clearBlueprintsConfirmedByCommands(commands);
    if (this.onPlacementFlashes === undefined || commands.length === 0) {
      return;
    }
    const flashes: PlacementFlashEvent[] = [];
    for (let i = 0; i < commands.length; i++) {
      const cmd = commands[i];
      if (cmd === undefined) continue;
      if (cmd.kind === CMD_PLACE_BUILDING && cmd.playerId >= 1) {
        flashes.push({
          tileX: cmd.tileX,
          tileY: cmd.tileY,
          playerId: cmd.playerId,
          buildingId: coercePlaceableBuildingId(cmd.arg0),
        });
      }
    }
    if (flashes.length > 0) {
      this.onPlacementFlashes(flashes);
    }
  }

  private applyAuthoritativePausedCommands(commands: readonly SwarmCommand[]): void {
    const pausedList: PendingBlueprint[] = [];
    const pausedTiles = new Set<string>();

    for (let i = 0; i < commands.length; i++) {
      const cmd = commands[i];
      if (cmd === undefined) continue;
      if (cmd.kind !== CMD_PLACE_BUILDING && cmd.kind !== CMD_REMOVE_BUILDING) {
        continue;
      }
      const tool: BlueprintToolMode =
        cmd.kind === CMD_PLACE_BUILDING ? 'place' : 'remove';
      const buildingId =
        cmd.kind === CMD_PLACE_BUILDING
          ? coercePlaceableBuildingId(cmd.arg0)
          : BUILDING_WALL;
      const key = `${cmd.tileX},${cmd.tileY}`;
      pausedTiles.add(key);
      // If both remove + place exist on the same tile, keep the latest visual blueprint state
      const existingIdx = pausedList.findIndex(
        (item) => item.tileX === cmd.tileX && item.tileY === cmd.tileY,
      );
      const bp: PendingBlueprint = {
        tileX: cmd.tileX,
        tileY: cmd.tileY,
        tool,
        buildingId,
        playerId: cmd.playerId,
        plannerName: this.resolvePlayerName(cmd.playerId),
        paused: true,
        createdTick: this.appliedTick,
        expiresAtTick: Number.MAX_SAFE_INTEGER,
      };
      if (existingIdx !== -1) {
        pausedList[existingIdx] = bp;
      } else {
        pausedList.push(bp);
      }
    }

    const retainedLive = this.pendingBlueprints.filter(
      (bp) => !bp.paused && !pausedTiles.has(`${bp.tileX},${bp.tileY}`),
    );
    this.pendingBlueprints = [...retainedLive, ...pausedList];
    this.onPendingBlueprintsChange?.(this.pendingBlueprints);
  }

  private promotePausedBlueprintsForLiveDrain(): void {
    let changed = false;
    const ttlExpiry = this.appliedTick + NET_TUNING.pendingBlueprintTtlTicks;
    const next = this.pendingBlueprints.map((bp) => {
      if (!bp.paused) return bp;
      changed = true;
      return {
        ...bp,
        paused: false,
        expiresAtTick: ttlExpiry,
      };
    });
    if (changed) {
      this.pendingBlueprints = next;
      this.onPendingBlueprintsChange?.(this.pendingBlueprints);
    }
  }

  private refreshDisplayNamesInOverlays(): void {
    if (this.pendingBlueprints.length > 0) {
      let bpChanged = false;
      const nextBps = this.pendingBlueprints.map((bp) => {
        const nextName = this.resolvePlayerName(bp.playerId);
        if (nextName === bp.plannerName) return bp;
        bpChanged = true;
        return { ...bp, plannerName: nextName };
      });
      if (bpChanged) {
        this.pendingBlueprints = nextBps;
        this.onPendingBlueprintsChange?.(this.pendingBlueprints);
      }
    }
    if (this.teammateCursors.size > 0) {
      let cursorChanged = false;
      for (const [slot, cur] of this.teammateCursors.entries()) {
        const nextName = this.resolvePlayerName(slot);
        if (nextName !== cur.displayName) {
          this.teammateCursors.set(slot, { ...cur, displayName: nextName });
          cursorChanged = true;
        }
      }
      if (cursorChanged) {
        this.onTeammateCursorsChange?.(this.getTeammateCursors());
      }
    }
  }

  private dispatchCursorPayloadNow(
    payload: ClientCursorPayload,
    nowMs: number,
  ): boolean {
    if (
      !this.isConnected() ||
      this.socket === null ||
      this.slot < 1 ||
      this.role === 'spectator'
    ) {
      return false;
    }
    this.lastCursorSendAtMs = nowMs;
    this.lastSentCursorTileX = payload.tileX;
    this.lastSentCursorTileY = payload.tileY;
    this.lastSentCursorTool = payload.tool;
    this.lastSentCursorBuildingId = payload.buildingId;
    this.socket.send(encodeClientCursorFrame(payload));
    return true;
  }

  private clearPendingCursorTimerOnly(): void {
    this.queuedCursor = null;
    if (this.cursorThrottleTimer !== null) {
      clearTimeout(this.cursorThrottleTimer);
      this.cursorThrottleTimer = null;
    }
  }

  private clearCursorThrottleState(): void {
    this.clearPendingCursorTimerOnly();
    this.lastCursorSendAtMs = -Infinity;
    this.lastSentCursorTileX = -1;
    this.lastSentCursorTileY = -1;
    this.lastSentCursorTool = 'inspect';
    this.lastSentCursorBuildingId = 0;
  }

  private clearTeammateCursors(): void {
    if (this.teammateCursors.size === 0) {
      return;
    }
    this.teammateCursors.clear();
    this.onTeammateCursorsChange?.([]);
  }

  private recordPendingBlueprint(bp: PendingBlueprint): void {
    const filtered = this.pendingBlueprints.filter(
      (item) => item.tileX !== bp.tileX || item.tileY !== bp.tileY,
    );
    filtered.push(bp);
    this.pendingBlueprints = filtered;
    this.onPendingBlueprintsChange?.(this.pendingBlueprints);
  }

  private clearBlueprintsConfirmedByCommands(
    commands: readonly SwarmCommand[],
  ): void {
    if (this.pendingBlueprints.length === 0 || commands.length === 0) {
      return;
    }
    let changed = false;
    const next = this.pendingBlueprints.filter((bp) => {
      for (let i = 0; i < commands.length; i++) {
        const cmd = commands[i];
        if (cmd === undefined) continue;
        if (
          (cmd.kind === CMD_PLACE_BUILDING || cmd.kind === CMD_REMOVE_BUILDING) &&
          cmd.tileX === bp.tileX &&
          cmd.tileY === bp.tileY
        ) {
          changed = true;
          return false;
        }
      }
      return true;
    });
    if (changed) {
      this.pendingBlueprints = next;
      this.onPendingBlueprintsChange?.(this.pendingBlueprints);
    }
  }

  private pruneExpiredBlueprints(currentTick: number): void {
    if (this.pendingBlueprints.length === 0) {
      return;
    }
    const next = this.pendingBlueprints.filter(
      (bp) => bp.paused || currentTick < bp.expiresAtTick,
    );
    if (next.length !== this.pendingBlueprints.length) {
      this.pendingBlueprints = next;
      this.onPendingBlueprintsChange?.(this.pendingBlueprints);
    }
  }

  private clearPendingBlueprints(): void {
    if (this.pendingBlueprints.length === 0) {
      return;
    }
    this.pendingBlueprints = [];
    this.onPendingBlueprintsChange?.(this.pendingBlueprints);
  }

  private reportError(message: string): void {
    this.lastError = message;
    this.emitState();
    this.onError?.(message);
  }

  private ensureTabChannel(): TabBroadcastChannel | null {
    if (this.disposed) {
      return null;
    }
    if (this.tabChannelInitialized) {
      return this.tabChannel;
    }
    this.tabChannelInitialized = true;
    if (this.createTabChannel === undefined) {
      return null;
    }
    try {
      const ch = this.createTabChannel(TAB_SESSION_CHANNEL_NAME);
      if (ch !== null) {
        ch.addEventListener('message', this.tabChannelListener);
        this.tabChannel = ch;
      }
    } catch {
      this.tabChannel = null;
    }
    return this.tabChannel;
  }

  private closeTabChannel(): void {
    this.cancelPendingTabProbes();
    this.clearActiveTokenClaim();
    if (this.tabChannel !== null) {
      const ch = this.tabChannel;
      this.tabChannel = null;
      ch.removeEventListener('message', this.tabChannelListener);
      ch.close();
    }
  }

  private claimActiveToken(roomId: string, token: string, owned: boolean): void {
    this.ensureTabChannel();
    this.activeTokenRoomId = roomId;
    this.activeTokenFingerprint = fingerprintRoomToken(roomId, token);
    this.activeTokenOwned = owned;
  }

  private clearActiveTokenClaim(): void {
    this.activeTokenRoomId = null;
    this.activeTokenFingerprint = null;
    this.activeTokenOwned = false;
  }

  private cancelPendingTabProbes(): void {
    this.resolvePendingTabProbes(false);
  }

  private resolvePendingTabProbes(claimed: boolean): void {
    for (const entry of this.pendingTabProbes.values()) {
      clearTimeout(entry.timer);
      entry.resolve(claimed);
    }
    this.pendingTabProbes.clear();
  }

  private handleTabChannelMessage(raw: unknown): void {
    if (this.disposed || !isPlainRecord(raw)) {
      return;
    }
    const type = raw['type'];
    const senderTabId = raw['tabId'];
    const probeId = raw['probeId'];
    const roomId = raw['roomId'];
    const tokenFingerprint = raw['tokenFingerprint'];
    if (
      typeof senderTabId !== 'string' ||
      senderTabId === this.tabId ||
      typeof probeId !== 'string' ||
      typeof roomId !== 'string' ||
      typeof tokenFingerprint !== 'string'
    ) {
      return;
    }

    if (type === 'pf:token-probe') {
      if (
        this.activeTokenRoomId === roomId &&
        this.activeTokenFingerprint === tokenFingerprint
      ) {
        if (this.activeTokenOwned || this.tabId < senderTabId) {
          this.tabChannel?.postMessage({
            type: 'pf:token-claimed',
            probeId,
            tabId: this.tabId,
            roomId,
            tokenFingerprint,
          });
        } else {
          // Symmetric tie-break: a peer with a lower tabId is probing the same token;
          // yield our own in-flight probe even if it opened its channel after our probe fired.
          this.resolvePendingTabProbes(true);
          this.clearActiveTokenClaim();
        }
      }
      return;
    }

    if (type === 'pf:token-claimed') {
      const pending = this.pendingTabProbes.get(probeId);
      if (pending !== undefined) {
        clearTimeout(pending.timer);
        this.pendingTabProbes.delete(probeId);
        pending.resolve(true);
      }
    }
  }

  private probeStoredTokenInOtherTabs(
    roomId: string,
    token: string,
    epoch: number,
  ): Promise<boolean> {
    const channel = this.ensureTabChannel();
    if (channel === null) {
      return Promise.resolve(false);
    }
    const tokenFingerprint = fingerprintRoomToken(roomId, token);
    this.activeTokenRoomId = roomId;
    this.activeTokenFingerprint = tokenFingerprint;
    this.activeTokenOwned = false;

    const probeId = `${this.tabId}:${++this.tabProbeSeq}`;
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        if (this.pendingTabProbes.delete(probeId)) {
          resolve(false);
        }
      }, this.tabProbeTimeoutMs);

      this.pendingTabProbes.set(probeId, { resolve, timer });
      try {
        channel.postMessage({
          type: 'pf:token-probe',
          probeId,
          tabId: this.tabId,
          roomId,
          tokenFingerprint,
        });
      } catch {
        clearTimeout(timer);
        this.pendingTabProbes.delete(probeId);
        resolve(false);
      }
      if (epoch !== this.connectionEpoch) {
        clearTimeout(timer);
        this.pendingTabProbes.delete(probeId);
        resolve(false);
      }
    });
  }

  private clearActiveSessionState(
    options: {
      readonly closeSocketReason?: string;
      readonly gateRejectMessage?: string;
    } = {},
  ): void {
    this.cancelPendingTabProbes();
    this.clearActiveTokenClaim();
    this.clearJitterQueue();
    this.hydrating = false;
    this.preHydrationFrames = [];
    this.latestHashes = null;
    this.lastHeartbeatTick = -1;
    this.lastUploadedSnapshotTick = -1;
    if (this.hydrationGate !== null && !this.hydrationGate.settled) {
      this.hydrationGate.settled = true;
      const gate = this.hydrationGate;
      this.hydrationGate = null;
      if (options.gateRejectMessage !== undefined) {
        gate.reject(new Error(options.gateRejectMessage));
      }
    } else {
      this.hydrationGate = null;
    }
    if (this.socket !== null) {
      const sock = this.socket;
      this.socket = null;
      if (options.closeSocketReason !== undefined) {
        sock.close(1000, options.closeSocketReason);
      }
    }
    this.slot = 0;
    this.role = null;
    this.playerUid = null;
    this.connectedMask = 0;
    this.uploaderSlot = 0;
    this.pausedBySlot = 0;
    this.spectatorCount = 0;
    this.players = [];
    this.usedSnapshotFallback = false;
    this.hydratedSnapshotTick = null;
    this.rewindProposal = null;
    this.desyncAlert = null;
    this.clearCursorThrottleState();
    this.clearTeammateCursors();
    this.clearPendingBlueprints();
  }

  private disconnectInternal(emit: boolean): void {
    this.connectionEpoch++;
    this.clearActiveSessionState({
      closeSocketReason: 'Client left room',
      gateRejectMessage: 'RoomClient disconnected during hydration',
    });
    this.phase = 'disconnected';
    this.roomId = null;
    this.sessionToken = null;
    this.latestSafeSpots = [];
    this.lastError = null;
    if (emit) {
      this.emitState();
    }
  }

  private emitState(): void {
    if (!this.disposed) {
      this.onStateChange?.(this.getState());
    }
  }
}
