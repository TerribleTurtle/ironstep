import { describe, expect, it, vi } from 'vitest';
import {
  LOCKSTEP_MATCH_ACTIVE,
  createLockstepProtocolCodec,
} from '../protocol/index.ts';
import {
  BinaryReader,
  BinaryWriter,
  createCommandStreamCodec,
  createStateDigest,
} from '../sim/index.ts';
import type {
  BaseSimCommand,
  BaseSimConfig,
  PeerLinkState,
} from '../sim/index.ts';
import {
  createLockstepClientAdapter,
  createLockstepHostBridge,
  resolveP2pPreference,
  summarizeNetTransport,
} from './index.ts';

interface TinyConfig extends BaseSimConfig {
  readonly tickHz: 30;
  readonly playerCount: number;
}

interface TinyCmd extends BaseSimCommand {
  readonly mask: number;
}

const TINY_CMD_CODEC = createCommandStreamCodec<TinyConfig, TinyCmd>({
  validateCommand(cmd) {
    if (cmd.playerId < 1 || cmd.playerId > 4) {
      throw new RangeError(`Invalid playerId ${cmd.playerId}`);
    }
  },
  writeCommand(w, cmd, seqDelta) {
    w.writeVarintU32(seqDelta);
    w.writeByte(cmd.playerId);
    w.writeByte(cmd.kind);
    w.writeByte(cmd.mask);
  },
  readCommand(r, tick, prevSeq, _prevPlayer, idx) {
    const seqDelta = r.readVarintU32();
    return {
      tick,
      seq: idx === 0 ? seqDelta : (prevSeq + seqDelta) >>> 0,
      playerId: r.readByte(),
      kind: r.readByte(),
      mask: r.readByte(),
    };
  },
});

const TINY_PROTOCOL = createLockstepProtocolCodec<TinyConfig, TinyCmd>({
  maxPlayers: 4,
  isValidMatchStatus: (raw): raw is number => raw === 0 || raw === 1,
  encodeConfig: (cfg) => {
    const w = new BinaryWriter(2);
    w.writeByte(cfg.tickHz);
    w.writeByte(cfg.playerCount);
    return w.toUint8Array();
  },
  decodeConfig: (bytes) => {
    const r = new BinaryReader(bytes);
    const hz = r.readByte();
    if (hz !== 30) throw new RangeError(`Expected 30Hz, got ${hz}`);
    return { tickHz: 30, playerCount: r.readByte() };
  },
  encodeCommandPacket: TINY_CMD_CODEC.encodeCommandPacket,
  decodeCommandPacket: TINY_CMD_CODEC.decodeCommandPacket,
  encodeTickCommands: TINY_CMD_CODEC.encodeTickCommands,
  decodeTickCommands: TINY_CMD_CODEC.decodeTickCommands,
});

