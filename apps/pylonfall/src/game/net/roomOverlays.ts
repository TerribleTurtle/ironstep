import {
  BUILDING_WALL,
  CMD_PLACE_BUILDING,
  CMD_REMOVE_BUILDING,
  PLACEABLE_BUILDING_IDS,
} from '../sim/config.ts';
import type { PlaceableBuildingId, SwarmCommand } from '../sim/config.ts';
import { NET_TUNING } from '@terribleturtles/ironstep/protocol';
import type {
  ClientCursorPayload,
  PeerCursorTool,
  ServerPeerCursorPayload,
} from './protocol.ts';
import type {
  BlueprintToolMode,
  PendingBlueprint,
  PlacementFlashEvent,
  TeammateCursorState,
} from './overlayTypes.ts';

export const DEFAULT_CURSOR_THROTTLE_MS = 165 as const;
export const MAX_PEER_HINT_BLUEPRINT_LEAD_TICKS: number =
  NET_TUNING.pendingOverlayTtlTicks * 2;
export const MAX_PEER_HINT_BLUEPRINTS_PER_SLOT = 32 as const;

export function coercePlaceableBuildingId(raw: number): PlaceableBuildingId {
  return PLACEABLE_BUILDING_IDS.find((id) => id === raw) ?? BUILDING_WALL;
}

export interface RoomOverlaysOptions {
  readonly cursorThrottleMs?: number | undefined;
  readonly resolvePlayerName: (slot: number) => string;
  readonly dispatchCursorFrame: (payload: ClientCursorPayload) => boolean;
  readonly onPendingBlueprintsChange?:
    | ((blueprints: readonly PendingBlueprint[]) => void)
    | undefined;
  readonly onTeammateCursorsChange?:
    | ((cursors: readonly TeammateCursorState[]) => void)
    | undefined;
  readonly onPlacementFlashes?:
    | ((flashes: readonly PlacementFlashEvent[]) => void)
    | undefined;
}

/**
 * Render-only multiplayer overlay state (pending blueprint ghosts, teammate
 * hover cursors, outbound cursor throttle, and drained-tick placement flashes).
 */
export class RoomOverlays {
  private readonly cursorThrottleMs: number;
  private readonly resolvePlayerName: (slot: number) => string;
  private readonly dispatchCursorFrame: (payload: ClientCursorPayload) => boolean;
  private readonly onPendingBlueprintsChange:
    | ((blueprints: readonly PendingBlueprint[]) => void)
    | undefined;
  private readonly onTeammateCursorsChange:
    | ((cursors: readonly TeammateCursorState[]) => void)
    | undefined;
  private readonly onPlacementFlashes:
    | ((flashes: readonly PlacementFlashEvent[]) => void)
    | undefined;

  private pendingBlueprints: PendingBlueprint[] = [];
  private readonly teammateCursors = new Map<number, TeammateCursorState>();
  private cursorThrottleTimer: ReturnType<typeof setTimeout> | null = null;
  private queuedCursor: ClientCursorPayload | null = null;
  private lastCursorSendAtMs = -Infinity;
  private lastSentCursorTileX = -1;
  private lastSentCursorTileY = -1;
  private lastSentCursorTool: PeerCursorTool = 'inspect';
  private lastSentCursorBuildingId = 0;

  public constructor(options: RoomOverlaysOptions) {
    this.cursorThrottleMs = Math.max(
      0,
      options.cursorThrottleMs ?? DEFAULT_CURSOR_THROTTLE_MS,
    );
    this.resolvePlayerName = options.resolvePlayerName;
    this.dispatchCursorFrame = options.dispatchCursorFrame;
    this.onPendingBlueprintsChange = options.onPendingBlueprintsChange;
    this.onTeammateCursorsChange = options.onTeammateCursorsChange;
    this.onPlacementFlashes = options.onPlacementFlashes;
  }

  public getPendingBlueprints(): readonly PendingBlueprint[] {
    return this.pendingBlueprints;
  }

  public getTeammateCursors(): readonly TeammateCursorState[] {
    return [...this.teammateCursors.values()];
  }

