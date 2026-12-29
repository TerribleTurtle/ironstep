import { describe, expect, it } from 'vitest';
import { Q10_SCALE } from '@terribleturtles/ironstep/sim';
import { LAB_ARENA_H, LAB_ARENA_W } from '../game/sim/labSim.ts';
import type { LabHud } from '../game/sim/labSim.ts';
import {
  ArenaTrackState,
  MAX_TRAIL_LEN,
  PANE_HEADER_H,
  PaneVisualTrack,
  REWIND_BADGE_COOLDOWN_MS,
  SPLIT_GAP_PX,
  SPLIT_MIN_WIDTH_PX,
  computePaneLayout,
} from './arenaTrackState.ts';
import type { ArenaRenderInput } from './arenaTrackState.ts';

function makeHud(
  p1x: number,
  p1y: number,
  p2x: number,
  p2y: number,
  options: { readonly score?: number; readonly orbX?: number; readonly orbY?: number } = {},
): LabHud {
  return {
    score: options.score ?? 0,
    players: [
      { slot: 1, xQ10: Math.round(p1x * Q10_SCALE), yQ10: Math.round(p1y * Q10_SCALE), vxQ10: 0, vyQ10: 0 },
      { slot: 2, xQ10: Math.round(p2x * Q10_SCALE), yQ10: Math.round(p2y * Q10_SCALE), vxQ10: 0, vyQ10: 0 },
    ],
    orbs: [
      {
        xQ10: Math.round((options.orbX ?? 10) * Q10_SCALE),
        yQ10: Math.round((options.orbY ?? 8) * Q10_SCALE),
      },
    ],
  };
}

function makeRenderInput(overrides: Partial<ArenaRenderInput> = {}): ArenaRenderInput {
  return {
    nowMs: 1000,
    syncMode: 'rollback',
    tickHz: 30,
    splitView: true,
    xrayEnabled: true,
    p1Hud: makeHud(4, 5, 12, 9),
    p1Tick: 1,
    p1RollbackCount: 0,
    p1LocalSlot: 1,
    p1ConfirmedHud: null,
    p2Hud: makeHud(4, 5, 12, 9),
    p2Tick: 1,
    p2RollbackCount: 0,
    pointerTarget: null,
    predictionLead: 0,
    rttMs: 25,
    hasDrift: false,
    driftedSlots: [],
    driftArmed: false,
    budgetFlashUntilMs: 0,
    ...overrides,
  };
}

