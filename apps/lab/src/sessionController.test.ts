import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ClientDiagnosticBugBundle } from '@terribleturtles/ironstep/net';
import type { ReplayBugBundleResult } from '@terribleturtles/ironstep/runtime';
import type { DevBudgetWarning } from '@terribleturtles/ironstep/sim';
import { LAB_PROTOCOL, parseLabJoinRoomRequest } from './game/net/protocol.ts';
import type { LabDigestSlot } from './game/net/protocol.ts';
import type { VirtualPacketEvent } from './game/net/virtualRelay.ts';
import { INPUT_RIGHT, INPUT_UP, createLabInputCmd } from './game/sim/labSim.ts';
import type { LabConfig } from './game/sim/labSim.ts';
import { tamperTickBundleFrame } from './impairmentTransport.ts';
import {
  LabSessionController,
  applyDemoPresetSettings,
  applyTopologyChangeSettings,
  buildTab2LinkHref,
} from './sessionController.ts';
import type { LabSessionCallbacks, LabSessionConfig } from './sessionController.ts';

async function waitForCondition(predicate: () => boolean, timeoutMs = 3000): Promise<boolean> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (predicate()) return true;
    await new Promise<void>((r) => globalThis.setTimeout(r, 20));
  }
  return predicate();
}

function makeCallbacks(overrides: { readonly isAutopilot?: () => boolean } = {}): {
  readonly callbacks: LabSessionCallbacks;
  readonly packets: VirtualPacketEvent[];
  readonly warnings: DevBudgetWarning[];
  readonly desyncResults: Array<{
    readonly result: ReplayBugBundleResult<LabConfig, LabDigestSlot>;
    readonly bundle: ClientDiagnosticBugBundle<LabDigestSlot>;
  }>;
  readonly desyncErrors: string[];
  readonly connectErrors: string[];
  resetCount: number;
  connectedCount: number;
  desyncArmedCount: number;
} {
  const packets: VirtualPacketEvent[] = [];
  const warnings: DevBudgetWarning[] = [];
  const desyncResults: Array<{
    readonly result: ReplayBugBundleResult<LabConfig, LabDigestSlot>;
    readonly bundle: ClientDiagnosticBugBundle<LabDigestSlot>;
  }> = [];
  const desyncErrors: string[] = [];
  const connectErrors: string[] = [];
  const tracker = {
    packets,
    warnings,
    desyncResults,
    desyncErrors,
    connectErrors,
    resetCount: 0,
    connectedCount: 0,
    desyncArmedCount: 0,
    callbacks: {
      isAutopilot: overrides.isAutopilot ?? (() => true),
      onPacketEvent: (ev: VirtualPacketEvent) => packets.push(ev),
      onBudgetWarning: (w: DevBudgetWarning) => warnings.push(w),
      onDesyncResult: (
        result: ReplayBugBundleResult<LabConfig, LabDigestSlot>,
        bundle: ClientDiagnosticBugBundle<LabDigestSlot>,
      ) => desyncResults.push({ result, bundle }),
      onDesyncError: (msg: string) => desyncErrors.push(msg),
      onSessionReset: () => {
        tracker.resetCount += 1;
      },
      onConnectError: (msg: string) => connectErrors.push(msg),
      onSessionConnected: () => {
        tracker.connectedCount += 1;
      },
      onDesyncArmed: () => {
        tracker.desyncArmedCount += 1;
      },
    } satisfies LabSessionCallbacks,
  };
  return tracker;
}

function makeSandboxConfig(overrides: Partial<LabSessionConfig> = {}): LabSessionConfig {
  return {
    topology: 'sandbox',
    syncMode: 'rollback',
    tickHz: 30,
    autoInputDelay: false,
    p2pEnabled: false,
    roomId: 'unit-lab',
    profile: { rttMs: 0, jitterMs: 0, lossPct: 0 },
    iceTestMode: 'stun',
    customConnectTimeoutMs: undefined,
    tamperGossipOnce: false,
    ...overrides,
  };
}

