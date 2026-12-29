import { describe, expect, it } from 'vitest';
import { fnv1aBytes } from '../sim/hash.ts';
import { Prng } from '../sim/prng.ts';
import { createCommandStreamCodec } from '../sim/replayCodec.ts';
import type { BaseSimCommand, BaseSimConfig } from '../sim/types.ts';
import {
  DEFAULT_RTC_REDUNDANCY_K,
  MAX_RTC_CUSTOM_PAYLOAD_BYTES,
  MAX_RTC_DATACHANNEL_BYTES,
  MAX_RTC_REDUNDANCY_K,
  MIN_RTC_REDUNDANCY_K,
  RTC_P2P_CUSTOM,
  RTC_P2P_INPUT_BUNDLE,
  RTC_P2P_PING,
  RTC_P2P_PONG,
  RTC_P2P_TICK_BUNDLE,
  RtcSlidingTickWindow,
  createLockstepProtocolCodec,
  createRtcFrameCodecs,
  validateRtcRedundancyK,
} from './index.ts';

interface PeerTestConfig extends BaseSimConfig {
  readonly tickHz: 20;
  readonly playerCount: number;
}

interface PeerTestCmd extends BaseSimCommand {
  readonly dx: number;
  readonly dy: number;
}

const PEER_CMD_CODEC = createCommandStreamCodec<PeerTestConfig, PeerTestCmd>({
  minCommandWireBytes: 4,
  validateCommand(cmd, cfg) {
    const maxP = cfg?.playerCount ?? 4;
    if (cmd.playerId < 1 || cmd.playerId > maxP) {
      throw new RangeError(`Invalid playerId ${cmd.playerId}`);
    }
  },
  writeCommand(w, cmd, seqDelta) {
    w.writeByte(cmd.kind);
    w.writeByte(cmd.playerId);
    w.writeVarintU32(seqDelta);
    w.writeZigZagI32(cmd.dx);
    w.writeZigZagI32(cmd.dy);
  },
  readCommand(r, tick, prevSeq, _prevPlayerId, idx) {
    const kind = r.readByte();
    const playerId = r.readByte();
    const seqDelta = r.readVarintU32();
    const seq = idx === 0 ? seqDelta : (prevSeq + seqDelta) >>> 0;
    const dx = r.readZigZagI32();
    const dy = r.readZigZagI32();
    return { tick, seq, playerId, kind, dx, dy };
  },
});

const PEER_PROTOCOL = createLockstepProtocolCodec<
  PeerTestConfig,
  PeerTestCmd,
  'slot0' | 'slot1' | 'slot2' | 'slot3' | 'slot4',
  0 | 1
>({
  maxPlayers: 4,
  isValidMatchStatus: (raw): raw is 0 | 1 => raw === 0 || raw === 1,
  encodeConfig: (cfg) => new Uint8Array([cfg.tickHz, cfg.playerCount]),
  decodeConfig: (bytes) => ({ tickHz: 20, playerCount: bytes[1] ?? 2 }),
  encodeCommandPacket: PEER_CMD_CODEC.encodeCommandPacket,
  decodeCommandPacket: PEER_CMD_CODEC.decodeCommandPacket,
  encodeTickCommands: PEER_CMD_CODEC.encodeTickCommands,
  decodeTickCommands: PEER_CMD_CODEC.decodeTickCommands,
});

