import type { LockstepSyncMode } from '@terribleturtles/ironstep/net';
import { VisualErrorSmoother } from '@terribleturtles/ironstep/runtime';
import { Q10_SCALE } from '@terribleturtles/ironstep/sim';
import type { VirtualPacketEvent } from '../game/net/virtualRelay.ts';
import { LAB_ARENA_H, LAB_ARENA_W, LAB_MAX_PLAYERS, LAB_TICK_HZ } from '../game/sim/labSim.ts';
import type { LabHud, LabTickHz } from '../game/sim/labSim.ts';

export interface TrailSample {
  readonly x: number;
  readonly y: number;
}

export interface VisualBurst {
  readonly kind: 'score' | 'rewind' | 'desync';
  readonly pane: 'p1' | 'p2';
  readonly x: number;
  readonly y: number;
  readonly color: string;
  readonly pillBg: string;
  readonly pillFg: string;
  readonly label: string;
  readonly maxRadius: number;
  readonly startMs: number;
  readonly durationMs: number;
}

export interface FlyingPacket {
  readonly fromSlot: 1 | 2;
  readonly transport: 'ws' | 'p2p';
  readonly kind: 'input' | 'tick' | 'heartbeat' | 'p2p';
  readonly dropped: boolean;
  readonly laneOffset: number;
  readonly startMs: number;
  readonly durationMs: number;
}

export interface ByteSample {
  readonly atMs: number;
  readonly bytes: number;
}

export interface PaneLayout {
  readonly playX: number;
  readonly playY: number;
  readonly playW: number;
  readonly playH: number;
  readonly cellSize: number;
}

export interface PointerTargetView {
  readonly xTile: number;
  readonly yTile: number;
  readonly active: boolean;
  readonly clickedAtMs: number;
}

export interface ArenaRenderInput {
  readonly nowMs: number;
  readonly syncMode: LockstepSyncMode;
  readonly tickHz?: LabTickHz;
  readonly splitView: boolean;
  readonly xrayEnabled: boolean;
  readonly p1Hud: LabHud | undefined;
  readonly p1Tick: number;
  readonly p1RollbackCount: number;
  readonly p1LocalSlot: number;
  readonly p1ConfirmedHud: LabHud | null;
  readonly p2Hud: LabHud | undefined;
  readonly p2Tick: number;
  readonly p2RollbackCount: number;
  readonly pointerTarget: PointerTargetView | null;
  readonly predictionLead: number;
  readonly rttMs: number;
  readonly hasDrift: boolean;
  readonly driftedSlots?: readonly number[];
  readonly driftArmed: boolean;
  readonly budgetFlashUntilMs: number;
}

export interface ArenaFrameStep {
  readonly dtMs: number;
  readonly useSplit: boolean;
}

export const MAX_TRAIL_LEN = 18;
export const SPLIT_GAP_PX = 28;
export const PANE_HEADER_H = 48;
const PANE_PAD_PX = 12;
export const SPLIT_MIN_WIDTH_PX = 560;
export const REWIND_BADGE_COOLDOWN_MS = 680;
const MIN_VISIBLE_REWIND_FRAMES = 3;

export function computePaneLayout(x0: number, y0: number, w: number, h: number): PaneLayout {
  const availW = Math.max(64, w - PANE_PAD_PX * 2);
  const availH = Math.max(64, h - PANE_HEADER_H - PANE_PAD_PX * 2);
  const cellSize = Math.min(availW / LAB_ARENA_W, availH / LAB_ARENA_H);
  const playW = cellSize * LAB_ARENA_W;
  const playH = cellSize * LAB_ARENA_H;
  const playX = x0 + (w - playW) / 2;
  const playY = y0 + PANE_HEADER_H + (h - PANE_HEADER_H - playH) / 2;
  return { playX, playY, playW, playH, cellSize };
}