describe('apps/lab UI controls & active-config gossip tamper', () => {
  it('resets p2pEnabled when applying demo presets', () => {
    const base = {
      topology: 'live' as const,
      syncMode: 'lockstep' as const,
      tickHz: 20 as const,
      autoInputDelay: false,
      p2pEnabled: true,
      autopilot: false,
      profile: { rttMs: 180, jitterMs: 40, lossPct: 12 },
    };

    const wifi = applyDemoPresetSettings(base, 'wifi');
    expect(wifi.p2pEnabled).toBe(false);
    expect(wifi.topology).toBe('sandbox');
    expect(wifi.syncMode).toBe('rollback');
    expect(wifi.tickHz).toBe(20);
    expect(wifi.profile).toEqual({ rttMs: 25, jitterMs: 5, lossPct: 0 });

    const oceanRb = applyDemoPresetSettings(base, 'ocean-rollback');
    expect(oceanRb.p2pEnabled).toBe(false);
    expect(oceanRb.topology).toBe('sandbox');
    expect(oceanRb.syncMode).toBe('rollback');
    expect(oceanRb.tickHz).toBe(20);
    expect(oceanRb.profile).toEqual({ rttMs: 220, jitterMs: 35, lossPct: 0 });

    const oceanLs = applyDemoPresetSettings(base, 'ocean-lockstep');
    expect(oceanLs.p2pEnabled).toBe(false);
    expect(oceanLs.topology).toBe('sandbox');
    expect(oceanLs.syncMode).toBe('lockstep');
    expect(oceanLs.tickHz).toBe(20);

    const desync = applyDemoPresetSettings(base, 'desync', true);
    expect(desync.p2pEnabled).toBe(false);
    expect(desync.topology).toBe('sandbox');
    expect(desync.tickHz).toBe(20);

    // Desync preset leaves healthy sandbox settings intact when reset is not needed
    const healthySandbox = {
      ...base,
      topology: 'sandbox' as const,
      p2pEnabled: false,
      profile: { rttMs: 60, jitterMs: 15, lossPct: 0 },
    };
    expect(applyDemoPresetSettings(healthySandbox, 'desync', false)).toBe(healthySandbox);

    // Overload preset switches live back to sandbox when reset is needed, otherwise preserves settings
    const overloadReset = applyDemoPresetSettings(base, 'overload', true);
    expect(overloadReset.topology).toBe('sandbox');
    expect(overloadReset.p2pEnabled).toBe(false);
    expect(applyDemoPresetSettings(healthySandbox, 'overload', false)).toBe(healthySandbox);
  });

  it('clears all synthetic lag (rtt, jitter, loss) when switching to Live mode from any preset', () => {
    const afterOcean = applyTopologyChangeSettings(
      {
        topology: 'sandbox',
        syncMode: 'rollback',
        tickHz: 20,
        autoInputDelay: false,
        p2pEnabled: false,
        autopilot: true,
        profile: { rttMs: 220, jitterMs: 35, lossPct: 15 },
      },
      'live',
    );
    expect(afterOcean.topology).toBe('live');
    expect(afterOcean.tickHz).toBe(20);
    expect(afterOcean.profile).toEqual({ rttMs: 0, jitterMs: 0, lossPct: 0 });

    // Switching back to sandbox keeps current profile intact
    const backToSandbox = applyTopologyChangeSettings(
      { ...afterOcean, profile: { rttMs: 50, jitterMs: 10, lossPct: 2 } },
      'sandbox',
    );
    expect(backToSandbox.topology).toBe('sandbox');
    expect(backToSandbox.profile).toEqual({ rttMs: 50, jitterMs: 10, lossPct: 2 });
  });

  it('forwards hz, rtt, jitter, loss, and iceMode in the Tab 2 link and validates Lab join tickHz', () => {
    const href = buildTab2LinkHref({
      roomId: 'room-42',
      syncMode: 'lockstep',
      tickHz: 20,
      p2pEnabled: true,
      autoInputDelay: false,
      profile: { rttMs: 120, jitterMs: 25, lossPct: 5 },
      iceTestMode: 'turn',
    });
    const params = new URLSearchParams(href.slice(1));
    expect(params.get('mode')).toBe('live');
    expect(params.get('room')).toBe('room-42');
    expect(params.get('sync')).toBe('lockstep');
    expect(params.get('hz')).toBe('20');
    expect(params.get('p2p')).toBe('1');
    expect(params.get('autoDelay')).toBe('0');
    expect(params.get('rtt')).toBe('120');
    expect(params.get('jitter')).toBe('25');
    expect(params.get('loss')).toBe('5');
    expect(params.get('iceMode')).toBe('turn');

    // Whitespace-only roomId defaults to 'lab-room'
    const fallbackParams = new URLSearchParams(
      buildTab2LinkHref({
        roomId: '   ',
        syncMode: 'rollback',
        tickHz: 30,
        p2pEnabled: false,
        autoInputDelay: true,
        profile: { rttMs: 0, jitterMs: 0, lossPct: 0 },
        iceTestMode: 'stun',
      }).slice(1),
    );
    expect(fallbackParams.get('room')).toBe('lab-room');
    expect(fallbackParams.get('p2p')).toBe('0');
    expect(fallbackParams.get('autoDelay')).toBe('1');

    expect(parseLabJoinRoomRequest({ seed: 7, tickHz: 20 })).toEqual({ seed: 7, tickHz: 20 });
    expect(parseLabJoinRoomRequest({ tickHz: 30 })).toEqual({ tickHz: 30 });
    expect(parseLabJoinRoomRequest({})).toEqual({});
    expect(() => parseLabJoinRoomRequest({ tickHz: 60 })).toThrow(RangeError);
    expect(() => parseLabJoinRoomRequest({ tickHz: '20' })).toThrow(RangeError);
  });

  it('uses the active session config (e.g. 4P config) when tampering 0xd2 tick gossip frames', () => {
    const fourPlayerCfg = { tickHz: 30 as const, playerCount: 4 };
    const frame = LAB_PROTOCOL.encodeRtcTickBundleFrame(
      {
        branchId: 0,
        senderSlot: 3,
        entries: [{ tick: 12, commands: [createLabInputCmd(3, INPUT_UP, 12)] }],
      },
      fourPlayerCfg,
    );
    const tampered = tamperTickBundleFrame(frame, fourPlayerCfg);
    expect(tampered).not.toBeNull();
    if (tampered !== null) {
      const decoded = LAB_PROTOCOL.decodeRtcPeerFrame(tampered, fourPlayerCfg);
      expect(decoded.type).toBe('tickBundle');
      if (decoded.type === 'tickBundle') {
        expect(decoded.senderSlot).toBe(3);
        expect(decoded.entries[0]?.commands[0]?.mask).not.toBe(INPUT_UP);
      }
    }
  });
});

