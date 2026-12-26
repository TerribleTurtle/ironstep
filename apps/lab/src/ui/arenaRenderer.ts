import type { LockstepSyncMode } from '@terribleturtles/ironstep/net';
import { VisualErrorSmoother } from '@terribleturtles/ironstep/runtime';
import { Q10_SCALE } from '@terribleturtles/ironstep/sim';
import type { VirtualPacketEvent } from '../game/net/virtualRelay.ts';
import { LAB_ARENA_H, LAB_ARENA_W, LAB_MAX_PLAYERS, LAB_TICK_HZ } from '../game/sim/labSim.ts';
import type { LabHud, LabTickHz } from '../game/sim/labSim.ts';

interface TrailSample {
  readonly x: number;
  readonly y: number;
}

interface VisualBurst {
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

interface FlyingPacket {
  readonly fromSlot: 1 | 2;
  readonly transport: 'ws' | 'p2p';
  readonly kind: 'input' | 'tick' | 'heartbeat' | 'p2p';
  readonly dropped: boolean;
  readonly laneOffset: number;
  readonly startMs: number;
  readonly durationMs: number;
}

interface ByteSample {
  readonly atMs: number;
  readonly bytes: number;
}

interface PaneLayout {
  readonly playX: number;
  readonly playY: number;
  readonly playW: number;
  readonly playH: number;
  readonly cellSize: number;
}

/** Per-pane smooth render interpolation + VisualErrorSmoother state (pure presentation, zero sim mutation). */
class PaneVisualTrack {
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

const PLAYER_COLORS = ['#38bdf8', '#f59e0b', '#c084fc', '#fb7185'] as const;
const MAX_TRAIL_LEN = 18;
const SPLIT_GAP_PX = 28;
const PANE_HEADER_H = 48;
const PANE_PAD_PX = 12;
const REWIND_BADGE_COOLDOWN_MS = 680;
const MIN_VISIBLE_REWIND_FRAMES = 3;

function computePaneLayout(x0: number, y0: number, w: number, h: number): PaneLayout {
  const availW = Math.max(64, w - PANE_PAD_PX * 2);
  const availH = Math.max(64, h - PANE_HEADER_H - PANE_PAD_PX * 2);
  const cellSize = Math.min(availW / LAB_ARENA_W, availH / LAB_ARENA_H);
  const playW = cellSize * LAB_ARENA_W;
  const playH = cellSize * LAB_ARENA_H;
  const playX = x0 + (w - playW) / 2;
  const playY = y0 + PANE_HEADER_H + (h - PANE_HEADER_H - playH) / 2;
  return { playX, playY, playW, playH, cellSize };
}

export class ArenaRenderer {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D | null;
  private readonly trackP1 = new PaneVisualTrack();
  private readonly trackP2 = new PaneVisualTrack();
  private readonly trailsP1: TrailSample[][] = [[], [], [], []];
  private readonly trailsP2: TrailSample[][] = [[], [], [], []];
  private readonly prevOrbsP1: Array<{ x: number; y: number }> = [];
  private readonly prevOrbsP2: Array<{ x: number; y: number }> = [];
  private readonly bursts: VisualBurst[] = [];
  private readonly packets: FlyingPacket[] = [];
  private readonly byteSamples: ByteSample[] = [];
  private packetLaneCounter = 0;
  private tickVisualCounter = 0;
  private lastScoreP1 = 0;
  private lastScoreP2 = 0;
  private lastDrawMs = 0;
  private lastRewindBadgeMs = -1000;
  private lastRenderedSplit = false;

  public constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
  }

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

  /** Convert a canvas-local CSS pixel point into a Peer 1 arena tile coordinate using exact square-tile layout. */
  public clientPointToP1Tile(
    clientX: number,
    clientY: number,
    requireInsidePlayfield = false,
  ): { readonly xTile: number; readonly yTile: number } | null {
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= PANE_HEADER_H) return null;
    const localX = clientX - rect.left;
    const localY = clientY - rect.top;
    const paneW = this.lastRenderedSplit ? (rect.width - SPLIT_GAP_PX) / 2 : rect.width;
    if (localX < 0 || localX > paneW || localY < PANE_HEADER_H || localY > rect.height) {
      return null;
    }
    const layout = computePaneLayout(0, 0, paneW, rect.height);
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