/** Per-pane smooth render interpolation + VisualErrorSmoother state (pure presentation, zero sim mutation). */
export class PaneVisualTrack {
  public readonly smoother = new VisualErrorSmoother({
    capacity: LAB_MAX_PLAYERS,
    halfLifeMs: 65,
    maxSnapDistance: 10,
    epsilon: 0.01,
  });
  public readonly prevX = new Float32Array(LAB_MAX_PLAYERS);
  public readonly prevY = new Float32Array(LAB_MAX_PLAYERS);
  public readonly currX = new Float32Array(LAB_MAX_PLAYERS);
  public readonly currY = new Float32Array(LAB_MAX_PLAYERS);
  public readonly lastRenderX = new Float32Array(LAB_MAX_PLAYERS);
  public readonly lastRenderY = new Float32Array(LAB_MAX_PLAYERS);
  public readonly initialized = new Uint8Array(LAB_MAX_PLAYERS);
  public lastTick = -1;
  public lastRollbackCount = 0;
  public tickStartedAtMs = 0;
  private tickHz: LabTickHz = LAB_TICK_HZ;

  public reset(): void {
    this.smoother.clear();
    this.prevX.fill(0);
    this.prevY.fill(0);
    this.currX.fill(0);
    this.currY.fill(0);
    this.lastRenderX.fill(0);
    this.lastRenderY.fill(0);
    this.initialized.fill(0);
    this.lastTick = -1;
    this.lastRollbackCount = 0;
    this.tickStartedAtMs = 0;
  }

  public sync(
    hud: LabHud | undefined,
    simTick: number,
    rollbackCount: number,
    localSlot: number,
    nowMs: number,
    dtMs: number,
    tickHz: LabTickHz = LAB_TICK_HZ,
  ): void {
    this.tickHz = tickHz;
    this.smoother.decay(dtMs);
    if (hud === undefined) return;

    const didRollback = rollbackCount > this.lastRollbackCount;
    const tickChanged = simTick !== this.lastTick;
    this.lastRollbackCount = rollbackCount;

    if (tickChanged || didRollback) {
      this.lastTick = simTick;
      this.tickStartedAtMs = nowMs;
      for (let i = 0; i < hud.players.length; i += 1) {
        const p = hud.players[i];
        if (p === undefined || i >= LAB_MAX_PLAYERS) continue;
        const nx = p.xQ10 / Q10_SCALE;
        const ny = p.yQ10 / Q10_SCALE;

        if (this.initialized[i] === 0) {
          this.prevX[i] = nx;
          this.prevY[i] = ny;
          this.currX[i] = nx;
          this.currY[i] = ny;
          this.lastRenderX[i] = nx;
          this.lastRenderY[i] = ny;
          this.initialized[i] = 1;
          continue;
        }

        if (didRollback) {
          // Smooth rollback corrections on non-local players with exact C0 continuity
          if (p.slot !== localSlot) {
            const oldVisX = this.lastRenderX[i] ?? nx;
            const oldVisY = this.lastRenderY[i] ?? ny;
            this.smoother.clearSlot(i);
            this.smoother.recordCorrection(i, oldVisX - nx, oldVisY - ny);
          }
          this.prevX[i] = nx;
          this.prevY[i] = ny;
          this.currX[i] = nx;
          this.currY[i] = ny;
        } else {
          // Normal tick advance: check for large non-rollback jump on remote peer (e.g. catchup burst)
          const oldCurrX = this.currX[i] ?? nx;
          const oldCurrY = this.currY[i] ?? ny;
          const jumpDist = Math.hypot(nx - oldCurrX, ny - oldCurrY);
          if (p.slot !== localSlot && jumpDist > 0.75) {
            const oldVisX = this.lastRenderX[i] ?? nx;
            const oldVisY = this.lastRenderY[i] ?? ny;
            this.smoother.clearSlot(i);
            this.smoother.recordCorrection(i, oldVisX - nx, oldVisY - ny);
            this.prevX[i] = nx;
            this.prevY[i] = ny;
          } else {
            this.prevX[i] = oldCurrX;
            this.prevY[i] = oldCurrY;
          }
          this.currX[i] = nx;
          this.currY[i] = ny;
        }
      }
    }
  }