describe('LabSessionController lifecycle, sync modes, impairment, desync inspection & teardown', () => {
  let activeController: LabSessionController | null = null;

  beforeEach(() => {
    vi.stubGlobal('window', {
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      location: { origin: 'http://virtual.lab' },
    });
  });

  afterEach(() => {
    activeController?.teardown();
    activeController = null;
    vi.unstubAllGlobals();
  });

  it('transitions from disconnected -> rollback -> lockstep (20 Hz) -> impaired rollback -> clean teardown', async () => {
    const cb = makeCallbacks();
    const ctrl = new LabSessionController(cb.callbacks);
    activeController = ctrl;

    // Initial disconnected state
    expect(ctrl.getPrimaryPeer()).toBeNull();
    expect(ctrl.getBotPeer()).toBeNull();
    expect(ctrl.needsResetForDemo()).toBe(true);
    expect(ctrl.isDriftArmed()).toBe(false);
    expect(ctrl.getLastConfirmedHud()).toBeNull();
    expect(ctrl.getLastDesyncVerdict()).toBeNull();
    expect(ctrl.getLastConnectError()).toBeNull();
    expect(ctrl.getDiagnosticSnapshot('sandbox', 'rollback', false)).toMatchObject({
      topology: 'sandbox',
      syncMode: 'rollback',
      tickHz: 30,
      phase: 'disconnected',
      slot: 0,
      tick: 0,
      rootHash: 0,
      desyncVerdict: null,
    });

    // 1. Start Rollback 30 Hz sandbox session
    const okRollback = await ctrl.start(makeSandboxConfig({ syncMode: 'rollback', tickHz: 30 }));
    expect(okRollback).toBe(true);
    expect(cb.resetCount).toBe(1);
    expect(cb.connectedCount).toBe(1);
    expect(ctrl.getPrimaryPeer()).not.toBeNull();
    expect(ctrl.getBotPeer()).not.toBeNull();
    expect(ctrl.needsResetForDemo()).toBe(false);
    expect(ctrl.getActiveTickHz()).toBe(30);

    const advancedRb = await waitForCondition(
      () => (ctrl.getPrimaryPeer()?.host.getTelemetry()?.tick ?? 0) >= 3,
      2000,
    );
    expect(advancedRb).toBe(true);
    expect(cb.packets.length).toBeGreaterThanOrEqual(1);
    const rbSnap = ctrl.getDiagnosticSnapshot('sandbox', 'rollback', false);
    expect(rbSnap.phase).toBe('connected');
    expect(rbSnap.slot).toBe(1);
    expect(rbSnap.tick).toBeGreaterThanOrEqual(3);
    expect(rbSnap.rootHash).not.toBe(0);

    // 2. Toggle to Lockstep 20 Hz -> cleanly tears down old peers and updates activeTickHz
    const prevPrimary = ctrl.getPrimaryPeer();
    const okLockstep = await ctrl.start(makeSandboxConfig({ syncMode: 'lockstep', tickHz: 20 }));
    expect(okLockstep).toBe(true);
    expect(cb.resetCount).toBe(2);
    expect(cb.connectedCount).toBe(2);
    expect(ctrl.getPrimaryPeer()).not.toBe(prevPrimary);
    expect(ctrl.getActiveTickHz()).toBe(20);

    const advancedLs = await waitForCondition(
      () => (ctrl.getPrimaryPeer()?.host.getTelemetry()?.tick ?? 0) >= 2,
      2000,
    );
    expect(advancedLs).toBe(true);
    const lsSnap = ctrl.getDiagnosticSnapshot('sandbox', 'lockstep', false);
    expect(lsSnap.syncMode).toBe('lockstep');
    expect(lsSnap.tickHz).toBe(20);
    expect(lsSnap.phase).toBe('connected');
    expect(ctrl.getLastConfirmedHud()).not.toBeNull();

    // 3. Restart with synthetic impairment profile (RTT + jitter) and verify session connects cleanly
    const okImpaired = await ctrl.start(
      makeSandboxConfig({
        syncMode: 'rollback',
        tickHz: 30,
        autoInputDelay: true,
        profile: { rttMs: 60, jitterMs: 10, lossPct: 0 },
      }),
    );
    expect(okImpaired).toBe(true);
    expect(ctrl.getPrimaryPeer()?.client.getState().phase).toBe('connected');
    expect(ctrl.consumePendingRollbackDepth()).toBeGreaterThanOrEqual(0);
    expect(ctrl.consumePendingRollbackDepth()).toBe(0);

    // 4. Teardown clears peers, confirmed HUD, pointer state, and returns to disconnected
    ctrl.setPointerTarget({ xTile: 10, yTile: 8, active: true, clickedAtMs: 100 });
    ctrl.setPointerDown(true);
    ctrl.teardown();
    expect(ctrl.getPrimaryPeer()).toBeNull();
    expect(ctrl.getBotPeer()).toBeNull();
    expect(ctrl.getLastConfirmedHud()).toBeNull();
    expect(ctrl.getPointerTarget()).toBeNull();
    expect(ctrl.isPointerDown()).toBe(false);
    expect(ctrl.needsResetForDemo()).toBe(true);
  });

  it('flushes manual keyboard/pointer input when autopilot is off and clears held state on window blur', async () => {
    const cb = makeCallbacks({ isAutopilot: () => false });
    const ctrl = new LabSessionController(cb.callbacks);
    activeController = ctrl;

    await ctrl.start(makeSandboxConfig());
    const peer = ctrl.getPrimaryPeer();
    expect(peer).not.toBeNull();
    if (peer === null) return;

    // Pressing KeyD clears pointerTarget and sends INPUT_RIGHT on flush
    ctrl.setPointerTarget({ xTile: 10, yTile: 10, active: true, clickedAtMs: 200 });
    ctrl.addPressedKey('KeyD');
    expect(ctrl.getPointerTarget()).toBeNull();
    ctrl.flushLocalManualInput();
    expect(peer.lastMask).toBe(INPUT_RIGHT);

    // Releasing KeyD returns manual mask to 0
    expect(ctrl.removePressedKey('KeyD')).toBe(true);
    expect(ctrl.removePressedKey('KeyD')).toBe(false);
    ctrl.flushLocalManualInput();
    expect(peer.lastMask).toBe(0);

    // Window blur clears pressed keys and pointerDown and flushes 0 mask
    ctrl.addPressedKey('KeyW');
    ctrl.setPointerDown(true);
    ctrl.flushLocalManualInput();
    expect(peer.lastMask).toBe(INPUT_UP);
    ctrl.handleWindowBlur();
    expect(ctrl.isPointerDown()).toBe(false);
    expect(peer.lastMask).toBe(0);
  });

  it('injects drift, freezes desync bug bundle, and produces exact players-subsystem replay verdict', async () => {
    const cb = makeCallbacks();
    const ctrl = new LabSessionController(cb.callbacks);
    activeController = ctrl;

    // injectDesync before start returns null cleanly
    expect(await ctrl.injectDesync()).toBeNull();

    const started = await ctrl.start(makeSandboxConfig({ syncMode: 'rollback', tickHz: 30 }));
    expect(started).toBe(true);

    // Wait for a couple of ticks so both peers are actively stepping before arming drift
    const ready = await waitForCondition(
      () => (ctrl.getPrimaryPeer()?.host.getTelemetry()?.tick ?? 0) >= 2,
      2000,
    );
    expect(ready).toBe(true);

    const verdict = await ctrl.injectDesync();
    expect(cb.desyncArmedCount).toBe(1);
    expect(ctrl.isDriftArmed()).toBe(true);
    expect(ctrl.needsResetForDemo()).toBe(true);
    expect(cb.desyncErrors).toEqual([]);
    expect(verdict).not.toBeNull();
    expect(verdict?.hasDrift).toBe(true);
    expect(verdict?.driftedSubsystem).toBe('players');
    expect(verdict?.driftedSlots).toEqual([1]);
    expect(ctrl.getLastDesyncVerdict()).toBe(verdict);
    expect(cb.desyncResults).toHaveLength(1);
    expect(ctrl.getDiagnosticSnapshot('sandbox', 'rollback', false).desyncVerdict).toBe(verdict);
  });

  it('triggers budget advisor spikes and records warnings in callback and diagnostic snapshot', async () => {
    const cb = makeCallbacks();
    const ctrl = new LabSessionController(cb.callbacks);
    activeController = ctrl;

    const started = await ctrl.start(makeSandboxConfig({ syncMode: 'rollback', tickHz: 30 }));
    expect(started).toBe(true);

    ctrl.triggerBudgetSpike();
    const gotWarning = await waitForCondition(() => cb.warnings.length >= 1, 2500);
    expect(gotWarning).toBe(true);

    const codes = new Set(cb.warnings.map((w) => w.code));
    expect(codes.has('step_budget_exceeded') || codes.has('snapshot_oversized')).toBe(true);
    expect(ctrl.getDiagnosticSnapshot('sandbox', 'rollback', false).budgetWarnings).toHaveLength(
      cb.warnings.length,
    );
  });
});
