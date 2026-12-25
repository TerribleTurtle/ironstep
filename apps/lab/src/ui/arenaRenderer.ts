import type { LockstepSyncMode } from '@terribleturtles/ironstep/net';
import { Q10_SCALE } from '@terribleturtles/ironstep/sim';
import type { VirtualPacketEvent } from '../game/net/virtualRelay.ts';
import { LAB_ARENA_H, LAB_ARENA_W } from '../game/sim/labSim.ts';
import type { LabHud } from '../game/sim/labSim.ts';

interface TrailSample {
  readonly x: number;
  readonly y: number;
}

interface VisualBurst {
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
  readonly dropped: boolean;
  readonly laneOffset: number;
  readonly startMs: number;
  readonly durationMs: number;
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
  readonly splitView: boolean;
  readonly p1Hud: LabHud | undefined;
  readonly p1ConfirmedHud: LabHud | null;
  readonly p2Hud: LabHud | undefined;
  readonly pointerTarget: PointerTargetView | null;
  readonly predictionLead: number;
  readonly rttMs: number;
  readonly hasDrift: boolean;
  readonly driftArmed: boolean;
  readonly budgetFlashUntilMs: number;
}

const PLAYER_COLORS = ['#38bdf8', '#f59e0b', '#c084fc', '#fb7185'] as const;
const MAX_TRAIL_LEN = 18;
const SPLIT_GAP_PX = 26;
const PANE_HEADER_H = 48;
const REWIND_BADGE_COOLDOWN_MS = 680;

export class ArenaRenderer {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D | null;
  private readonly trailsP1: TrailSample[][] = [[], [], [], []];
  private readonly trailsP2: TrailSample[][] = [[], [], [], []];
  private readonly prevOrbsP1: Array<{ x: number; y: number }> = [];
  private readonly prevOrbsP2: Array<{ x: number; y: number }> = [];
  private readonly bursts: VisualBurst[] = [];
  private readonly packets: FlyingPacket[] = [];
  private packetLaneCounter = 0;
  private lastScoreP1 = 0;
  private lastScoreP2 = 0;
  private lastRewindBadgeMs = -1000;
  private lastRenderedSplit = false;