  public getRenderPos(idx: number, nowMs: number): { readonly x: number; readonly y: number } {
    const tickPeriodMs = 1000 / this.tickHz;
    const alpha = Math.max(0, Math.min(1, (nowMs - this.tickStartedAtMs) / tickPeriodMs));
    const px = this.prevX[idx] ?? 0;
    const py = this.prevY[idx] ?? 0;
    const cx = this.currX[idx] ?? 0;
    const cy = this.currY[idx] ?? 0;
    const baseX = px + (cx - px) * alpha;
    const baseY = py + (cy - py) * alpha;
    const x = baseX + this.smoother.getOffsetX(idx);
    const y = baseY + this.smoother.getOffsetY(idx);
    this.lastRenderX[idx] = x;
    this.lastRenderY[idx] = y;
    return { x, y };
  }
}

/**
 * Pure headless presentation state for the Network Lab arena:
 * smoothed entity tracks, motion trails, shockwave bursts, flying wire packets,
 * bandwidth samples, and square-tile coordinate mapping.
 */
export class ArenaTrackState {
  public readonly trackP1 = new PaneVisualTrack();
  public readonly trackP2 = new PaneVisualTrack();
  public readonly trailsP1: TrailSample[][] = [[], [], [], []];
  public readonly trailsP2: TrailSample[][] = [[], [], [], []];
  public readonly bursts: VisualBurst[] = [];
  public readonly packets: FlyingPacket[] = [];
  private readonly prevOrbsP1: Array<{ x: number; y: number }> = [];
  private readonly prevOrbsP2: Array<{ x: number; y: number }> = [];
  private readonly byteSamples: ByteSample[] = [];
  private packetLaneCounter = 0;
  private tickVisualCounter = 0;
  private lastScoreP1 = 0;
  private lastScoreP2 = 0;
  private lastDrawMs = 0;
  private lastRewindBadgeMs = -1000;
  private lastRenderedSplit = false;

  public clear(): void {
    this.trackP1.reset();
    this.trackP2.reset();
    for (const t of this.trailsP1) t.length = 0;
    for (const t of this.trailsP2) t.length = 0;
    this.prevOrbsP1.length = 0;
    this.prevOrbsP2.length = 0;
    this.bursts.length = 0;
    this.packets.length = 0;
    this.byteSamples.length = 0;
    this.lastScoreP1 = 0;
    this.lastScoreP2 = 0;
    this.lastDrawMs = 0;
    this.lastRewindBadgeMs = -1000;
  }

  public isSplitActive(): boolean {
    return this.lastRenderedSplit;
  }

  /** Map a canvas-local CSS pixel coordinate into Peer 1's square-tile playfield. */
  public mapLocalPointToP1Tile(
    localX: number,
    localY: number,
    rectWidth: number,
    rectHeight: number,
    requireInsidePlayfield = false,
  ): { readonly xTile: number; readonly yTile: number } | null {
    if (rectWidth <= 0 || rectHeight <= PANE_HEADER_H) return null;
    const paneW = this.lastRenderedSplit ? (rectWidth - SPLIT_GAP_PX) / 2 : rectWidth;
    if (localX < 0 || localX > paneW || localY < PANE_HEADER_H || localY > rectHeight) {
      return null;
    }
    const layout = computePaneLayout(0, 0, paneW, rectHeight);
    if (
      requireInsidePlayfield &&
      (localX < layout.playX ||
        localX > layout.playX + layout.playW ||
        localY < layout.playY ||
        localY > layout.playY + layout.playH)
    ) {
      return null;
    }
    const xTile = Math.max(
      1,
      Math.min(LAB_ARENA_W - 1, (localX - layout.playX) / layout.cellSize),
    );
    const yTile = Math.max(
      1,
      Math.min(LAB_ARENA_H - 1, (localY - layout.playY) / layout.cellSize),
    );
    return { xTile, yTile };
  }