describe('arenaTrackState', () => {
  it('computes centered square-tile pane layout below the header bar', () => {
    const layout = computePaneLayout(0, 0, 800, 448);
    expect(layout.playW / LAB_ARENA_W).toBeCloseTo(layout.cellSize, 6);
    expect(layout.playH / LAB_ARENA_H).toBeCloseTo(layout.cellSize, 6);
    expect(layout.playY).toBeGreaterThanOrEqual(PANE_HEADER_H);
    expect(layout.playX).toBeGreaterThan(0);
    expect(layout.playX * 2 + layout.playW).toBeCloseTo(800, 6);
  });

  it('interpolates ticks smoothly and applies VisualErrorSmoother to remote rollbacks', () => {
    const track = new PaneVisualTrack();
    const hud1 = makeHud(4, 5, 10, 8);
    track.sync(hud1, 1, 0, 1, 1000, 16.67, 20);
    expect(track.getRenderPos(0, 1000)).toEqual({ x: 4, y: 5 });
    expect(track.getRenderPos(1, 1000)).toEqual({ x: 10, y: 8 });

    // Advance 1 tick at 20 Hz (50 ms/tick)
    const hud2 = makeHud(5, 5, 10.5, 8);
    track.sync(hud2, 2, 0, 1, 1050, 50, 20);
    const mid = track.getRenderPos(0, 1075);
    expect(mid.x).toBeCloseTo(4.5, 4);
    expect(mid.y).toBeCloseTo(5, 4);
    const end = track.getRenderPos(0, 1100);
    expect(end.x).toBeCloseTo(5, 4);

    // Record lastRender for remote peer (slot 2, index 1) before rollback
    const remoteBefore = track.getRenderPos(1, 1100);
    expect(remoteBefore.x).toBeCloseTo(10.5, 4);

    // Rollback moves local P1 to (6, 5) and remote P2 to (12.5, 8)
    const hudRb = makeHud(6, 5, 12.5, 8);
    track.sync(hudRb, 3, 1, 1, 1100, 16.67, 20);

    // Local player snaps cleanly; remote player maintains C0 continuity via smoother offset
    expect(track.getRenderPos(0, 1100).x).toBeCloseTo(6, 4);
    expect(track.getRenderPos(1, 1100).x).toBeCloseTo(10.5, 2);

    // Decaying over time converges remote player toward corrected 12.5
    track.sync(hudRb, 3, 1, 1, 1400, 300, 20);
    const remoteAfterDecay = track.getRenderPos(1, 1400);
    expect(remoteAfterDecay.x).toBeGreaterThan(12.2);
    expect(remoteAfterDecay.x).toBeLessThanOrEqual(12.51);
  });

  it('tracks split layout, motion trails, and orb score bursts across frames', () => {
    const state = new ArenaTrackState();

    // Narrow viewport forces single pane even with splitView=true and p2Hud present
    const narrow = state.stepFrame(makeRenderInput({ nowMs: 1000 }), SPLIT_MIN_WIDTH_PX - 1);
    expect(narrow.useSplit).toBe(false);
    expect(state.isSplitActive()).toBe(false);

    // Wide viewport enables split view
    const wide = state.stepFrame(makeRenderInput({ nowMs: 1016 }), 900);
    expect(wide.useSplit).toBe(true);
    expect(state.isSplitActive()).toBe(true);

    // Score increments and orb relocates -> spawns +1 score burst at previous orb location
    const scoredHud = makeHud(4.5, 5, 12, 9, { score: 1, orbX: 18, orbY: 12 });
    state.stepFrame(
      makeRenderInput({
        nowMs: 1050,
        p1Hud: scoredHud,
        p1Tick: 2,
      }),
      900,
    );
    const scoreBurst = state.bursts.find((b) => b.kind === 'score' && b.pane === 'p1');
    expect(scoreBurst).toBeDefined();
    expect(scoreBurst?.label).toBe('+1');
    expect(scoreBurst?.x).toBeCloseTo(10, 4);
    expect(scoreBurst?.y).toBeCloseTo(8, 4);

    // Trail buffer caps at MAX_TRAIL_LEN
    for (let step = 0; step < MAX_TRAIL_LEN + 8; step += 1) {
      const movedHud = makeHud(4 + step * 0.5, 5, 12, 9, { score: 1, orbX: 18, orbY: 12 });
      state.stepFrame(
        makeRenderInput({
          nowMs: 1100 + step * 40,
          p1Hud: movedHud,
          p1Tick: 3 + step,
        }),
        900,
      );
    }
    expect(state.trailsP1[0]?.length).toBeLessThanOrEqual(MAX_TRAIL_LEN);
  });

  it('maps canvas-local CSS points into Peer 1 tiles for single and split panes', () => {
    const state = new ArenaTrackState();

    // Single pane mode
    state.stepFrame(makeRenderInput({ splitView: false }), 800);
    expect(state.mapLocalPointToP1Tile(100, 20, 800, 448, false)).toBeNull(); // header area
    const singleLayout = computePaneLayout(0, 0, 800, 448);
    const centerSingle = state.mapLocalPointToP1Tile(
      singleLayout.playX + singleLayout.playW / 2,
      singleLayout.playY + singleLayout.playH / 2,
      800,
      448,
      true,
    );
    expect(centerSingle?.xTile).toBeCloseTo(LAB_ARENA_W / 2, 4);
    expect(centerSingle?.yTile).toBeCloseTo(LAB_ARENA_H / 2, 4);

    // Outside playfield padding returns null when requireInsidePlayfield=true, clamps when false
    expect(state.mapLocalPointToP1Tile(2, PANE_HEADER_H + 10, 800, 448, true)).toBeNull();
    const clamped = state.mapLocalPointToP1Tile(2, PANE_HEADER_H + 10, 800, 448, false);
    expect(clamped?.xTile).toBe(1);

    // Split pane mode rejects clicks in gutter / Pane 2
    state.stepFrame(makeRenderInput({ splitView: true }), 900);
    const paneW = (900 - SPLIT_GAP_PX) / 2;
    expect(state.mapLocalPointToP1Tile(paneW + 10, PANE_HEADER_H + 40, 900, 448, false)).toBeNull();
    const splitLayout = computePaneLayout(0, 0, paneW, 448);
    const p1Center = state.mapLocalPointToP1Tile(
      splitLayout.playX + splitLayout.playW / 2,
      splitLayout.playY + splitLayout.playH / 2,
      900,
      448,
      true,
    );
    expect(p1Center?.xTile).toBeCloseTo(LAB_ARENA_W / 2, 4);
  });

  it('samples flying packets, computes rolling KB/s, enforces rewind cooldown, and clears cleanly', () => {
    const state = new ArenaTrackState();

    // 5 tick packets -> only 1 visual packet pushed, all 5 counted in bandwidth
    for (let i = 0; i < 5; i += 1) {
      state.pushPacket(
        { fromSlot: 1, toSlot: 2, transport: 'ws', kind: 'tick', bytes: 256, dropped: false, durationMs: 200 },
        1000 + i * 10,
      );
    }
    expect(state.packets).toHaveLength(1);
    expect(state.computeRecentKbPerSec()).toBeCloseTo((5 * 256) / 1024, 5);

    // Input packet always added
    state.pushPacket(
      { fromSlot: 2, toSlot: 1, transport: 'p2p', kind: 'input', bytes: 512, dropped: true, durationMs: 300 },
      1100,
    );
    expect(state.packets).toHaveLength(2);
    expect(state.packets[1]?.dropped).toBe(true);

    // Rewind pulse ignores < 3 frames, shows label on first >= 3, suppresses label within cooldown
    state.triggerRollbackPulse(5 * Q10_SCALE, 5 * Q10_SCALE, 2, 1200);
    expect(state.bursts).toHaveLength(0);

    state.triggerRollbackPulse(5 * Q10_SCALE, 5 * Q10_SCALE, 4, 1200);
    expect(state.bursts).toHaveLength(1);
    expect(state.bursts[0]?.label).toBe('REWIND 4f');

    state.triggerRollbackPulse(5 * Q10_SCALE, 5 * Q10_SCALE, 5, 1200 + REWIND_BADGE_COOLDOWN_MS - 50);
    expect(state.bursts).toHaveLength(2);
    expect(state.bursts[1]?.label).toBe('');

    state.triggerDesyncBurst(6 * Q10_SCALE, 7 * Q10_SCALE, 1500);
    expect(state.bursts[2]?.label).toBe('SYNC DRIFT!');

    // Advancing past TTL prunes expired packets, bursts, and byte samples
    state.stepFrame(makeRenderInput({ nowMs: 4000, p1Hud: undefined, p2Hud: undefined }), 900);
    expect(state.packets).toHaveLength(0);
    expect(state.bursts).toHaveLength(0);
    expect(state.computeRecentKbPerSec()).toBe(0);

    // clear() resets all state
    state.triggerDesyncBurst(6 * Q10_SCALE, 7 * Q10_SCALE, 4100);
    state.clear();
    expect(state.bursts).toHaveLength(0);
    expect(state.packets).toHaveLength(0);
  });
});