  public constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
  }

  public clear(): void {
    for (const t of this.trailsP1) t.length = 0;
    for (const t of this.trailsP2) t.length = 0;
    this.prevOrbsP1.length = 0;
    this.prevOrbsP2.length = 0;
    this.bursts.length = 0;
    this.packets.length = 0;
    this.lastScoreP1 = 0;
    this.lastScoreP2 = 0;
    this.lastRewindBadgeMs = -1000;
  }

  /** Convert a canvas-local CSS pixel point into a Peer 1 arena tile coordinate (returns null if outside Pane 1 playfield). */
  public clientPointToP1Tile(
    clientX: number,
    clientY: number,
  ): { readonly xTile: number; readonly yTile: number } | null {
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= PANE_HEADER_H) return null;
    const localX = clientX - rect.left;
    const localY = clientY - rect.top;
    const paneW = this.lastRenderedSplit ? (rect.width - SPLIT_GAP_PX) / 2 : rect.width;
    const playH = Math.max(120, rect.height - PANE_HEADER_H);
    if (localX < 0 || localX > paneW || localY < PANE_HEADER_H || localY > rect.height) {
      return null;
    }
    const xTile = Math.max(1, Math.min(LAB_ARENA_W - 1, (localX / paneW) * LAB_ARENA_W));
    const yTile = Math.max(
      1,
      Math.min(LAB_ARENA_H - 1, ((localY - PANE_HEADER_H) / playH) * LAB_ARENA_H),
    );
    return { xTile, yTile };
  }

  public pushPacket(ev: VirtualPacketEvent, nowMs: number): void {
    const laneStep = (this.packetLaneCounter++ % 3) - 1;
    this.packets.push({
      fromSlot: ev.fromSlot,
      transport: ev.transport,
      dropped: ev.dropped,
      laneOffset: laneStep * 20,
      startMs: nowMs,
      durationMs: Math.max(180, Math.min(950, ev.durationMs * 1.55)),
    });
    if (this.packets.length > 32) {
      this.packets.shift();
    }
  }

  public triggerRollbackPulse(
    xQ10: number,
    yQ10: number,
    depthFrames: number,
    nowMs: number,
  ): void {
    // Throttle popup badges so consecutive rollbacks never stack into unreadable double-text
    const showLabel = nowMs - this.lastRewindBadgeMs >= REWIND_BADGE_COOLDOWN_MS;
    if (showLabel) {
      this.lastRewindBadgeMs = nowMs;
    }
    this.bursts.push({
      pane: 'p1',
      x: xQ10 / Q10_SCALE,
      y: yQ10 / Q10_SCALE,
      color: '#fb7185',
      pillBg: 'rgba(136, 19, 55, 0.94)',
      pillFg: '#ffe4e6',
      label: showLabel ? `REWIND ${depthFrames}f` : '',
      maxRadius: 38,
      startMs: nowMs,
      durationMs: showLabel ? 980 : 520,
    });
    if (this.bursts.length > 18) this.bursts.shift();
  }

  public triggerDesyncBurst(xQ10: number, yQ10: number, nowMs: number): void {
    this.bursts.push({
      pane: 'p1',
      x: xQ10 / Q10_SCALE,
      y: yQ10 / Q10_SCALE,
      color: '#ef4444',
      pillBg: 'rgba(127, 29, 29, 0.96)',
      pillFg: '#fee2e2',
      label: 'SYNC DRIFT!',
      maxRadius: 54,
      startMs: nowMs,
      durationMs: 1300,
    });
    if (this.bursts.length > 18) this.bursts.shift();
  }

  public draw(input: ArenaRenderInput): void {
    const ctx = this.ctx;
    if (ctx === null) return;

    const dpr = Math.max(1, window.devicePixelRatio || 1);
    const w = this.canvas.clientWidth || 720;
    const h = this.canvas.clientHeight || 460;
    const pw = Math.round(w * dpr);
    const ph = Math.round(h * dpr);
    if (this.canvas.width !== pw || this.canvas.height !== ph) {
      this.canvas.width = pw;
      this.canvas.height = ph;
    }

    this.pruneBursts(input.nowMs);
    this.prunePackets(input.nowMs);
    this.trackStateChanges('p1', input.p1Hud, this.trailsP1, this.prevOrbsP1, input.nowMs);
    if (input.p2Hud !== undefined) {
      this.trackStateChanges('p2', input.p2Hud, this.trailsP2, this.prevOrbsP2, input.nowMs);
    }

    ctx.save();
    ctx.scale(dpr, dpr);

    // Calm observatory canvas surface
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
        subtitle:
          input.syncMode === 'rollback'
            ? `Instant response (+${input.predictionLead}f ahead of server)`
            : 'Waits for server confirmation',
        accent: '#38bdf8',
        hud: input.p1Hud,
        confirmedHud: input.syncMode === 'rollback' ? input.p1ConfirmedHud : null,
        pointerTarget: input.pointerTarget,
        trails: this.trailsP1,
        nowMs: input.nowMs,
        hasDrift: input.hasDrift,
        isSingleView: false,
      });

      this.drawArenaPane(ctx, {
        pane: 'p2',
        x0: paneW + SPLIT_GAP_PX,
        y0: 0,
        w: paneW,
        h,
        title: 'PEER 2 · FRIEND ACROSS NET',
        subtitle: `Simulated ${Math.round(input.rttMs)} ms round-trip lag`,
        accent: '#f59e0b',
        hud: input.p2Hud,
        confirmedHud: null,
        pointerTarget: null,
        trails: this.trailsP2,
        nowMs: input.nowMs,
        hasDrift: false,
        isSingleView: false,
      });

      // Dedicated clean network gutter between Pane 1 and Pane 2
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

      // Animated real network packets flying across the center wire
      this.drawFlyingPackets(ctx, midX, h, input.nowMs);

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
        subtitle:
          input.syncMode === 'rollback'
            ? `Rollback active · Predicting +${input.predictionLead}f ahead of server`
            : 'Lockstep active · Waiting for confirmed server ticks',
        accent: '#38bdf8',
        hud: input.p1Hud,
        confirmedHud: input.syncMode === 'rollback' ? input.p1ConfirmedHud : null,
        pointerTarget: input.pointerTarget,
        trails: this.trailsP1,
        nowMs: input.nowMs,
        hasDrift: input.hasDrift,
        isSingleView: true,
      });
    }

    // Budget spike edge alert
    if (input.nowMs < input.budgetFlashUntilMs) {
      const ratio = (input.budgetFlashUntilMs - input.nowMs) / 1400;
      ctx.strokeStyle = `rgba(245, 158, 11, ${Math.min(0.9, ratio).toFixed(2)})`;
      ctx.lineWidth = 4;
      ctx.strokeRect(2, 2, w - 4, h - 4);
      this.drawPill(ctx, w - 92, h - 24, 'BUDGET SPIKE', '#78350f', '#f59e0b', '#fef3c7', 11);
    }

    ctx.restore();
  }

  private drawFlyingPackets(
    ctx: CanvasRenderingContext2D,
    midX: number,
    h: number,
    nowMs: number,
  ): void {
    const bridgeHalf = 46;
    const centerY = h * 0.54;

    ctx.save();
    // Subtle labeled network bridge track
    ctx.fillStyle = 'rgba(8, 13, 20, 0.85)';
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.22)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(midX - 24, centerY - 56, 48, 18, 9);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = '#94a3b8';
    ctx.font = '700 10px ui-monospace, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('NET', midX, centerY - 46.5);

    ctx.strokeStyle = 'rgba(148, 163, 184, 0.14)';
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(midX - bridgeHalf, centerY - 20);
    ctx.lineTo(midX + bridgeHalf, centerY - 20);
    ctx.moveTo(midX - bridgeHalf, centerY + 20);
    ctx.lineTo(midX + bridgeHalf, centerY + 20);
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
      const baseColor =
        pkt.transport === 'p2p'
          ? '#c084fc'
          : pkt.fromSlot === 1
            ? '#38bdf8'
            : '#f59e0b';
      const tailX = startX + (endX - startX) * Math.max(0, progress - 0.18);

      ctx.strokeStyle = hexWithAlpha(baseColor, 0.5);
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
      readonly confirmedHud: LabHud | null;
      readonly pointerTarget: PointerTargetView | null;
      readonly trails: readonly TrailSample[][];
      readonly nowMs: number;
      readonly hasDrift: boolean;
      readonly isSingleView: boolean;
    },
  ): void {
    const { x0, y0, w, h, hud, confirmedHud, pointerTarget, trails, nowMs } = cfg;
    const headerH = PANE_HEADER_H;
    const playY0 = y0 + headerH;
    const playH = Math.max(120, h - headerH);
    const cellW = w / LAB_ARENA_W;
    const cellH = playH / LAB_ARENA_H;
    const playerRadius = cfg.isSingleView ? 18 : 16;

    ctx.save();
    ctx.beginPath();
    ctx.rect(x0, y0, w, h);
    ctx.clip();

    // Subtle spatial coordinate grid inside the playfield
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.08)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let gx = 4; gx < LAB_ARENA_W; gx += 4) {
      ctx.moveTo(x0 + gx * cellW, playY0);
      ctx.lineTo(x0 + gx * cellW, playY0 + playH);
    }
    for (let gy = 4; gy < LAB_ARENA_H; gy += 4) {
      ctx.moveTo(x0, playY0 + gy * cellH);
      ctx.lineTo(x0 + w, playY0 + gy * cellH);
    }
    ctx.stroke();

    // Clean inner boundary frame
    ctx.strokeStyle = cfg.hasDrift
      ? 'rgba(248, 113, 113, 0.5)'
      : 'rgba(148, 163, 184, 0.16)';
    ctx.lineWidth = 1;
    ctx.strokeRect(x0 + cellW * 0.8, playY0 + cellH * 0.8, w - cellW * 1.6, playH - cellH * 1.6);

    // Click / drag steering target marker
    if (pointerTarget !== null) {
      const tx = x0 + pointerTarget.xTile * cellW;
      const ty = playY0 + pointerTarget.yTile * cellH;
      const age = Math.max(0, nowMs - pointerTarget.clickedAtMs);
      if (age < 650) {
        const t = age / 650;
        ctx.strokeStyle = hexWithAlpha('#38bdf8', (1 - t) * 0.9);
        ctx.lineWidth = 2.2;
        ctx.beginPath();
        ctx.arc(tx, ty, 8 + t * 28, 0, Math.PI * 2);
        ctx.stroke();
      }
      if (pointerTarget.active) {
        ctx.strokeStyle = 'rgba(56, 189, 248, 0.9)';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(tx, ty, 10, 0, Math.PI * 2);
        ctx.moveTo(tx - 15, ty);
        ctx.lineTo(tx - 6, ty);
        ctx.moveTo(tx + 6, ty);
        ctx.lineTo(tx + 15, ty);
        ctx.moveTo(tx, ty - 15);
        ctx.lineTo(tx, ty - 6);
        ctx.moveTo(tx, ty + 6);
        ctx.lineTo(tx, ty + 15);
        ctx.stroke();
      }
    }

    if (hud !== undefined) {
      // Clean emerald target orbs (crisp ring + glowing core, zero muddy halo fog)
      const pulse = 0.5 + 0.5 * Math.sin(nowMs * 0.005);
      for (let i = 0; i < hud.orbs.length; i += 1) {
        const orb = hud.orbs[i];
        if (orb === undefined) continue;
        const ox = x0 + (orb.xQ10 / Q10_SCALE) * cellW;
        const oy = playY0 + (orb.yQ10 / Q10_SCALE) * cellH;

        ctx.strokeStyle = 'rgba(52, 211, 153, 0.5)';
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.arc(ox, oy, 11 + pulse * 2.5, 0, Math.PI * 2);
        ctx.stroke();

        ctx.fillStyle = '#10b981';
        ctx.beginPath();
        ctx.arc(ox, oy, 7.5, 0, Math.PI * 2);
        ctx.fill();

        ctx.fillStyle = '#d1fae5';
        ctx.beginPath();
        ctx.arc(ox - 2, oy - 2, 2.3, 0, Math.PI * 2);
        ctx.fill();
      }

      // Smooth fading ribbon trails (clearly shows direction without cluttered arrows)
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
          ctx.lineWidth = 2 + frac * 7;
          ctx.lineCap = 'round';
          ctx.beginPath();
          ctx.moveTo(x0 + prev.x * cellW, playY0 + prev.y * cellH);
          ctx.lineTo(x0 + curr.x * cellW, playY0 + curr.y * cellH);
          ctx.stroke();
        }
      }

      // Confirmed "Server Truth" ghost ring + readable SERVER pill when lagging behind P1
      if (confirmedHud !== null) {
        const cp = confirmedHud.players[0];
        const pp = hud.players[0];
        if (cp !== undefined && pp !== undefined) {
          const cx = x0 + (cp.xQ10 / Q10_SCALE) * cellW;
          const cy = playY0 + (cp.yQ10 / Q10_SCALE) * cellH;
          const px = x0 + (pp.xQ10 / Q10_SCALE) * cellW;
          const py = playY0 + (pp.yQ10 / Q10_SCALE) * cellH;
          const dist = Math.hypot(px - cx, py - cy);

          if (dist > 10) {
            ctx.strokeStyle = 'rgba(125, 211, 252, 0.72)';
            ctx.lineWidth = 2.2;
            ctx.setLineDash([5, 4]);
            ctx.beginPath();
            ctx.moveTo(cx, cy);
            ctx.lineTo(px, py);
            ctx.stroke();
            ctx.setLineDash([]);
          }

          ctx.strokeStyle = 'rgba(125, 211, 252, 0.88)';
          ctx.lineWidth = 2.4;
          ctx.setLineDash([5, 4]);
          ctx.beginPath();
          ctx.arc(cx, cy, playerRadius + 1, 0, Math.PI * 2);
          ctx.stroke();
          ctx.setLineDash([]);

          if (dist > 22) {
            this.drawPill(
              ctx,
              cx,
              cy - playerRadius - 14,
              'SERVER',
              'rgba(12, 34, 56, 0.92)',
              'rgba(125, 211, 252, 0.85)',
              '#e0f2fe',
              10,
            );
          }
        }
      }

      // Large, clean, high-contrast player discs (zero spiky arrow clutter)
      for (let i = 0; i < hud.players.length; i += 1) {
        const p = hud.players[i];
        if (p === undefined) continue;
        const px = x0 + (p.xQ10 / Q10_SCALE) * cellW;
        const py = playY0 + (p.yQ10 / Q10_SCALE) * cellH;
        const color = PLAYER_COLORS[i] ?? '#e6edf7';

        // Drift red alert ring on P1
        if (i === 0 && cfg.hasDrift) {
          const alertR = playerRadius + 8 + 4 * Math.sin(nowMs * 0.015);
          ctx.strokeStyle = 'rgba(248, 113, 113, 0.95)';
          ctx.lineWidth = 3;
          ctx.beginPath();
          ctx.arc(px, py, alertR, 0, Math.PI * 2);
          ctx.stroke();
        }

        // Crisp dark outline + solid vibrant disc
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(px, py, playerRadius, 0, Math.PI * 2);
        ctx.fill();

        ctx.strokeStyle = '#070b10';
        ctx.lineWidth = 2.8;
        ctx.stroke();

        // Inner highlight ring for polish
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.32)';
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.arc(px, py, playerRadius - 2.5, 0, Math.PI * 2);
        ctx.stroke();

        ctx.fillStyle = '#070b10';
        ctx.font = '800 13px system-ui, -apple-system, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(`P${p.slot}`, px, py + 0.5);
      }
    }

    // Readable shockwave bursts & crisp pill popups (+1, REWIND 5f, SYNC DRIFT!)
    for (let i = 0; i < this.bursts.length; i += 1) {
      const b = this.bursts[i];
      if (b === undefined || b.pane !== cfg.pane) continue;
      const t = (nowMs - b.startMs) / b.durationMs;
      if (t < 0 || t >= 1) continue;
      const bx = x0 + b.x * cellW;
      const by = playY0 + b.y * cellH;
      const fade = t < 0.7 ? 1 : (1 - t) / 0.3;
      const ringAlpha = 1 - t;
      const radius = playerRadius + t * b.maxRadius;

      ctx.strokeStyle = hexWithAlpha(b.color, ringAlpha * 0.85);
      ctx.lineWidth = 2.5 * ringAlpha + 0.8;
      ctx.beginPath();
      ctx.arc(bx, by, radius, 0, Math.PI * 2);
      ctx.stroke();

      if (b.label !== '') {
        const pillY = Math.max(playY0 + 18, by - playerRadius - 14 - t * 22);
        this.drawPill(
          ctx,
          Math.max(x0 + 48, Math.min(x0 + w - 48, bx)),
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

    // Clean full-width top header bar per pane (zero cramped floating box)
    ctx.fillStyle = '#0d1522';
    ctx.fillRect(x0, y0, w, headerH);
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.16)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x0, playY0);
    ctx.lineTo(x0 + w, playY0);
    ctx.stroke();

    // Accent dot + bold readable header title & subtitle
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
    trails: TrailSample[][],
    prevOrbs: Array<{ x: number; y: number }>,
    nowMs: number,
  ): void {
    if (hud === undefined) return;
    for (let i = 0; i < hud.players.length; i += 1) {
      const p = hud.players[i];
      const trail = trails[i];
      if (p === undefined || trail === undefined) continue;
      const x = p.xQ10 / Q10_SCALE;
      const y = p.yQ10 / Q10_SCALE;
      const last = trail[trail.length - 1];
      if (last === undefined || Math.hypot(x - last.x, y - last.y) > 0.1) {
        trail.push({ x, y });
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
          pane,
          x: prev.x,
          y: prev.y,
          color: '#34d399',
          pillBg: 'rgba(6, 78, 59, 0.94)',
          pillFg: '#d1fae5',
          label: '+1',
          maxRadius: 26,
          startMs: nowMs,
          durationMs: 850,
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
    const pw = tw + 18;
    const ph = fontSizePx + 11;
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