  public pushPacket(ev: VirtualPacketEvent, nowMs: number): void {
    this.byteSamples.push({ atMs: nowMs, bytes: ev.bytes });
    if (this.byteSamples.length > 240) {
      this.byteSamples.shift();
    }

    if (ev.kind === 'tick') {
      this.tickVisualCounter += 1;
      if (this.tickVisualCounter % 5 !== 0) {
        return;
      }
      this.packets.push({
        fromSlot: ev.fromSlot,
        transport: ev.transport,
        kind: 'tick',
        dropped: false,
        laneOffset: 24,
        startMs: nowMs,
        durationMs: Math.max(220, Math.min(750, ev.durationMs * 1.4)),
      });
    } else if (ev.kind === 'heartbeat') {
      this.packets.push({
        fromSlot: ev.fromSlot,
        transport: ev.transport,
        kind: 'heartbeat',
        dropped: false,
        laneOffset: 24,
        startMs: nowMs,
        durationMs: Math.max(220, Math.min(800, ev.durationMs * 1.4)),
      });
    } else {
      const laneStep = (this.packetLaneCounter++ % 2) === 0 ? -18 : 0;
      this.packets.push({
        fromSlot: ev.fromSlot,
        transport: ev.transport,
        kind: ev.kind,
        dropped: ev.dropped,
        laneOffset: laneStep,
        startMs: nowMs,
        durationMs: Math.max(180, Math.min(950, ev.durationMs * 1.55)),
      });
    }

    if (this.packets.length > 36) {
      this.packets.shift();
    }
  }

  public triggerRollbackPulse(
    xQ10: number,
    yQ10: number,
    depthFrames: number,
    nowMs: number,
  ): void {
    if (depthFrames < MIN_VISIBLE_REWIND_FRAMES) {
      return;
    }
    const showLabel = nowMs - this.lastRewindBadgeMs >= REWIND_BADGE_COOLDOWN_MS;
    if (showLabel) {
      this.lastRewindBadgeMs = nowMs;
    }
    this.bursts.push({
      kind: 'rewind',
      pane: 'p1',
      x: xQ10 / Q10_SCALE,
      y: yQ10 / Q10_SCALE,
      color: '#fb7185',
      pillBg: 'rgba(136, 19, 55, 0.94)',
      pillFg: '#ffe4e6',
      label: showLabel ? `REWIND ${depthFrames}f` : '',
      maxRadius: 34,
      startMs: nowMs,
      durationMs: showLabel ? 920 : 480,
    });
    if (this.bursts.length > 18) this.bursts.shift();
  }

  public triggerDesyncBurst(xQ10: number, yQ10: number, nowMs: number): void {
    this.bursts.push({
      kind: 'desync',
      pane: 'p1',
      x: xQ10 / Q10_SCALE,
      y: yQ10 / Q10_SCALE,
      color: '#ef4444',
      pillBg: 'rgba(127, 29, 29, 0.96)',
      pillFg: '#fee2e2',
      label: 'SYNC DRIFT!',
      maxRadius: 48,
      startMs: nowMs,
      durationMs: 1300,
    });
    if (this.bursts.length > 18) this.bursts.shift();
  }

  public stepFrame(input: ArenaRenderInput, viewportWidth: number): ArenaFrameStep {
    const dtMs =
      this.lastDrawMs > 0 ? Math.max(0, Math.min(100, input.nowMs - this.lastDrawMs)) : 16.67;
    this.lastDrawMs = input.nowMs;

    this.pruneBursts(input.nowMs);
    this.prunePackets(input.nowMs);
    this.pruneByteSamples(input.nowMs);

    const renderTickHz = input.tickHz ?? LAB_TICK_HZ;
    this.trackP1.sync(
      input.p1Hud,
      input.p1Tick,
      input.p1RollbackCount,
      input.p1LocalSlot,
      input.nowMs,
      dtMs,
      renderTickHz,
    );
    if (input.p2Hud !== undefined) {
      this.trackP2.sync(
        input.p2Hud,
        input.p2Tick,
        input.p2RollbackCount,
        2,
        input.nowMs,
        dtMs,
        renderTickHz,
      );
    }

    this.trackStateChanges(
      'p1',
      input.p1Hud,
      this.trackP1,
      this.trailsP1,
      this.prevOrbsP1,
      input.nowMs,
    );
    if (input.p2Hud !== undefined) {
      this.trackStateChanges(
        'p2',
        input.p2Hud,
        this.trackP2,
        this.trailsP2,
        this.prevOrbsP2,
        input.nowMs,
      );
    }

    const useSplit = input.splitView && input.p2Hud !== undefined && viewportWidth >= SPLIT_MIN_WIDTH_PX;
    this.lastRenderedSplit = useSplit;
    return { dtMs, useSplit };
  }