describe('net convenience helpers', () => {
  it('createLockstepHostBridge forwards onFrame & onConfirmedTick and resets status across sessions', () => {
    const notifySimFrame = vi.fn();
    const notifyConfirmedTick = vi.fn();
    const digest = createStateDigest(1, 2, 3, 4, 5);

    const bridge = createLockstepHostBridge<0 | 1, { readonly ended: boolean }>({
      defaultMatchStatus: 0,
      resolveMatchStatus: (hud) => (hud?.ended === true ? 1 : 0),
    });

    // Safe no-op before attach
    bridge.onFrame(
      { meta: { tick: 1, branchId: 0, hashes: digest, hud: { ended: false } } },
      { sessionId: 1 },
    );
    expect(bridge.getTarget()).toBeNull();
    expect(notifySimFrame).not.toHaveBeenCalled();

    bridge.attach({ notifySimFrame, notifyConfirmedTick });
    expect(bridge.getTarget()).not.toBeNull();

    bridge.onFrame(
      { meta: { tick: 5, branchId: 1, hashes: digest, hud: { ended: true } } },
      { sessionId: 2 },
    );
    expect(notifySimFrame).toHaveBeenLastCalledWith(2, 5, 1, digest, 1);

    // Confirmed tick in same session carries last resolved status
    bridge.onConfirmedTick({ tick: 4, branchId: 1, hashes: digest }, { sessionId: 2 });
    expect(notifyConfirmedTick).toHaveBeenLastCalledWith(2, 4, 1, digest, 1);

    // New session resets cached match status back to defaultMatchStatus
    bridge.onConfirmedTick({ tick: 1, branchId: 0, hashes: digest }, { sessionId: 3 });
    expect(notifyConfirmedTick).toHaveBeenLastCalledWith(3, 1, 0, digest, 0);

    bridge.detach();
    expect(bridge.getTarget()).toBeNull();
    bridge.onConfirmedTick({ tick: 2, branchId: 0, hashes: digest }, { sessionId: 3 });
    expect(notifyConfirmedTick).toHaveBeenCalledTimes(2);

    // Narrowed TMatchStatus is inferred without explicit type parameters
    const inferredBridge = createLockstepHostBridge({
      defaultMatchStatus: 0 as const,
      resolveMatchStatus: (hud: { readonly done: boolean } | undefined): 0 | 1 =>
        hud?.done === true ? 1 : 0,
    });
    const narrowedStatuses: (0 | 1)[] = [];
    inferredBridge.attach({
      notifySimFrame: (_s, _t, _b, _h, st: 0 | 1) => {
        narrowedStatuses.push(st);
      },
      notifyConfirmedTick: (_s, _t, _b, _h, st: 0 | 1) => {
        narrowedStatuses.push(st);
      },
    });
    inferredBridge.onFrame(
      { meta: { tick: 1, branchId: 0, hashes: digest, hud: { done: true } } },
      { sessionId: 1 },
    );
    expect(narrowedStatuses).toEqual([1]);

    // P1-6: Speculative rollback frames (tick > telemetry.confirmedTick) MUST NOT pollute lastMatchStatus
    const rbBridge = createLockstepHostBridge<0 | 1, { readonly ended: boolean }>({
      defaultMatchStatus: 0,
      resolveMatchStatus: (hud) => (hud?.ended === true ? 1 : 0),
    });
    const confirmedReported: number[] = [];
    rbBridge.attach({
      notifySimFrame: () => {},
      notifyConfirmedTick: (_sid, _tick, _branch, _hashes, status) => {
        confirmedReported.push(status);
      },
    });
    rbBridge.onFrame(
      { meta: { tick: 8, branchId: 0, hashes: digest, hud: { ended: true } } },
      { sessionId: 1, clockMode: 'rollback', confirmedTick: 4 },
    );
    rbBridge.onConfirmedTick(
      { tick: 5, branchId: 0, hashes: digest },
      { sessionId: 1, clockMode: 'rollback', confirmedTick: 5 },
    );
    // Finding #4: Exact prediction hit (or 0xd2-ahead lockstep) confirms tick 8 via status-only
    // event WITHOUT re-emitting onFrame(tick=8) -> bridge MUST promote cached status=1 for matching (branchId, tick, rootHash)!
    rbBridge.onConfirmedTick(
      { tick: 8, branchId: 0, hashes: digest },
      { sessionId: 1, clockMode: 'rollback', confirmedTick: 8 },
    );
    // Finding #4: Rollback misprediction carrying confirmed event.hud directly at tick 9 while predictedTick=12
    // MUST also resolve status=1 immediately!
    const altDigest = createStateDigest(9, 9, 9, 9, 9);
    rbBridge.onConfirmedTick(
      { tick: 9, branchId: 0, hashes: altDigest, hud: { ended: false } },
      { sessionId: 1, clockMode: 'rollback', confirmedTick: 9 },
    );
    rbBridge.onConfirmedTick(
      { tick: 10, branchId: 0, hashes: altDigest, hud: { ended: true } },
      { sessionId: 1, clockMode: 'rollback', confirmedTick: 10 },
    );
    expect(confirmedReported).toEqual([0, 1, 0, 1]);
  });

  it('createLockstepClientAdapter applies sensible defaults and infers tickHz from default config', () => {
    const adapter = createLockstepClientAdapter({
      protocol: TINY_PROTOCOL,
      createDefaultConfig: () => ({ tickHz: 30, playerCount: 2 }),
    });
    expect(adapter.activeMatchStatus).toBe(LOCKSTEP_MATCH_ACTIVE);
    expect(adapter.defaultTickHz).toBe(30);
    expect(adapter.simVersion).toBe('0.1.0');
    expect(adapter.protocol).toBe(TINY_PROTOCOL);

    const custom = createLockstepClientAdapter({
      protocol: TINY_PROTOCOL,
      createDefaultConfig: () => ({ tickHz: 30, playerCount: 2 }),
      simVersion: '1.2.3',
      defaultTickHz: 60,
      clientName: 'ArenaClient',
      tabChannelName: 'arena.tabs.v1',
      tabMessagePrefix: 'ar',
    });
    expect(custom.simVersion).toBe('1.2.3');
    expect(custom.defaultTickHz).toBe(60);
    expect(custom.clientName).toBe('ArenaClient');
    expect(custom.tabChannelName).toBe('arena.tabs.v1');
    expect(custom.tabMessagePrefix).toBe('ar');
  });

  it('resolveP2pPreference prioritizes query overrides and falls back to stored value', () => {
    expect(resolveP2pPreference('', null)).toBe(false);
    expect(resolveP2pPreference('', '1')).toBe(true);
    expect(resolveP2pPreference('', '0')).toBe(false);
    expect(resolveP2pPreference('?p2p=1', null)).toBe(true);
    expect(resolveP2pPreference('?p2p=true', '0')).toBe(true);
    expect(resolveP2pPreference('?p2p=0', '1')).toBe(false);
    expect(resolveP2pPreference('?p2p=false', '1')).toBe(false);
    expect(resolveP2pPreference('?direct=1', null, 'direct')).toBe(true);
  });

  it('summarizeNetTransport reports RELAY, P2P, MIX, and spectator/team-size clamps accurately', () => {
    const makePeer = (
      slot: number,
      transport: 'relay' | 'p2p',
      rttMs: number,
      connected = true,
    ): PeerLinkState => ({
      slot,
      connected,
      status: connected ? 'nominal' : 'disconnected',
      transport,
      lastConfirmedTick: 10,
      ticksBehind: 0,
      rttMs,
      jitterMs: 2,
    });

    expect(
      summarizeNetTransport(null, [], { p2pEnabled: true }).mode,
    ).toBe('relay');

    const spec = summarizeNetTransport(
      { phase: 'connected', role: 'spectator', slot: 0 },
      [makePeer(1, 'p2p', 20)],
      { p2pEnabled: true },
    );
    expect(spec.clampedReason).toBe('spectator');
    expect(spec.mode).toBe('relay');

    const largeRoom = summarizeNetTransport(
      { phase: 'connected', role: 'host', slot: 1 },
      [makePeer(2, 'relay', 40)],
      { p2pEnabled: true, playerCount: 6, maxP2pPlayers: 4 },
    );
    expect(largeRoom.clampedReason).toBe('team_size');
    expect(largeRoom.mode).toBe('relay');

    const allP2p = summarizeNetTransport(
      { phase: 'connected', role: 'host', slot: 1 },
      [
        makePeer(1, 'relay', 0),
        makePeer(2, 'p2p', 24),
        makePeer(3, 'p2p', 41.6),
      ],
      { p2pEnabled: true, playerCount: 3 },
    );
    expect(allP2p.mode).toBe('p2p');
    expect(allP2p.label).toBe('P2P');
    expect(allP2p.p2pPeerCount).toBe(2);
    expect(allP2p.remotePeerCount).toBe(2);
    expect(allP2p.maxRttMs).toBe(41.6);
    expect(allP2p.title).toContain('42 ms RTT');

    const mixed = summarizeNetTransport(
      { phase: 'connected', role: 'host', slot: 1 },
      [
        makePeer(1, 'relay', 0),
        makePeer(2, 'p2p', 18),
        makePeer(3, 'relay', 55),
      ],
      { p2pEnabled: true, playerCount: 3 },
    );
    expect(mixed.mode).toBe('mixed');
    expect(mixed.label).toBe('P2P · MIX');
    expect(mixed.p2pPeerCount).toBe(1);
    expect(mixed.remotePeerCount).toBe(2);

    const disabled = summarizeNetTransport(
      { phase: 'connected', role: 'guest', slot: 1 },
      [makePeer(2, 'relay', 30)],
      { p2pEnabled: false },
    );
    expect(disabled.mode).toBe('relay');
    expect(disabled.title).toContain('disabled');
  });
});
