import { describe, expect, it } from 'vitest';
import { LAB_PROTOCOL, parseLabJoinRoomRequest } from './game/net/protocol.ts';
import { INPUT_UP, createLabInputCmd } from './game/sim/labSim.ts';
import { tamperTickBundleFrame } from './impairmentTransport.ts';
import {
  applyDemoPresetSettings,
  applyTopologyChangeSettings,
  buildTab2LinkHref,
} from './sessionController.ts';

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