  public computeRecentKbPerSec(): number {
    let totalBytes = 0;
    for (let i = 0; i < this.byteSamples.length; i += 1) {
      totalBytes += this.byteSamples[i]?.bytes ?? 0;
    }
    return totalBytes / 1024;
  }

  private trackStateChanges(
    pane: 'p1' | 'p2',
    hud: LabHud | undefined,
    track: PaneVisualTrack,
    trails: TrailSample[][],
    prevOrbs: Array<{ x: number; y: number }>,
    nowMs: number,
  ): void {
    if (hud === undefined) return;
    for (let i = 0; i < hud.players.length; i += 1) {
      const p = hud.players[i];
      const trail = trails[i];
      if (p === undefined || trail === undefined) continue;
      const vis = track.getRenderPos(i, nowMs);
      const last = trail[trail.length - 1];
      if (last === undefined || Math.hypot(vis.x - last.x, vis.y - last.y) > 0.12) {
        trail.push({ x: vis.x, y: vis.y });
        if (trail.length > MAX_TRAIL_LEN) trail.shift();
      }
    }

    const lastScore = pane === 'p1' ? this.lastScoreP1 : this.lastScoreP2;
    const scored = hud.score > lastScore;
    if (pane === 'p1') this.lastScoreP1 = hud.score;
    else this.lastScoreP2 = hud.score;

    for (let o = 0; o < hud.orbs.length; o += 1) {
      const orb = hud.orbs[o];
      if (orb === undefined) continue;
      const nx = orb.xQ10 / Q10_SCALE;
      const ny = orb.yQ10 / Q10_SCALE;
      const prev = prevOrbs[o];
      if (prev !== undefined && scored && (prev.x !== nx || prev.y !== ny)) {
        this.bursts.push({
          kind: 'score',
          pane,
          x: prev.x,
          y: prev.y,
          color: '#34d399',
          pillBg: 'rgba(6, 78, 59, 0.94)',
          pillFg: '#d1fae5',
          label: '+1',
          maxRadius: 24,
          startMs: nowMs,
          durationMs: 800,
        });
        if (this.bursts.length > 18) this.bursts.shift();
      }
      prevOrbs[o] = { x: nx, y: ny };
    }
  }

  private pruneBursts(nowMs: number): void {
    let write = 0;
    for (let i = 0; i < this.bursts.length; i += 1) {
      const b = this.bursts[i];
      if (b !== undefined && nowMs - b.startMs < b.durationMs) {
        this.bursts[write] = b;
        write += 1;
      }
    }
    this.bursts.length = write;
  }

  private prunePackets(nowMs: number): void {
    let write = 0;
    for (let i = 0; i < this.packets.length; i += 1) {
      const p = this.packets[i];
      if (p !== undefined && nowMs - p.startMs < p.durationMs) {
        this.packets[write] = p;
        write += 1;
      }
    }
    this.packets.length = write;
  }

  private pruneByteSamples(nowMs: number): void {
    let write = 0;
    for (let i = 0; i < this.byteSamples.length; i += 1) {
      const s = this.byteSamples[i];
      if (s !== undefined && nowMs - s.atMs <= 1000) {
        this.byteSamples[write] = s;
        write += 1;
      }
    }
    this.byteSamples.length = write;
  }
}
