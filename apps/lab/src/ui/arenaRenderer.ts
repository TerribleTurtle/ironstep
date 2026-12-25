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
const MAX_TRAIL_LEN = 22;
const SPLIT_GAP_PX = 10;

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
  }

  /** Convert a canvas-local CSS pixel point into a Peer 1 arena tile coordinate (returns null if outside Pane 1). */
  public clientPointToP1Tile(
    clientX: number,
    clientY: number,
  ): { readonly xTile: number; readonly yTile: number } | null {
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const localX = clientX - rect.left;
    const localY = clientY - rect.top;
    const paneW = this.lastRenderedSplit ? (rect.width - SPLIT_GAP_PX) / 2 : rect.width;
    if (localX < 0 || localX > paneW || localY < 0 || localY > rect.height) {
      return null;
    }
    const xTile = Math.max(1, Math.min(LAB_ARENA_W - 1, (localX / paneW) * LAB_ARENA_W));
    const yTile = Math.max(1, Math.min(LAB_ARENA_H - 1, (localY / rect.height) * LAB_ARENA_H));
    return { xTile, yTile };
  }

  public pushPacket(ev: VirtualPacketEvent, nowMs: number): void {
    const laneStep = (this.packetLaneCounter++ % 5) - 2;
    this.packets.push({
      fromSlot: ev.fromSlot,
      transport: ev.transport,
      dropped: ev.dropped,
      laneOffset: laneStep * 13,
      startMs: nowMs,
      durationMs: Math.max(140, Math.min(900, ev.durationMs * 1.45)),
    });
    if (this.packets.length > 42) {
      this.packets.shift();
    }
  }

  public triggerRollbackPulse(
    xQ10: number,
    yQ10: number,
    depthFrames: number,
    nowMs: number,
  ): void {
    this.bursts.push({
      pane: 'p1',
      x: xQ10 / Q10_SCALE,
      y: yQ10 / Q10_SCALE,
      color: '#fb7185',
      label: `REWIND -${depthFrames}f`,
      maxRadius: 34,
      startMs: nowMs,
      durationMs: 650,
    });
    if (this.bursts.length > 24) this.bursts.shift();
  }

  public triggerDesyncBurst(xQ10: number, yQ10: number, nowMs: number): void {
    this.bursts.push({
      pane: 'p1',
      x: xQ10 / Q10_SCALE,
      y: yQ10 / Q10_SCALE,
      color: '#ef4444',
      label: 'SYNC DRIFT!',
      maxRadius: 48,
      startMs: nowMs,
      durationMs: 1100,
    });
    if (this.bursts.length > 24) this.bursts.shift();
  }

  public draw(input: ArenaRenderInput): void {
    const ctx = this.ctx;
    if (ctx === null) return;

    const dpr = Math.max(1, window.devicePixelRatio || 1);
    const w = this.canvas.clientWidth || 640;
    const h = this.canvas.clientHeight || 400;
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

    // Rich dark observatory backdrop
    const bgGrad = ctx.createRadialGradient(
      w * 0.5,
      h * 0.45,
      20,
      w * 0.5,
      h * 0.5,
      Math.max(w, h) * 0.72,
    );
    bgGrad.addColorStop(0, '#101826');
    bgGrad.addColorStop(1, '#070b10');
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, w, h);

    const useSplit = input.splitView && input.p2Hud !== undefined && w >= 520;
    this.lastRenderedSplit = useSplit;

    if (useSplit) {
      const paneW = (w - SPLIT_GAP_PX) / 2;
      this.drawArenaPane(ctx, {
        pane: 'p1',
        x0: 0,
        y0: 0,
        w: paneW,
        h,
        title: 'PEER 1 VIEW (YOUR SCREEN)',
        subtitle:
          input.syncMode === 'rollback'
            ? `Instant predict · +${input.predictionLead}f ahead`
            : 'Waits for server turn',
        accent: '#38bdf8',
        hud: input.p1Hud,
        confirmedHud: input.syncMode === 'rollback' ? input.p1ConfirmedHud : null,
        pointerTarget: input.pointerTarget,
        trails: this.trailsP1,
        nowMs: input.nowMs,
        hasDrift: input.hasDrift,
        driftArmed: input.driftArmed,
        predictionLead: input.predictionLead,
      });

      this.drawArenaPane(ctx, {
        pane: 'p2',
        x0: paneW + SPLIT_GAP_PX,
        y0: 0,
        w: paneW,
        h,
        title: 'PEER 2 VIEW (FRIEND ACROSS NET)',
        subtitle: `Simulated ${Math.round(input.rttMs)} ms round-trip`,
        accent: '#f59e0b',
        hud: input.p2Hud,
        confirmedHud: null,
        pointerTarget: null,
        trails: this.trailsP2,
        nowMs: input.nowMs,
        hasDrift: false,
        driftArmed: false,
        predictionLead: 0,
      });

      // Center divider & live sync bridge
      const midX = paneW + SPLIT_GAP_PX / 2;
      ctx.strokeStyle = input.hasDrift ? 'rgba(248, 113, 113, 0.75)' : 'rgba(56, 189, 248, 0.35)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(midX, 0);
      ctx.lineTo(midX, h);
      ctx.stroke();

      // Animated real network packets flying across the center wire
      this.drawFlyingPackets(ctx, midX, h, input.nowMs);

      const badgeText = input.hasDrift
        ? 'OUT OF SYNC !'
        : input.driftArmed
          ? 'CHECKING...'
          : 'IN SYNC ✓';
      const badgeBg = input.hasDrift ? '#7f1d1d' : input.driftArmed ? '#78350f' : '#064e3b';
      const badgeBorder = input.hasDrift ? '#f87171' : input.driftArmed ? '#fbbf24' : '#34d399';
      const badgeTextColor = input.hasDrift ? '#fecaca' : input.driftArmed ? '#fde68a' : '#a7f3d0';
      // Positioned cleanly below the 34px-tall top pane headers (y=10..44) so it never overlaps Peer 2's title
      this.drawPill(ctx, midX, 58, badgeText, badgeBg, badgeBorder, badgeTextColor);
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
        driftArmed: input.driftArmed,
        predictionLead: input.predictionLead,
      });
    }

    // Budget spike edge flash
    if (input.nowMs < input.budgetFlashUntilMs) {
      const ratio = (input.budgetFlashUntilMs - input.nowMs) / 1400;
      ctx.strokeStyle = `rgba(245, 158, 11, ${Math.min(0.85, ratio).toFixed(2)})`;
      ctx.lineWidth = 5;
      ctx.strokeRect(2.5, 2.5, w - 5, h - 5);
      this.drawPill(ctx, w - 110, h - 22, 'BUDGET SPIKE !', '#78350f', '#f59e0b', '#fef3c7');
    }

    ctx.restore();
  }

  private drawFlyingPackets(
    ctx: CanvasRenderingContext2D,
    midX: number,
    h: number,
    nowMs: number,
  ): void {
    const bridgeHalf = 52;
    const centerY = h * 0.52;

    // Subtle wire guide rails behind packets
    ctx.save();
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.14)';
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 4]);
    ctx.beginPath();
    ctx.moveTo(midX - bridgeHalf, centerY - 26);
    ctx.lineTo(midX + bridgeHalf, centerY - 26);
    ctx.moveTo(midX - bridgeHalf, centerY + 26);
    ctx.lineTo(midX + bridgeHalf, centerY + 26);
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
        // Packet reaches midpoint and pops with red DROP burst
        const travel = Math.min(0.5, progress);
        const px = startX + (endX - startX) * travel;
        if (progress < 0.5) {
          ctx.fillStyle = '#f87171';
          ctx.beginPath();
          ctx.arc(px, y, 4, 0, Math.PI * 2);
          ctx.fill();
        } else {
          const fade = 1 - (progress - 0.5) * 2;
          ctx.strokeStyle = hexWithAlpha('#ef4444', fade);
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.arc(px, y, 6 + (1 - fade) * 14, 0, Math.PI * 2);
          ctx.stroke();
          ctx.fillStyle = hexWithAlpha('#fecaca', fade);
          ctx.font = 'bold 9px ui-monospace, monospace';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'bottom';
          ctx.fillText('✕ DROP', px, y - 6);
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
      const tailX = startX + (endX - startX) * Math.max(0, progress - 0.14);

      ctx.strokeStyle = hexWithAlpha(baseColor, 0.45);
      ctx.lineWidth = 3;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(tailX, y);
      ctx.lineTo(px, y);
      ctx.stroke();

      ctx.fillStyle = baseColor;
      ctx.beginPath();
      ctx.arc(px, y, 3.8, 0, Math.PI * 2);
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
      readonly driftArmed: boolean;
      readonly predictionLead: number;
    },
  ): void {
    const { x0, y0, w, h, hud, confirmedHud, pointerTarget, trails, nowMs } = cfg;
    ctx.save();
    ctx.beginPath();
    ctx.rect(x0, y0, w, h);
    ctx.clip();

    const cellW = w / LAB_ARENA_W;
    const cellH = h / LAB_ARENA_H;

    // Subtle crisp grid
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.08)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let gx = 4; gx < LAB_ARENA_W; gx += 4) {
      ctx.moveTo(x0 + gx * cellW, y0);
      ctx.lineTo(x0 + gx * cellW, y0 + h);
    }
    for (let gy = 4; gy < LAB_ARENA_H; gy += 4) {
      ctx.moveTo(x0, y0 + gy * cellH);
      ctx.lineTo(x0 + w, y0 + gy * cellH);
    }
    ctx.stroke();

    // Arena inner boundary frame
    ctx.strokeStyle = cfg.hasDrift
      ? 'rgba(248, 113, 113, 0.45)'
      : 'rgba(56, 189, 248, 0.14)';
    ctx.lineWidth = 1;
    ctx.strokeRect(x0 + cellW, y0 + cellH, w - cellW * 2, h - cellH * 2);

    // Click / drag steering target ripple
    if (pointerTarget !== null) {
      const tx = x0 + pointerTarget.xTile * cellW;
      const ty = y0 + pointerTarget.yTile * cellH;
      const age = Math.max(0, nowMs - pointerTarget.clickedAtMs);
      if (age < 550) {
        const t = age / 550;
        ctx.strokeStyle = hexWithAlpha('#38bdf8', (1 - t) * 0.85);
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(tx, ty, 6 + t * 24, 0, Math.PI * 2);
        ctx.stroke();
      }
      if (pointerTarget.active) {
        ctx.strokeStyle = 'rgba(56, 189, 248, 0.8)';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(tx, ty, 8, 0, Math.PI * 2);
        ctx.moveTo(tx - 12, ty);
        ctx.lineTo(tx - 5, ty);
        ctx.moveTo(tx + 5, ty);
        ctx.lineTo(tx + 12, ty);
        ctx.moveTo(tx, ty - 12);
        ctx.lineTo(tx, ty - 5);
        ctx.moveTo(tx, ty + 5);
        ctx.lineTo(tx, ty + 12);
        ctx.stroke();
      }
    }

    if (hud !== undefined) {
      // Glowing pulsing collectible orbs
      const pulse = 0.5 + 0.5 * Math.sin(nowMs * 0.006);
      for (let i = 0; i < hud.orbs.length; i += 1) {
        const orb = hud.orbs[i];
        if (orb === undefined) continue;
        const ox = x0 + (orb.xQ10 / Q10_SCALE) * cellW;
        const oy = y0 + (orb.yQ10 / Q10_SCALE) * cellH;

        const glow = ctx.createRadialGradient(ox, oy, 2, ox, oy, 16 + pulse * 4);
        glow.addColorStop(0, 'rgba(52, 211, 153, 0.55)');
        glow.addColorStop(1, 'rgba(52, 211, 153, 0)');
        ctx.fillStyle = glow;
        ctx.beginPath();
        ctx.arc(ox, oy, 16 + pulse * 4, 0, Math.PI * 2);
        ctx.fill();

        ctx.strokeStyle = 'rgba(110, 231, 183, 0.65)';
        ctx.lineWidth = 1.25;
        ctx.beginPath();
        ctx.arc(ox, oy, 8 + pulse * 2.5, 0, Math.PI * 2);
        ctx.stroke();

        ctx.fillStyle = '#34d399';
        ctx.beginPath();
        ctx.arc(ox, oy, 5.5, 0, Math.PI * 2);
        ctx.fill();

        ctx.fillStyle = '#ecfdf5';
        ctx.beginPath();
        ctx.arc(ox - 1.5, oy - 1.5, 1.8, 0, Math.PI * 2);
        ctx.fill();
      }

      // Motion trails for each player
      for (let i = 0; i < hud.players.length; i += 1) {
        const trail = trails[i];
        if (trail === undefined || trail.length < 2) continue;
        const baseColor = PLAYER_COLORS[i] ?? '#e6edf7';
        for (let k = 1; k < trail.length; k += 1) {
          const prev = trail[k - 1];
          const curr = trail[k];
          if (prev === undefined || curr === undefined) continue;
          const alpha = (k / trail.length) * 0.42;
          ctx.strokeStyle = hexWithAlpha(baseColor, alpha);
          ctx.lineWidth = 1.5 + (k / trail.length) * 5.5;
          ctx.lineCap = 'round';
          ctx.beginPath();
          ctx.moveTo(x0 + prev.x * cellW, y0 + prev.y * cellH);
          ctx.lineTo(x0 + curr.x * cellW, y0 + curr.y * cellH);
          ctx.stroke();
        }
      }

      // Confirmed "Server Truth" ghost ring + lag-gap tether for P1 in rollback mode
      if (confirmedHud !== null) {
        const cp = confirmedHud.players[0];
        const pp = hud.players[0];
        if (cp !== undefined && pp !== undefined) {
          const cx = x0 + (cp.xQ10 / Q10_SCALE) * cellW;
          const cy = y0 + (cp.yQ10 / Q10_SCALE) * cellH;
          const px = x0 + (pp.xQ10 / Q10_SCALE) * cellW;
          const py = y0 + (pp.yQ10 / Q10_SCALE) * cellH;
          const dist = Math.hypot(px - cx, py - cy);

          if (dist > 6) {
            ctx.strokeStyle = 'rgba(56, 189, 248, 0.55)';
            ctx.lineWidth = 1.8;
            ctx.setLineDash([4, 4]);
            ctx.beginPath();
            ctx.moveTo(cx, cy);
            ctx.lineTo(px, py);
            ctx.stroke();
            ctx.setLineDash([]);
          }

          ctx.strokeStyle = 'rgba(125, 211, 252, 0.72)';
          ctx.lineWidth = 2;
          ctx.setLineDash([4, 3]);
          ctx.beginPath();
          ctx.arc(cx, cy, 13, 0, Math.PI * 2);
          ctx.stroke();
          ctx.setLineDash([]);

          if (dist > 16) {
            ctx.fillStyle = 'rgba(125, 211, 252, 0.9)';
            ctx.font = '600 9px ui-monospace, monospace';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'bottom';
            ctx.fillText('SERVER', cx, cy - 16);
          }
        }
      }

      // Players with outer glow + velocity chevron + badge
      for (let i = 0; i < hud.players.length; i += 1) {
        const p = hud.players[i];
        if (p === undefined) continue;
        const px = x0 + (p.xQ10 / Q10_SCALE) * cellW;
        const py = y0 + (p.yQ10 / Q10_SCALE) * cellH;
        const color = PLAYER_COLORS[i] ?? '#e6edf7';

        // Drift red alert ring on P1
        if (i === 0 && cfg.hasDrift) {
          const alertR = 19 + 4 * Math.sin(nowMs * 0.015);
          ctx.strokeStyle = 'rgba(248, 113, 113, 0.9)';
          ctx.lineWidth = 2.5;
          ctx.beginPath();
          ctx.arc(px, py, alertR, 0, Math.PI * 2);
          ctx.stroke();
        }

        // Soft player halo
        const halo = ctx.createRadialGradient(px, py, 4, px, py, 22);
        halo.addColorStop(0, hexWithAlpha(color, 0.42));
        halo.addColorStop(1, hexWithAlpha(color, 0));
        ctx.fillStyle = halo;
        ctx.beginPath();
        ctx.arc(px, py, 22, 0, Math.PI * 2);
        ctx.fill();

        // Direction chevron when moving
        const speed = Math.hypot(p.vxQ10, p.vyQ10);
        if (speed > 20) {
          const angle = Math.atan2(p.vyQ10, p.vxQ10);
          ctx.save();
          ctx.translate(px, py);
          ctx.rotate(angle);
          ctx.fillStyle = hexWithAlpha(color, 0.85);
          ctx.beginPath();
          ctx.moveTo(18, 0);
          ctx.lineTo(12, -4.5);
          ctx.lineTo(12, 4.5);
          ctx.closePath();
          ctx.fill();
          ctx.restore();
        }

        // Player disc
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(px, py, 11.5, 0, Math.PI * 2);
        ctx.fill();

        ctx.strokeStyle = '#070b10';
        ctx.lineWidth = 2;
        ctx.stroke();

        ctx.fillStyle = '#070b10';
        ctx.font = 'bold 10px ui-monospace, monospace';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(`P${p.slot}`, px, py + 0.5);
      }
    }

    // Visual shockwave bursts & floating labels
    for (let i = 0; i < this.bursts.length; i += 1) {
      const b = this.bursts[i];
      if (b === undefined || b.pane !== cfg.pane) continue;
      const t = (nowMs - b.startMs) / b.durationMs;
      if (t < 0 || t >= 1) continue;
      const bx = x0 + b.x * cellW;
      const by = y0 + b.y * cellH;
      const alpha = 1 - t;
      const radius = 10 + t * b.maxRadius;

      ctx.strokeStyle = hexWithAlpha(b.color, alpha * 0.9);
      ctx.lineWidth = 2.5 * alpha + 0.5;
      ctx.beginPath();
      ctx.arc(bx, by, radius, 0, Math.PI * 2);
      ctx.stroke();

      if (b.label !== '') {
        ctx.fillStyle = hexWithAlpha(b.color, alpha);
        ctx.font = 'bold 10px ui-monospace, monospace';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'bottom';
        ctx.fillText(b.label, bx, by - 12 - t * 18);
      }
    }

    // Top-left pane header badge
    ctx.fillStyle = 'rgba(7, 11, 16, 0.78)';
    ctx.fillRect(x0 + 10, y0 + 10, Math.min(w - 20, 265), 34);
    ctx.strokeStyle = hexWithAlpha(cfg.accent, 0.4);
    ctx.lineWidth = 1;
    ctx.strokeRect(x0 + 10, y0 + 10, Math.min(w - 20, 265), 34);

    ctx.fillStyle = cfg.accent;
    ctx.font = '700 10px ui-monospace, monospace';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText(cfg.title, x0 + 18, y0 + 15);

    ctx.fillStyle = '#94a3b8';
    ctx.font = '11px system-ui, -apple-system, sans-serif';
    ctx.fillText(cfg.subtitle, x0 + 18, y0 + 28);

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
      if (last === undefined || Math.hypot(x - last.x, y - last.y) > 0.08) {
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
          label: '+1',
          maxRadius: 28,
          startMs: nowMs,
          durationMs: 560,
        });
        if (this.bursts.length > 24) this.bursts.shift();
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
  ): void {
    ctx.save();
    ctx.font = '700 10px ui-monospace, monospace';
    const tw = ctx.measureText(text).width;
    const pw = tw + 18;
    const ph = 20;
    const x = cx - pw / 2;
    const y = cy - ph / 2;
    const r = 10;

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