  public draw(input: ArenaRenderInput): void {
    const ctx = this.ctx;
    if (ctx === null) return;

    const dtMs =
      this.lastDrawMs > 0 ? Math.max(0, Math.min(100, input.nowMs - this.lastDrawMs)) : 16.67;
    this.lastDrawMs = input.nowMs;

    const dpr = Math.max(1, window.devicePixelRatio || 1);
    const w = this.canvas.clientWidth || 720;
    const h = this.canvas.clientHeight || 400;
    const pw = Math.round(w * dpr);
    const ph = Math.round(h * dpr);
    if (this.canvas.width !== pw || this.canvas.height !== ph) {
      this.canvas.width = pw;
      this.canvas.height = ph;
    }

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

    this.trackStateChanges('p1', input.p1Hud, this.trackP1, this.trailsP1, this.prevOrbsP1, input.nowMs);
    if (input.p2Hud !== undefined) {
      this.trackStateChanges('p2', input.p2Hud, this.trackP2, this.trailsP2, this.prevOrbsP2, input.nowMs);
    }

    ctx.save();
    ctx.scale(dpr, dpr);

    ctx.fillStyle = '#080d14';
    ctx.fillRect(0, 0, w, h);

    const useSplit = input.splitView && input.p2Hud !== undefined && w >= 560;
    this.lastRenderedSplit = useSplit;

    if (useSplit) {
      const paneW = (w - SPLIT_GAP_PX) / 2;
      this.drawArenaPane(ctx, {
        pane: 'p1',
        x0: 0,
        y0: 0,
        w: paneW,
        h,
        title: 'PEER 1 · YOUR SCREEN',
        subtitle: input.xrayEnabled
          ? input.syncMode === 'rollback'
            ? `Instant response (+${input.predictionLead}f ahead · smoothed)`
            : 'Waits for server confirmation'
          : 'Player View (what a real player sees)',
        accent: '#38bdf8',
        hud: input.p1Hud,
        track: this.trackP1,
        confirmedHud:
          input.xrayEnabled && input.syncMode === 'rollback' ? input.p1ConfirmedHud : null,
        pointerTarget: input.pointerTarget,
        trails: this.trailsP1,
        nowMs: input.nowMs,
        localSlot: input.p1LocalSlot,
        hasDrift: input.hasDrift,
        driftedSlots: input.driftedSlots ?? [],
        xrayEnabled: input.xrayEnabled,
      });

      this.drawArenaPane(ctx, {
        pane: 'p2',
        x0: paneW + SPLIT_GAP_PX,
        y0: 0,
        w: paneW,
        h,
        title: 'PEER 2 · FRIEND ACROSS NET',
        subtitle: input.xrayEnabled
          ? `Simulated ${Math.round(input.rttMs)} ms round-trip lag`
          : 'Player View (friend screen)',
        accent: '#f59e0b',
        hud: input.p2Hud,
        track: this.trackP2,
        confirmedHud: null,
        pointerTarget: null,
        trails: this.trailsP2,
        nowMs: input.nowMs,
        localSlot: 2,
        hasDrift: false,
        driftedSlots: [],
        xrayEnabled: input.xrayEnabled,
      });

      const gutterX = paneW;
      const midX = paneW + SPLIT_GAP_PX / 2;
      ctx.fillStyle = '#05080d';
      ctx.fillRect(gutterX, 0, SPLIT_GAP_PX, h);

      ctx.strokeStyle = input.hasDrift ? 'rgba(248, 113, 113, 0.7)' : 'rgba(56, 189, 248, 0.25)';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(midX, 0);
      ctx.lineTo(midX, h);
      ctx.stroke();

      if (input.xrayEnabled) {
        this.drawFlyingPackets(ctx, midX, h, input.nowMs);
      }

      const badgeText = input.hasDrift
        ? 'OUT OF SYNC'
        : input.driftArmed
          ? 'CHECKING...'
          : 'IN SYNC ✓';
      const badgeBg = input.hasDrift ? '#7f1d1d' : input.driftArmed ? '#78350f' : '#064e3b';
      const badgeBorder = input.hasDrift ? '#f87171' : input.driftArmed ? '#fbbf24' : '#34d399';
      const badgeFg = input.hasDrift ? '#fee2e2' : input.driftArmed ? '#fef3c7' : '#d1fae5';
      this.drawPill(ctx, midX, 66, badgeText, badgeBg, badgeBorder, badgeFg, 11);
    } else {
      this.drawArenaPane(ctx, {
        pane: 'p1',
        x0: 0,
        y0: 0,
        w,
        h,
        title: 'LIVE MULTIPLAYER ARENA',
        subtitle: input.xrayEnabled
          ? input.syncMode === 'rollback'
            ? `X-Ray · Predicting +${input.predictionLead}f ahead · VisualErrorSmoother active`
            : 'X-Ray · Waiting for confirmed server ticks'
          : 'Player View (exact clean screen a real player sees)',
        accent: '#38bdf8',
        hud: input.p1Hud,
        track: this.trackP1,
        confirmedHud:
          input.xrayEnabled && input.syncMode === 'rollback' ? input.p1ConfirmedHud : null,
        pointerTarget: input.pointerTarget,
        trails: this.trailsP1,
        nowMs: input.nowMs,
        localSlot: input.p1LocalSlot,
        hasDrift: input.hasDrift,
        driftedSlots: input.driftedSlots ?? [],
        xrayEnabled: input.xrayEnabled,
      });
    }

    if (input.nowMs < input.budgetFlashUntilMs) {
      const ratio = (input.budgetFlashUntilMs - input.nowMs) / 1400;
      ctx.strokeStyle = `rgba(245, 158, 11, ${Math.min(0.9, ratio).toFixed(2)})`;
      ctx.lineWidth = 4;
      ctx.strokeRect(2, 2, w - 4, h - 4);
      this.drawPill(ctx, w - 92, h - 24, 'BUDGET SPIKE', '#78350f', '#f59e0b', '#fef3c7', 11);
    }

    ctx.restore();
  }