describe('RTC DataChannel codecs (0xd1..0xd5) & RtcSlidingTickWindow', () => {
  it('enforces RtcSlidingTickWindow capacity bounds, ascending order, stale rejection, overwrite, and pruning', () => {
    expect(DEFAULT_RTC_REDUNDANCY_K).toBe(6);
    expect(MIN_RTC_REDUNDANCY_K).toBe(1);
    expect(MAX_RTC_REDUNDANCY_K).toBe(16);
    expect(() => validateRtcRedundancyK(0)).toThrow(RangeError);
    expect(() => validateRtcRedundancyK(17)).toThrow(RangeError);
    expect(() => validateRtcRedundancyK(2.5)).toThrow(RangeError);
    expect(() => new RtcSlidingTickWindow<number>(0)).toThrow(RangeError);
    expect(() => new RtcSlidingTickWindow<number>(17)).toThrow(RangeError);

    const win = new RtcSlidingTickWindow<string>(4);
    expect(win.capacity).toBe(4);
    expect(win.size).toBe(0);
    expect(win.oldestTick).toBeNull();
    expect(win.newestTick).toBeNull();

    // Out-of-order pushes maintain strictly ascending tick order
    expect(win.push(12, 't12')).toBe(true);
    expect(win.push(10, 't10')).toBe(true);
    expect(win.push(11, 't11')).toBe(true);
    expect(win.push(13, 't13')).toBe(true);
    expect(win.entries()).toEqual([
      { tick: 10, value: 't10' },
      { tick: 11, value: 't11' },
      { tick: 12, value: 't12' },
      { tick: 13, value: 't13' },
    ]);
    expect(win.oldestTick).toBe(10);
    expect(win.newestTick).toBe(13);

    // Stale tick older than full window is rejected
    expect(win.push(9, 'stale')).toBe(false);
    expect(win.has(9)).toBe(false);

    // Duplicate tick updates value in place without eviction
    expect(win.push(11, 't11-updated')).toBe(true);
    expect(win.get(11)).toBe('t11-updated');
    expect(win.size).toBe(4);

    // Newer tick evicts oldest
    expect(win.push(15, 't15')).toBe(true);
    expect(win.has(10)).toBe(false);
    expect(win.entries().map((e) => e.tick)).toEqual([11, 12, 13, 15]);

    // Out-of-order tick inside active window inserts and evicts oldest
    expect(win.push(14, 't14')).toBe(true);
    expect(win.entries().map((e) => e.tick)).toEqual([12, 13, 14, 15]);

    // pruneThrough drops ticks <= cutoff
    expect(win.pruneThrough(13)).toBe(2);
    expect(win.entries().map((e) => e.tick)).toEqual([14, 15]);

    // Defensive copy: mutating entries() does not affect window
    const snap = win.entries();
    expect(snap).toHaveLength(2);
    win.clear();
    expect(win.size).toBe(0);
    expect(win.oldestTick).toBeNull();
    expect(win.newestTick).toBeNull();
    expect(snap).toHaveLength(2);
  });

  it('roundtrips RTC_P2P_INPUT_BUNDLE (0xd1) across K ticks and rejects malformed frames', () => {
    const cfg: PeerTestConfig = { tickHz: 20, playerCount: 4 };
    const entries = [
      {
        tick: 40,
        commands: [{ tick: 40, seq: 0, playerId: 2, kind: 1, dx: -5, dy: 8 }],
      },
      {
        tick: 41,
        commands: [],
      },
      {
        tick: 42,
        commands: [
          { tick: 42, seq: 0, playerId: 2, kind: 1, dx: 12, dy: -3 },
          { tick: 42, seq: 1, playerId: 2, kind: 2, dx: 0, dy: 0 },
        ],
      },
    ];

    const bytes = PEER_PROTOCOL.encodeRtcInputBundleFrame(
      { branchId: 3, senderSlot: 2, entries },
      cfg,
    );
    expect(bytes[0]).toBe(RTC_P2P_INPUT_BUNDLE);
    expect(PEER_PROTOCOL.decodeRtcPeerFrame(bytes, cfg)).toEqual({
      type: 'inputBundle',
      branchId: 3,
      senderSlot: 2,
      entries,
    });

    // Reject empty entries or > MAX_RTC_REDUNDANCY_K entries
    expect(() =>
      PEER_PROTOCOL.encodeRtcInputBundleFrame(
        { branchId: 3, senderSlot: 2, entries: [] },
        cfg,
      ),
    ).toThrow(RangeError);
    expect(() =>
      PEER_PROTOCOL.encodeRtcInputBundleFrame(
        {
          branchId: 3,
          senderSlot: 2,
          entries: Array.from({ length: MAX_RTC_REDUNDANCY_K + 1 }, (_, i) => ({
            tick: i + 1,
            commands: [],
          })),
        },
        cfg,
      ),
    ).toThrow(RangeError);

    // Reject non-ascending or duplicate ticks
    expect(() =>
      PEER_PROTOCOL.encodeRtcInputBundleFrame(
        {
          branchId: 3,
          senderSlot: 2,
          entries: [
            { tick: 10, commands: [] },
            { tick: 10, commands: [] },
          ],
        },
        cfg,
      ),
    ).toThrow(RangeError);
    expect(() =>
      PEER_PROTOCOL.encodeRtcInputBundleFrame(
        {
          branchId: 3,
          senderSlot: 2,
          entries: [
            { tick: 12, commands: [] },
            { tick: 11, commands: [] },
          ],
        },
        cfg,
      ),
    ).toThrow(RangeError);

    // Reject non-zero reserved byte, truncation, and trailing bytes
    const badReserved = bytes.slice();
    badReserved[3] = 0x01;
    expect(() => PEER_PROTOCOL.decodeRtcPeerFrame(badReserved, cfg)).toThrow(RangeError);
    expect(() =>
      PEER_PROTOCOL.decodeRtcPeerFrame(bytes.subarray(0, bytes.byteLength - 1), cfg),
    ).toThrow(RangeError);
    const withTrailing = new Uint8Array(bytes.byteLength + 1);
    withTrailing.set(bytes, 0);
    expect(() => PEER_PROTOCOL.decodeRtcPeerFrame(withTrailing, cfg)).toThrow(RangeError);
  });

  it('roundtrips fnv1aBytes-verified RTC_P2P_TICK_BUNDLE (0xd2) and catches single-bit corruption', () => {
    const cfg: PeerTestConfig = { tickHz: 20, playerCount: 4 };
    const cmd1: PeerTestCmd = { tick: 100, seq: 0, playerId: 1, kind: 1, dx: 7, dy: -9 };
    const cmd2: PeerTestCmd = { tick: 102, seq: 0, playerId: 3, kind: 2, dx: -1, dy: 4 };
    const blob100 = PEER_PROTOCOL.encodeTickCommands([cmd1], cfg);
    const blob101 = new Uint8Array([0]);
    const blob102 = PEER_PROTOCOL.encodeTickCommands([cmd2], cfg);
    const hash100 = fnv1aBytes(blob100);
    const hash101 = fnv1aBytes(blob101);
    const hash102 = fnv1aBytes(blob102);

    const bytes = PEER_PROTOCOL.encodeRtcTickBundleFrame(
      {
        branchId: 5,
        senderSlot: 1,
        entries: [
          { tick: 100, commands: [cmd1], commandsBlobHash: hash100 },
          { tick: 101, commands: [] },
          { tick: 102, commands: [cmd2], commandsBlobHash: hash102 },
        ],
      },
      cfg,
    );
    expect(bytes[0]).toBe(RTC_P2P_TICK_BUNDLE);

    const decoded = PEER_PROTOCOL.decodeRtcPeerFrame(bytes, cfg);
    expect(decoded).toEqual({
      type: 'tickBundle',
      branchId: 5,
      senderSlot: 1,
      entries: [
        { tick: 100, commands: [cmd1], commandsBlobHash: hash100 },
        { tick: 101, commands: [], commandsBlobHash: hash101 },
        { tick: 102, commands: [cmd2], commandsBlobHash: hash102 },
      ],
    });

    // Reject wrong precomputed commandsBlobHash on encode
    expect(() =>
      PEER_PROTOCOL.encodeRtcTickBundleFrame(
        {
          branchId: 5,
          senderSlot: 1,
          entries: [
            { tick: 100, commands: [cmd1], commandsBlobHash: (hash100 ^ 1) >>> 0 },
          ],
        },
        cfg,
      ),
    ).toThrow(RangeError);

    // Every single byte flip anywhere in the frame MUST be caught by frame checksum
    for (let i = 0; i < bytes.byteLength; i++) {
      const corrupted = bytes.slice();
      corrupted[i] = (corrupted[i] ?? 0) ^ 0x01;
      expect(
        () => PEER_PROTOCOL.decodeRtcPeerFrame(corrupted, cfg),
        `expected byte flip at offset ${i} to fail checksum`,
      ).toThrow(RangeError);
    }

    // Even if an attacker recomputes the outer frame checksum after tampering with an entry hash,
    // per-entry fnv1aBytes verification STILL rejects the corrupted tick!
    const forgedInner = bytes.slice();
    // Flip a bit in the first entry's commandsBlobHash (header=8, tick varint=1 byte for tick 100 -> offset 9)
    forgedInner[9] = (forgedInner[9] ?? 0) ^ 0x01;
    const recomputedOuter = fnv1aBytes(forgedInner, 0, forgedInner.byteLength - 4);
    new DataView(forgedInner.buffer).setUint32(
      forgedInner.byteLength - 4,
      recomputedOuter,
      true,
    );
    expect(() => PEER_PROTOCOL.decodeRtcPeerFrame(forgedInner, cfg)).toThrow(
      /entry hash mismatch/,
    );

    // Non-canonical overlong varint commandsBlob (0x80, 0x00 decodes to 0 commands vs canonical 0x00)
    // with valid inner and outer fnv1aBytes MUST still be rejected on decode.
    const overlongEmptyBlob = new Uint8Array([0x80, 0x00]);
    const overlongHash = fnv1aBytes(overlongEmptyBlob);
    const body = new Uint8Array(8 + 1 + 4 + 1 + overlongEmptyBlob.byteLength);
    const bodyView = new DataView(body.buffer);
    body[0] = RTC_P2P_TICK_BUNDLE;
    body[1] = 1;
    body[2] = 1;
    body[3] = 0;
    bodyView.setUint32(4, 5, true);
    body[8] = 100; // tick varint
    bodyView.setUint32(9, overlongHash, true);
    body[13] = overlongEmptyBlob.byteLength;
    body.set(overlongEmptyBlob, 14);
    const nonCanonicalFrame = new Uint8Array(body.byteLength + 4);
    nonCanonicalFrame.set(body, 0);
    new DataView(nonCanonicalFrame.buffer).setUint32(
      body.byteLength,
      fnv1aBytes(body),
      true,
    );
    expect(() => PEER_PROTOCOL.decodeRtcPeerFrame(nonCanonicalFrame, cfg)).toThrow(
      /canonical/,
    );
  });

  it('roundtrips RTC_P2P_PING (0xd3), RTC_P2P_PONG (0xd4), and RTC_P2P_CUSTOM (0xd5) with strict bounds', () => {
    const codecs = createRtcFrameCodecs<PeerTestConfig, PeerTestCmd>({
      maxPlayers: 4,
      encodeTickCommands: PEER_CMD_CODEC.encodeTickCommands,
      decodeTickCommands: PEER_CMD_CODEC.decodeTickCommands,
    });

    const pingBytes = codecs.encodeRtcPingFrame({
      branchId: 2,
      senderSlot: 1,
      seq: 99,
      clientSendMs: 123456,
    });
    expect(pingBytes[0]).toBe(RTC_P2P_PING);
    expect(pingBytes.byteLength).toBe(16);
    expect(codecs.decodeRtcPeerFrame(pingBytes)).toEqual({
      type: 'ping',
      branchId: 2,
      senderSlot: 1,
      seq: 99,
      clientSendMs: 123456,
    });

    const pongBytes = codecs.encodeRtcPongFrame({
      branchId: 2,
      senderSlot: 2,
      seq: 99,
      clientSendMs: 123456,
    });
    expect(pongBytes[0]).toBe(RTC_P2P_PONG);
    expect(pongBytes.byteLength).toBe(16);
    expect(codecs.decodeRtcPeerFrame(pongBytes)).toEqual({
      type: 'pong',
      branchId: 2,
      senderSlot: 2,
      seq: 99,
      clientSendMs: 123456,
    });

    const badPingReserved = pingBytes.slice();
    badPingReserved[2] = 1;
    expect(() => codecs.decodeRtcPeerFrame(badPingReserved)).toThrow(RangeError);
    expect(() => codecs.decodeRtcPeerFrame(pongBytes.subarray(0, 15))).toThrow(RangeError);

    const customPayload = new Uint8Array([0xaa, 0xbb, 0xcc, 0xdd]);
    const customBytes = codecs.encodeRtcCustomFrame({
      branchId: 4,
      senderSlot: 3,
      customOpcode: 0x0a,
      payload: customPayload,
    });
    expect(customBytes[0]).toBe(RTC_P2P_CUSTOM);
    expect(customBytes.byteLength).toBe(10 + customPayload.byteLength);
    expect(codecs.decodeRtcPeerFrame(customBytes)).toEqual({
      type: 'custom',
      branchId: 4,
      senderSlot: 3,
      customOpcode: 0x0a,
      payload: customPayload,
    });

    // Exact MAX_RTC_CUSTOM_PAYLOAD_BYTES passes; +1 throws
    const maxCustom = new Uint8Array(MAX_RTC_CUSTOM_PAYLOAD_BYTES);
    const maxCustomBytes = codecs.encodeRtcCustomFrame({
      branchId: 0,
      senderSlot: 1,
      customOpcode: 0xff,
      payload: maxCustom,
    });
    const decodedMaxCustom = codecs.decodeRtcPeerFrame(maxCustomBytes);
    expect(decodedMaxCustom.type).toBe('custom');
    if (decodedMaxCustom.type === 'custom') {
      expect(decodedMaxCustom.payload.byteLength).toBe(MAX_RTC_CUSTOM_PAYLOAD_BYTES);
    }

    expect(() =>
      codecs.encodeRtcCustomFrame({
        branchId: 0,
        senderSlot: 1,
        customOpcode: 1,
        payload: new Uint8Array(MAX_RTC_CUSTOM_PAYLOAD_BYTES + 1),
      }),
    ).toThrow(RangeError);

    // Reject unknown opcode & oversize DataChannel frame
    expect(() => codecs.decodeRtcPeerFrame(new Uint8Array([0xd9, 1, 0, 0]))).toThrow(RangeError);
    expect(() =>
      codecs.decodeRtcPeerFrame(new Uint8Array(MAX_RTC_DATACHANNEL_BYTES + 1)),
    ).toThrow(RangeError);
    expect(() => codecs.decodeRtcPeerFrame(new Uint8Array(0))).toThrow(RangeError);
  });

  it('computes single-pass RTC_P2P_TICK_BUNDLE checksum across writer growth and preserves ping/pong validation errors', () => {
    const cfg: PeerTestConfig = { tickHz: 20, playerCount: 4 };
    // Build a multi-entry bundle > 96 B so BinaryWriter grows before checksum trailer append
    const entries = Array.from({ length: 12 }, (_, idx) => {
      const commands: PeerTestCmd[] = [
        { tick: 500 + idx, seq: 0, playerId: 1, kind: 1, dx: idx + 1, dy: -idx },
        { tick: 500 + idx, seq: 1, playerId: 2, kind: 2, dx: -3, dy: 5 },
      ];
      return { tick: 500 + idx, commands };
    });

    const frame = PEER_PROTOCOL.encodeRtcTickBundleFrame(
      { branchId: 11, senderSlot: 2, entries },
      cfg,
    );
    expect(frame.byteLength).toBeGreaterThan(96);
    const bodyLen = frame.byteLength - 4;
    const expectedChecksum = fnv1aBytes(frame, 0, bodyLen);
    const actualChecksum = new DataView(
      frame.buffer,
      frame.byteOffset,
      frame.byteLength,
    ).getUint32(bodyLen, true);
    expect(actualChecksum).toBe(expectedChecksum);

    const decoded = PEER_PROTOCOL.decodeRtcPeerFrame(frame, cfg);
    expect(decoded.type).toBe('tickBundle');
    if (decoded.type === 'tickBundle') {
      expect(decoded.entries).toHaveLength(12);
      expect(decoded.entries[11]?.tick).toBe(511);
    }

    // Deduplicated ping/pong helpers preserve distinct rtcPing / rtcPong error labels
    const ping = PEER_PROTOCOL.encodeRtcPingFrame({
      branchId: 1,
      senderSlot: 1,
      seq: 2,
      clientSendMs: 3,
    });
    const pong = PEER_PROTOCOL.encodeRtcPongFrame({
      branchId: 1,
      senderSlot: 2,
      seq: 2,
      clientSendMs: 3,
    });
    expect(() => PEER_PROTOCOL.decodeRtcPeerFrame(ping.subarray(0, 15), cfg)).toThrow(
      /Invalid rtcPing frame length/,
    );
    expect(() => PEER_PROTOCOL.decodeRtcPeerFrame(pong.subarray(0, 15), cfg)).toThrow(
      /Invalid rtcPong frame length/,
    );
    const badPingReserved = ping.slice();
    badPingReserved[2] = 1;
    expect(() => PEER_PROTOCOL.decodeRtcPeerFrame(badPingReserved, cfg)).toThrow(
      /Non-zero rtcPing reserved bytes/,
    );
    const badPongReserved = pong.slice();
    badPongReserved[3] = 1;
    expect(() => PEER_PROTOCOL.decodeRtcPeerFrame(badPongReserved, cfg)).toThrow(
      /Non-zero rtcPong reserved bytes/,
    );
  });

  it('roundtrips seeded RTC frames across all 5 opcodes (0xd1..0xd5) and rejects every truncated prefix', () => {
    const rng = new Prng(0x5254_4301);
    const cfg: PeerTestConfig = { tickHz: 20, playerCount: 4 };

    const makeEntries = (count: number) => {
      const entries: { tick: number; commands: PeerTestCmd[] }[] = [];
      let tick = rng.nextRange(1, 5000);
      for (let i = 0; i < count; i++) {
        tick += rng.nextRange(1, 5);
        const cmdCount = rng.nextRange(0, 4);
        const cmds: PeerTestCmd[] = [];
        let seq = rng.nextInt(3);
        for (let j = 0; j < cmdCount; j++) {
          seq = (seq + rng.nextRange(1, 4)) >>> 0;
          cmds.push({
            tick,
            seq,
            playerId: rng.nextRange(1, cfg.playerCount),
            kind: rng.nextInt(256),
            dx: rng.nextRange(-2048, 2048),
            dy: rng.nextRange(-2048, 2048),
          });
        }
        entries.push({ tick, commands: cmds });
      }
      return entries;
    };

    const assertEveryPrefixRejects = (bytes: Uint8Array, label: string): void => {
      for (let len = 0; len < bytes.byteLength; len++) {
        let thrown: unknown = null;
        try {
          PEER_PROTOCOL.decodeRtcPeerFrame(bytes.subarray(0, len), cfg);
        } catch (err: unknown) {
          thrown = err;
        }
        expect(
          thrown instanceof RangeError &&
            !/Offset is outside the bounds/i.test(thrown.message),
          `${label} prefix len=${len}/${bytes.byteLength} threw unexpected: ${String(thrown)}`,
        ).toBe(true);
      }
    };

    for (let trial = 0; trial < 20; trial++) {
      const branchId = rng.nextU32();
      const senderSlot = rng.nextRange(1, cfg.playerCount);
      const k = rng.nextRange(MIN_RTC_REDUNDANCY_K, MAX_RTC_REDUNDANCY_K);
      const entries = makeEntries(k);

      // 0xd1 inputBundle
      const inputBytes = PEER_PROTOCOL.encodeRtcInputBundleFrame(
        { branchId, senderSlot, entries },
        cfg,
      );
      expect(inputBytes[0]).toBe(RTC_P2P_INPUT_BUNDLE);
      expect(PEER_PROTOCOL.decodeRtcPeerFrame(inputBytes, cfg)).toEqual({
        type: 'inputBundle',
        branchId,
        senderSlot,
        entries,
      });

      // 0xd2 tickBundle
      const tickBytes = PEER_PROTOCOL.encodeRtcTickBundleFrame(
        { branchId, senderSlot, entries },
        cfg,
      );
      expect(tickBytes[0]).toBe(RTC_P2P_TICK_BUNDLE);
      const decodedTick = PEER_PROTOCOL.decodeRtcPeerFrame(tickBytes, cfg);
      expect(decodedTick.type).toBe('tickBundle');
      if (decodedTick.type === 'tickBundle') {
        expect(decodedTick.branchId).toBe(branchId);
        expect(decodedTick.senderSlot).toBe(senderSlot);
        expect(decodedTick.entries.map((e) => ({ tick: e.tick, commands: e.commands }))).toEqual(
          entries,
        );
      }

      // 0xd3 ping & 0xd4 pong
      const seq = rng.nextU32();
      const clientSendMs = rng.nextU32();
      const pingBytes = PEER_PROTOCOL.encodeRtcPingFrame({
        branchId,
        senderSlot,
        seq,
        clientSendMs,
      });
      expect(PEER_PROTOCOL.decodeRtcPeerFrame(pingBytes, cfg)).toEqual({
        type: 'ping',
        branchId,
        senderSlot,
        seq,
        clientSendMs,
      });
      const pongBytes = PEER_PROTOCOL.encodeRtcPongFrame({
        branchId,
        senderSlot,
        seq,
        clientSendMs,
      });
      expect(PEER_PROTOCOL.decodeRtcPeerFrame(pongBytes, cfg)).toEqual({
        type: 'pong',
        branchId,
        senderSlot,
        seq,
        clientSendMs,
      });

      // 0xd5 custom
      const payloadLen = trial === 0 ? 0 : rng.nextRange(1, 128);
      const payload = new Uint8Array(payloadLen);
      for (let i = 0; i < payloadLen; i++) payload[i] = rng.nextInt(256);
      const customOpcode = rng.nextInt(256);
      const customBytes = PEER_PROTOCOL.encodeRtcCustomFrame({
        branchId,
        senderSlot,
        customOpcode,
        payload,
      });
      expect(PEER_PROTOCOL.decodeRtcPeerFrame(customBytes, cfg)).toEqual({
        type: 'custom',
        branchId,
        senderSlot,
        customOpcode,
        payload,
      });

      // Every-prefix truncation sweep on representative trials
      if (trial < 3) {
        assertEveryPrefixRejects(inputBytes, `inputBundle#${trial}`);
        assertEveryPrefixRejects(tickBytes, `tickBundle#${trial}`);
        assertEveryPrefixRejects(pingBytes, `ping#${trial}`);
        assertEveryPrefixRejects(pongBytes, `pong#${trial}`);
        assertEveryPrefixRejects(customBytes, `custom#${trial}`);
      }
    }
  });

  it('survives single-bit flips and enforces boundary caps across all RTC frame opcodes (0xd1..0xd5)', () => {
    const rng = new Prng(0x5254_4302);
    const cfg: PeerTestConfig = { tickHz: 20, playerCount: 4 };

    const sampleEntries = [
      {
        tick: 200,
        commands: [{ tick: 200, seq: 0, playerId: 1, kind: 1, dx: -12, dy: 34 }],
      },
      { tick: 201, commands: [] },
      {
        tick: 205,
        commands: [
          { tick: 205, seq: 0, playerId: 2, kind: 2, dx: 9, dy: -7 },
          { tick: 205, seq: 1, playerId: 4, kind: 3, dx: 100, dy: -200 },
        ],
      },
    ];
    const customPayload = new Uint8Array(24);
    for (let i = 0; i < customPayload.byteLength; i++) customPayload[i] = rng.nextInt(256);

    const frames: readonly {
      readonly label: string;
      readonly bytes: Uint8Array;
      readonly mustRejectEveryBitFlip: boolean;
    }[] = [
      {
        label: '0xd1.inputBundle',
        bytes: PEER_PROTOCOL.encodeRtcInputBundleFrame(
          { branchId: 9, senderSlot: 2, entries: sampleEntries },
          cfg,
        ),
        mustRejectEveryBitFlip: false,
      },
      {
        label: '0xd2.tickBundle',
        bytes: PEER_PROTOCOL.encodeRtcTickBundleFrame(
          { branchId: 9, senderSlot: 2, entries: sampleEntries },
          cfg,
        ),
        mustRejectEveryBitFlip: true,
      },
      {
        label: '0xd3.ping',
        bytes: PEER_PROTOCOL.encodeRtcPingFrame({
          branchId: 9,
          senderSlot: 1,
          seq: 42,
          clientSendMs: 12345,
        }),
        mustRejectEveryBitFlip: false,
      },
      {
        label: '0xd4.pong',
        bytes: PEER_PROTOCOL.encodeRtcPongFrame({
          branchId: 9,
          senderSlot: 3,
          seq: 42,
          clientSendMs: 12345,
        }),
        mustRejectEveryBitFlip: false,
      },
      {
        label: '0xd5.custom',
        bytes: PEER_PROTOCOL.encodeRtcCustomFrame({
          branchId: 9,
          senderSlot: 4,
          customOpcode: 0x33,
          payload: customPayload,
        }),
        mustRejectEveryBitFlip: false,
      },
    ];

    for (const sample of frames) {
      for (let byteIdx = 0; byteIdx < sample.bytes.byteLength; byteIdx++) {
        const bit = 1 << rng.nextInt(8);
        const mutated = sample.bytes.slice();
        mutated[byteIdx] = (mutated[byteIdx] ?? 0) ^ bit;
        if (sample.mustRejectEveryBitFlip) {
          expect(
            () => PEER_PROTOCOL.decodeRtcPeerFrame(mutated, cfg),
            `${sample.label}@${byteIdx} must reject every single-bit flip`,
          ).toThrow(RangeError);
        } else {
          try {
            const decoded = PEER_PROTOCOL.decodeRtcPeerFrame(mutated, cfg);
            expect(decoded.senderSlot).toBeGreaterThanOrEqual(1);
            expect(decoded.senderSlot).toBeLessThanOrEqual(cfg.playerCount);
          } catch (err: unknown) {
            expect(
              err instanceof RangeError &&
                !/Offset is outside the bounds/i.test(err.message),
              `${sample.label}@${byteIdx} threw unexpected: ${String(err)}`,
            ).toBe(true);
          }
        }
      }
    }

    // Boundary caps: MAX_RTC_DATACHANNEL_BYTES exceeded on encode for 0xd1 and 0xd2
    const hugeCmds: PeerTestCmd[] = Array.from({ length: 3000 }, (_, i) => ({
      tick: 1,
      seq: i,
      playerId: 1,
      kind: 1,
      dx: 100000 + i,
      dy: -100000 - i,
    }));
    expect(() =>
      PEER_PROTOCOL.encodeRtcInputBundleFrame(
        { branchId: 1, senderSlot: 1, entries: [{ tick: 1, commands: hugeCmds }] },
        cfg,
      ),
    ).toThrow(/exceeds MAX_RTC_DATACHANNEL_BYTES/);
    expect(() =>
      PEER_PROTOCOL.encodeRtcTickBundleFrame(
        { branchId: 1, senderSlot: 1, entries: [{ tick: 1, commands: hugeCmds }] },
        cfg,
      ),
    ).toThrow(/exceeds MAX_RTC_DATACHANNEL_BYTES/);

    // Boundary: forged 0xd5 with payloadLen = MAX_RTC_CUSTOM_PAYLOAD_BYTES + 1
    const forgedCustom = new Uint8Array(10 + MAX_RTC_CUSTOM_PAYLOAD_BYTES + 1);
    forgedCustom[0] = RTC_P2P_CUSTOM;
    forgedCustom[1] = 1;
    new DataView(forgedCustom.buffer).setUint16(8, MAX_RTC_CUSTOM_PAYLOAD_BYTES + 1, true);
    expect(() => PEER_PROTOCOL.decodeRtcPeerFrame(forgedCustom, cfg)).toThrow(
      /Invalid rtcCustom frame length/,
    );

    // Boundary: invalid senderSlot 0 and maxPlayers + 1 on 0xd3/0xd4/0xd5
    expect(() =>
      PEER_PROTOCOL.encodeRtcPingFrame({
        branchId: 0,
        senderSlot: 0,
        seq: 1,
        clientSendMs: 1,
      }),
    ).toThrow(/Invalid rtcPing\.senderSlot/);
    expect(() =>
      PEER_PROTOCOL.encodeRtcPongFrame({
        branchId: 0,
        senderSlot: 5,
        seq: 1,
        clientSendMs: 1,
      }),
    ).toThrow(/Invalid rtcPong\.senderSlot/);
  });
});