  public sendCursorHover(
    tileX: number,
    tileY: number,
    tool: PeerCursorTool,
    buildingId: number,
    mapWidth: number,
    mapHeight: number,
  ): boolean {
    const isLeave =
      !Number.isInteger(tileX) ||
      !Number.isInteger(tileY) ||
      tileX < 0 ||
      tileY < 0 ||
      tileX >= mapWidth ||
      tileY >= mapHeight;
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
        if (pending === null) {
          return;
        }
        this.dispatchCursorPayloadNow(pending, performance.now());
      }, delay);
    }
    return true;
  }

  public applyPeerCursor(
    frame: ServerPeerCursorPayload,
    selfSlot: number,
    mapWidth: number,
    mapHeight: number,
  ): void {
    if (frame.slot === selfSlot || frame.slot < 1) {
      return;
    }
    if (
      frame.tileX < 0 ||
      frame.tileY < 0 ||
      frame.tileX >= mapWidth ||
      frame.tileY >= mapHeight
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
  }

  public recordLocalTileAction(
    tool: BlueprintToolMode,
    tileX: number,
    tileY: number,
    buildingId: PlaceableBuildingId,
    playerSlot: number,
    paused: boolean,
    appliedTick: number,
  ): void {
    if (paused && tool === 'remove') {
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
        return;
      }
    }

    this.recordPendingBlueprint({
      tileX,
      tileY,
      tool,
      buildingId,
      playerId: playerSlot,
      plannerName: this.resolvePlayerName(playerSlot),
      paused,
      createdTick: appliedTick,
      expiresAtTick: paused
        ? Number.MAX_SAFE_INTEGER
        : appliedTick + NET_TUNING.pendingOverlayTtlTicks,
    });
  }

  /**
   * Renders early (~0.5x RTT) teammate placement/removal ghosts delivered via
   * WebRTC P2P input hints (`0xd1`). Cleared automatically on `handleDrainedTickCommands`
   * when the canonical WS tick arrives, or pruned on TTL expiry.
   */
  public applyPeerInputHints(
    senderSlot: number,
    hintTick: number,
    commands: readonly SwarmCommand[],
    selfSlot: number,
    appliedTick: number,
  ): void {
    if (
      senderSlot < 1 ||
      senderSlot === selfSlot ||
      commands.length === 0 ||
      !Number.isInteger(hintTick) ||
      hintTick <= appliedTick ||
      hintTick > appliedTick + MAX_PEER_HINT_BLUEPRINT_LEAD_TICKS
    ) {
      return;
    }
    const baseTick = Math.min(
      Math.max(appliedTick, hintTick),
      appliedTick + NET_TUNING.pendingOverlayTtlTicks,
    );
    const expiresAtTick = baseTick + NET_TUNING.pendingOverlayTtlTicks;
    let next = this.pendingBlueprints;
    let changed = false;

    for (let i = 0; i < commands.length; i++) {
      const cmd = commands[i];
      if (cmd === undefined || cmd.playerId !== senderSlot) {
        continue;
      }
      if (cmd.kind !== CMD_PLACE_BUILDING && cmd.kind !== CMD_REMOVE_BUILDING) {
        continue;
      }
      if (
        !Number.isInteger(cmd.tileX) ||
        !Number.isInteger(cmd.tileY) ||
        cmd.tileX < 0 ||
        cmd.tileY < 0
      ) {
        continue;
      }
      const existingIdx = next.findIndex(
        (item) => item.tileX === cmd.tileX && item.tileY === cmd.tileY,
      );
      const existing = existingIdx !== -1 ? next[existingIdx] : undefined;
      if (
        existing !== undefined &&
        (existing.paused || existing.playerId !== senderSlot)
      ) {
        // Remote P2P hints must never overwrite local pending blueprints, paused authoritative
        // blueprints, or another teammate's pending blueprint on the same tile.
        continue;
      }

      const tool: BlueprintToolMode =
        cmd.kind === CMD_PLACE_BUILDING ? 'place' : 'remove';
      const buildingId =
        cmd.kind === CMD_PLACE_BUILDING
          ? coercePlaceableBuildingId(cmd.arg0)
          : BUILDING_WALL;

      if (!changed) {
        next = this.pendingBlueprints.slice();
        changed = true;
      }
      const bp: PendingBlueprint = {
        tileX: cmd.tileX,
        tileY: cmd.tileY,
        tool,
        buildingId,
        playerId: senderSlot,
        plannerName: this.resolvePlayerName(senderSlot),
        paused: false,
        createdTick: appliedTick,
        expiresAtTick,
      };
      if (existingIdx !== -1) {
        next[existingIdx] = bp;
      } else {
        let senderCount = 0;
        let oldestSenderIdx = -1;
        for (let j = 0; j < next.length; j++) {
          const item = next[j];
          if (item !== undefined && !item.paused && item.playerId === senderSlot) {
            senderCount += 1;
            if (oldestSenderIdx === -1) {
              oldestSenderIdx = j;
            }
          }
        }
        if (
          senderCount >= MAX_PEER_HINT_BLUEPRINTS_PER_SLOT &&
          oldestSenderIdx !== -1
        ) {
          next.splice(oldestSenderIdx, 1);
        }
        next.push(bp);
      }
    }

    if (changed) {
      this.pendingBlueprints = next;
      this.onPendingBlueprintsChange?.(this.pendingBlueprints);
    }
  }

  public handleDrainedTickCommands(commands: readonly SwarmCommand[]): void {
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

  public applyAuthoritativePausedCommands(
    commands: readonly SwarmCommand[],
    appliedTick: number,
  ): void {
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
        createdTick: appliedTick,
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

  public promotePausedBlueprintsForLiveDrain(appliedTick: number): void {
    let changed = false;
    const ttlExpiry = appliedTick + NET_TUNING.pendingOverlayTtlTicks;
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

  public pruneExpiredBlueprints(currentTick: number): void {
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

  public refreshDisplayNames(): void {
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

  public clearPendingBlueprints(): void {
    if (this.pendingBlueprints.length === 0) {
      return;
    }
    this.pendingBlueprints = [];
    this.onPendingBlueprintsChange?.(this.pendingBlueprints);
  }

  public clearTeammateCursors(): void {
    if (this.teammateCursors.size === 0) {
      return;
    }
    this.teammateCursors.clear();
    this.onTeammateCursorsChange?.([]);
  }

  public clearCursorThrottleState(): void {
    this.clearPendingCursorTimerOnly();
    this.lastCursorSendAtMs = -Infinity;
    this.lastSentCursorTileX = -1;
    this.lastSentCursorTileY = -1;
    this.lastSentCursorTool = 'inspect';
    this.lastSentCursorBuildingId = 0;
  }

  public clearAll(): void {
    this.clearCursorThrottleState();
    this.clearTeammateCursors();
    this.clearPendingBlueprints();
  }

  public clearPeerPendingBlueprints(senderSlot: number): void {
    if (this.pendingBlueprints.length === 0 || senderSlot < 1) {
      return;
    }
    const next = this.pendingBlueprints.filter(
      (bp) => bp.paused || bp.playerId !== senderSlot,
    );
    if (next.length !== this.pendingBlueprints.length) {
      this.pendingBlueprints = next;
      this.onPendingBlueprintsChange?.(this.pendingBlueprints);
    }
  }

  private dispatchCursorPayloadNow(
    payload: ClientCursorPayload,
    nowMs: number,
  ): boolean {
    if (!this.dispatchCursorFrame(payload)) {
      return false;
    }
    this.lastCursorSendAtMs = nowMs;
    this.lastSentCursorTileX = payload.tileX;
    this.lastSentCursorTileY = payload.tileY;
    this.lastSentCursorTool = payload.tool;
    this.lastSentCursorBuildingId = payload.buildingId;
    return true;
  }

  private clearPendingCursorTimerOnly(): void {
    this.queuedCursor = null;
    if (this.cursorThrottleTimer !== null) {
      clearTimeout(this.cursorThrottleTimer);
      this.cursorThrottleTimer = null;
    }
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
}