  private computeRecentKbPerSec(): number {
    let totalBytes = 0;
    for (let i = 0; i < this.byteSamples.length; i += 1) {
      totalBytes += this.byteSamples[i]?.bytes ?? 0;
    }
    return totalBytes / 1024;
  }

  private drawFlyingPackets(
    ctx: CanvasRenderingContext2D,
    midX: number,
    h: number,
    nowMs: number,
  ): void {
    const bridgeHalf = 46;
    const centerY = h * 0.56;
    const kbSec = this.computeRecentKbPerSec();

    ctx.save();
    ctx.fillStyle = 'rgba(8, 13, 20, 0.9)';
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.25)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(midX - 38, centerY - 62, 76, 30, 8);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = '#cbd5e1';
    ctx.font = '700 10px ui-monospace, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('NET WIRE', midX, centerY - 52);

    ctx.fillStyle = '#38bdf8';
    ctx.font = '600 10px ui-monospace, monospace';
    ctx.fillText(`${kbSec.toFixed(1)} KB/s`, midX, centerY - 40);

    ctx.strokeStyle = 'rgba(148, 163, 184, 0.14)';
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(midX - bridgeHalf, centerY - 18);
    ctx.lineTo(midX + bridgeHalf, centerY - 18);
    ctx.moveTo(midX - bridgeHalf, centerY + 24);
    ctx.lineTo(midX + bridgeHalf, centerY + 24);
    ctx.stroke();
    ctx.setLineDash([]);

    for (let i = 0; i < this.packets.length; i += 1) {
      const pkt = this.packets[i];
      if (pkt === undefined) continue;
      const progress = (nowMs - pkt.startMs) / pkt.durationMs;
      if (progress < 0 || progress >= 1) continue;

      const startX = pkt.fromSlot === 1 ? midX - bridgeHalf : midX + bridgeHalf;
      const endX = pkt.fromSlot === 1 ? midX + bridgeHalf : midX - bridgeHalf;
      const y = centerY + pkt.laneOffset;

      if (pkt.dropped) {
        const travel = Math.min(0.5, progress);
        const px = startX + (endX - startX) * travel;
        if (progress < 0.5) {
          ctx.fillStyle = '#f87171';
          ctx.beginPath();
          ctx.arc(px, y, 5, 0, Math.PI * 2);
          ctx.fill();
        } else {
          const fade = 1 - (progress - 0.5) * 2;
          ctx.strokeStyle = hexWithAlpha('#ef4444', fade);
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.arc(px, y, 7 + (1 - fade) * 16, 0, Math.PI * 2);
          ctx.stroke();
          this.drawPill(
            ctx,
            px,
            y - 14,
            'DROPPED',
            hexWithAlpha('#7f1d1d', fade * 0.95),
            hexWithAlpha('#f87171', fade),
            hexWithAlpha('#fee2e2', fade),
            10,
          );
        }
        continue;
      }

      const px = startX + (endX - startX) * progress;

      if (pkt.kind === 'tick' || pkt.kind === 'heartbeat') {
        const color = pkt.kind === 'heartbeat' ? '#34d399' : '#64748b';
        ctx.fillStyle = hexWithAlpha(color, pkt.kind === 'heartbeat' ? 0.72 : 0.48);
        ctx.beginPath();
        ctx.arc(px, y, pkt.kind === 'heartbeat' ? 3.2 : 2.3, 0, Math.PI * 2);
        ctx.fill();
        continue;
      }

      const baseColor =
        pkt.transport === 'p2p'
          ? '#c084fc'
          : pkt.fromSlot === 1
            ? '#38bdf8'
            : '#f59e0b';
      const tailX = startX + (endX - startX) * Math.max(0, progress - 0.2);

      ctx.strokeStyle = hexWithAlpha(baseColor, 0.55);
      ctx.lineWidth = 4;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(tailX, y);
      ctx.lineTo(px, y);
      ctx.stroke();

      ctx.fillStyle = baseColor;
      ctx.beginPath();
      ctx.arc(px, y, 4.8, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  private drawArenaPane(
    ctx: CanvasRenderingContext2D,
    cfg: {
      readonly pane: 'p1' | 'p2';
      readonly x0: number;
      readonly y0: number;
      readonly w: number;
      readonly h: number;
      readonly title: string;
      readonly subtitle: string;
      readonly accent: string;
      readonly hud: LabHud | undefined;
      readonly track: PaneVisualTrack;
      readonly confirmedHud: LabHud | null;
      readonly pointerTarget: PointerTargetView | null;
      readonly trails: readonly TrailSample[][];
      readonly nowMs: number;
      readonly localSlot: number;
      readonly hasDrift: boolean;
      readonly driftedSlots: readonly number[];
      readonly xrayEnabled: boolean;
    },
  ): void {
    const { x0, y0, w, h, hud, track, confirmedHud, pointerTarget, trails, nowMs } = cfg;
    const localIndex =
      hud !== undefined && cfg.localSlot >= 1 && cfg.localSlot <= hud.players.length
        ? cfg.localSlot - 1
        : 0;
    const remoteIndex =
      hud !== undefined && hud.players.length > 1
        ? localIndex === 0
          ? 1
          : 0
        : -1;
    const layout = computePaneLayout(x0, y0, w, h);
    const { playX, playY, playW, playH, cellSize } = layout;
    const playerRadius = Math.max(13, Math.min(18, cellSize * 0.92));

    ctx.save();
    ctx.beginPath();
    ctx.rect(x0, y0, w, h);
    ctx.clip();

    ctx.fillStyle = '#0a1019';
    ctx.fillRect(playX, playY, playW, playH);

    ctx.strokeStyle = 'rgba(148, 163, 184, 0.08)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let gx = 4; gx < LAB_ARENA_W; gx += 4) {
      ctx.moveTo(playX + gx * cellSize, playY);
      ctx.lineTo(playX + gx * cellSize, playY + playH);
    }
    for (let gy = 4; gy < LAB_ARENA_H; gy += 4) {
      ctx.moveTo(playX, playY + gy * cellSize);
      ctx.lineTo(playX + playW, playY + gy * cellSize);
    }
    ctx.stroke();

    ctx.strokeStyle = cfg.hasDrift
      ? 'rgba(248, 113, 113, 0.65)'
      : 'rgba(148, 163, 184, 0.25)';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(playX, playY, playW, playH);

    if (pointerTarget !== null) {
      const tx = playX + pointerTarget.xTile * cellSize;
      const ty = playY + pointerTarget.yTile * cellSize;
      const age = Math.max(0, nowMs - pointerTarget.clickedAtMs);
      if (age < 600) {
        const t = age / 600;
        ctx.strokeStyle = hexWithAlpha('#38bdf8', (1 - t) * 0.9);
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(tx, ty, 6 + t * 24, 0, Math.PI * 2);
        ctx.stroke();
      }
      if (pointerTarget.active && hud !== undefined && hud.players[localIndex] !== undefined) {
        const localPos = track.getRenderPos(localIndex, nowMs);
        const px = playX + localPos.x * cellSize;
        const py = playY + localPos.y * cellSize;
        const localColor = PLAYER_COLORS[localIndex] ?? '#38bdf8';
        ctx.strokeStyle = hexWithAlpha(localColor, 0.35);
        ctx.lineWidth = 1.6;
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(px, py);
        ctx.lineTo(tx, ty);
        ctx.stroke();
        ctx.setLineDash([]);

        ctx.strokeStyle = hexWithAlpha(localColor, 0.9);
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(tx, ty, 9, 0, Math.PI * 2);
        ctx.moveTo(tx - 13, ty);
        ctx.lineTo(tx - 5, ty);
        ctx.moveTo(tx + 5, ty);
        ctx.lineTo(tx + 13, ty);
        ctx.moveTo(tx, ty - 13);
        ctx.lineTo(tx, ty - 5);
        ctx.moveTo(tx, ty + 5);
        ctx.lineTo(tx, ty + 13);
        ctx.stroke();
      }
    }

    if (hud !== undefined) {
      const pulse = 0.5 + 0.5 * Math.sin(nowMs * 0.005);
      const orbR = Math.max(6, Math.min(8, cellSize * 0.45));
      for (let i = 0; i < hud.orbs.length; i += 1) {
        const orb = hud.orbs[i];
        if (orb === undefined) continue;
        const ox = playX + (orb.xQ10 / Q10_SCALE) * cellSize;
        const oy = playY + (orb.yQ10 / Q10_SCALE) * cellSize;

        ctx.strokeStyle = 'rgba(52, 211, 153, 0.5)';
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.arc(ox, oy, orbR + 3.5 + pulse * 2, 0, Math.PI * 2);
        ctx.stroke();

        ctx.fillStyle = '#10b981';
        ctx.beginPath();
        ctx.arc(ox, oy, orbR, 0, Math.PI * 2);
        ctx.fill();

        ctx.fillStyle = '#d1fae5';
        ctx.beginPath();
        ctx.arc(ox - 2, oy - 2, 2.2, 0, Math.PI * 2);
        ctx.fill();
      }

      // Smooth fading motion trails (recorded from smoothed visual positions -> zero jagged snaps)
      for (let i = 0; i < hud.players.length; i += 1) {
        const trail = trails[i];
        if (trail === undefined || trail.length < 2) continue;
        const baseColor = PLAYER_COLORS[i] ?? '#e6edf7';
        for (let k = 1; k < trail.length; k += 1) {
          const prev = trail[k - 1];
          const curr = trail[k];
          if (prev === undefined || curr === undefined) continue;
          const frac = k / trail.length;
          ctx.strokeStyle = hexWithAlpha(baseColor, frac * 0.34);
          ctx.lineWidth = 2 + frac * 6.5;
          ctx.lineCap = 'round';
          ctx.beginPath();
          ctx.moveTo(playX + prev.x * cellSize, playY + prev.y * cellSize);
          ctx.lineTo(playX + curr.x * cellSize, playY + curr.y * cellSize);
          ctx.stroke();
        }
      }

      // X-Ray only: Confirmed "Server Truth" ghost rings for local & remote peers
      if (cfg.xrayEnabled && confirmedHud !== null) {
        const ghostIndices =
          remoteIndex >= 0 ? [localIndex, remoteIndex] : [localIndex];
        for (let g = 0; g < ghostIndices.length; g += 1) {
          const pIdx = ghostIndices[g];
          if (pIdx === undefined) continue;
          const cp = confirmedHud.players[pIdx];
          const pp = hud.players[pIdx];
          if (cp === undefined || pp === undefined) continue;
          const visPos = track.getRenderPos(pIdx, nowMs);
          const cx = playX + (cp.xQ10 / Q10_SCALE) * cellSize;
          const cy = playY + (cp.yQ10 / Q10_SCALE) * cellSize;
          const px = playX + visPos.x * cellSize;
          const py = playY + visPos.y * cellSize;
          const dist = Math.hypot(px - cx, py - cy);
          const isLocalGhost = pIdx === localIndex;
          if (!isLocalGhost && cp.xQ10 === pp.xQ10 && cp.yQ10 === pp.yQ10) {
            continue;
          }
          if (dist <= (isLocalGhost ? 14 : 6)) {
            continue;
          }
          const ghostBase = PLAYER_COLORS[pIdx] ?? '#7dd3fc';
          ctx.strokeStyle = hexWithAlpha(ghostBase, isLocalGhost ? 0.72 : 0.55);
          ctx.lineWidth = isLocalGhost ? 2.2 : 1.6;
          ctx.setLineDash([5, 4]);
          if (isLocalGhost) {
            ctx.beginPath();
            ctx.moveTo(cx, cy);
            ctx.lineTo(px, py);
            ctx.stroke();
          }
          ctx.strokeStyle = hexWithAlpha(ghostBase, isLocalGhost ? 0.9 : 0.75);
          ctx.lineWidth = isLocalGhost ? 2.4 : 1.8;
          ctx.beginPath();
          ctx.arc(cx, cy, playerRadius + 1, 0, Math.PI * 2);
          ctx.stroke();
          ctx.setLineDash([]);

          if (isLocalGhost) {
            this.drawPill(
              ctx,
              cx,
              Math.max(playY + 14, cy - playerRadius - 14),
              'SERVER',
              'rgba(12, 34, 56, 0.92)',
              hexWithAlpha(ghostBase, 0.85),
              '#e0f2fe',
              10,
            );
          }
        }
      }

      // Smoothly interpolated + VisualErrorSmoother-glided player discs
      for (let i = 0; i < hud.players.length; i += 1) {
        const p = hud.players[i];
        if (p === undefined) continue;
        const vis = track.getRenderPos(i, nowMs);
        const px = playX + vis.x * cellSize;
        const py = playY + vis.y * cellSize;
        const color = PLAYER_COLORS[i] ?? '#e6edf7';

        const isDriftedPlayer =
          cfg.hasDrift &&
          (cfg.driftedSlots.length > 0
            ? cfg.driftedSlots.includes(p.slot)
            : i === localIndex);
        if (isDriftedPlayer) {
          const alertR = playerRadius + 7 + 4 * Math.sin(nowMs * 0.015);
          ctx.strokeStyle = 'rgba(248, 113, 113, 0.95)';
          ctx.lineWidth = 3;
          ctx.beginPath();
          ctx.arc(px, py, alertR, 0, Math.PI * 2);
          ctx.stroke();
        }

        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(px, py, playerRadius, 0, Math.PI * 2);
        ctx.fill();

        ctx.strokeStyle = '#070b10';
        ctx.lineWidth = 2.6;
        ctx.stroke();

        ctx.strokeStyle = 'rgba(255, 255, 255, 0.32)';
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.arc(px, py, playerRadius - 2.4, 0, Math.PI * 2);
        ctx.stroke();

        ctx.fillStyle = '#070b10';
        ctx.font = `800 ${Math.max(11, Math.round(playerRadius * 0.78))}px system-ui, -apple-system, sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(`P${p.slot}`, px, py + 0.5);
      }
    }

    // Readable shockwave bursts & crisp pill popups (+1 always; REWIND only in X-Ray mode)
    for (let i = 0; i < this.bursts.length; i += 1) {
      const b = this.bursts[i];
      if (b === undefined || b.pane !== cfg.pane) continue;
      if (!cfg.xrayEnabled && b.kind === 'rewind') continue;
      const t = (nowMs - b.startMs) / b.durationMs;
      if (t < 0 || t >= 1) continue;
      const bx = playX + b.x * cellSize;
      const by = playY + b.y * cellSize;
      const fade = t < 0.7 ? 1 : (1 - t) / 0.3;
      const ringAlpha = 1 - t;
      const radius = playerRadius + t * b.maxRadius;

      ctx.strokeStyle = hexWithAlpha(b.color, ringAlpha * 0.85);
      ctx.lineWidth = 2.4 * ringAlpha + 0.8;
      ctx.beginPath();
      ctx.arc(bx, by, radius, 0, Math.PI * 2);
      ctx.stroke();

      if (b.label !== '') {
        const pillY = Math.max(playY + 16, by - playerRadius - 14 - t * 20);
        this.drawPill(
          ctx,
          Math.max(playX + 46, Math.min(playX + playW - 46, bx)),
          pillY,
          b.label,
          b.pillBg,
          hexWithAlpha(b.color, fade),
          b.pillFg,
          11,
          fade,
        );
      }
    }

    // Clean full-width top header bar per pane
    ctx.fillStyle = '#0d1522';
    ctx.fillRect(x0, y0, w, PANE_HEADER_H);
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.16)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x0, y0 + PANE_HEADER_H);
    ctx.lineTo(x0 + w, y0 + PANE_HEADER_H);
    ctx.stroke();

    ctx.fillStyle = cfg.accent;
    ctx.beginPath();
    ctx.arc(x0 + 16, y0 + 17, 4.5, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = '#f1f5f9';
    ctx.font = '700 12px system-ui, -apple-system, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(cfg.title, x0 + 27, y0 + 17);

    ctx.fillStyle = '#9db2cc';
    ctx.font = '12px system-ui, -apple-system, sans-serif';
    ctx.fillText(cfg.subtitle, x0 + 27, y0 + 35);

    ctx.restore();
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

  private drawPill(
    ctx: CanvasRenderingContext2D,
    cx: number,
    cy: number,
    text: string,
    bg: string,
    border: string,
    fg: string,
    fontSizePx: number,
    alpha = 1,
  ): void {
    ctx.save();
    ctx.globalAlpha = Math.max(0, Math.min(1, alpha));
    ctx.font = `700 ${fontSizePx}px ui-monospace, SFMono-Regular, monospace`;
    const tw = ctx.measureText(text).width;
    const pw = tw + 16;
    const ph = fontSizePx + 10;
    const x = cx - pw / 2;
    const y = cy - ph / 2;
    const r = ph / 2;

    ctx.beginPath();
    ctx.roundRect(x, y, pw, ph, r);
    ctx.fillStyle = bg;
    ctx.fill();
    ctx.strokeStyle = border;
    ctx.lineWidth = 1.4;
    ctx.stroke();

    ctx.fillStyle = fg;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, cx, cy + 0.5);
    ctx.restore();
  }
}

function hexWithAlpha(hex: string, alpha: number): string {
  const clean = hex.replace('#', '');
  const r = Number.parseInt(clean.slice(0, 2), 16);
  const g = Number.parseInt(clean.slice(2, 4), 16);
  const b = Number.parseInt(clean.slice(4, 6), 16);
  const a = Math.max(0, Math.min(1, alpha));
  return `rgba(${r}, ${g}, ${b}, ${a.toFixed(3)})`;
}
