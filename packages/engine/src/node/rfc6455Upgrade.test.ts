import { createServer } from 'node:http';
import { Duplex } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  LockstepClient,
  createLockstepClientAdapter,
  createLockstepHostBridge,
} from '../net/index.ts';
import {
  LOCKSTEP_MATCH_ACTIVE,
  createLockstepProtocolCodec,
  parseBaseJoinRoomRequest,
} from '../protocol/index.ts';
import type { BaseJoinRoomRequest } from '../protocol/index.ts';
import { DirectSimHost } from '../runtime/index.ts';
import {
  BinaryReader,
  BinaryWriter,
  FNV1A_OFFSET_BASIS,
  createCommandStreamCodec,
  createStateDigest,
  fnv1aI32,
  fnv1aU32,
} from '../sim/index.ts';
import type {
  BaseSimCommand,
  BaseSimConfig,
  PackedFrameMeta,
  SimModule,
  StateDigest,
} from '../sim/index.ts';
import {
  NODE_WS_READY_STATE_CLOSED,
  NodeRoomServer,
  attachNodeHttpUpgrade,
  createRfc6455WebSocketAdapter,
  openNodeSqliteRoomPort,
} from './index.ts';
import type {
  NodeWebSocketLike,
  NodeWsUpgradeAuthResult,
  RoomLockstepAdapter,
} from './index.ts';

function buildClientFrame(options: {
  readonly fin?: boolean;
  readonly rsv?: number;
  readonly opcode: number;
  readonly masked?: boolean;
  readonly payload: Uint8Array;
}): Buffer {
  const finBit = options.fin === false ? 0 : 0x80;
  const rsvBits = (options.rsv ?? 0) & 0x70;
  const masked = options.masked !== false;
  const len = options.payload.byteLength;
  const maskKey = masked ? Buffer.from([0x37, 0xfa, 0x21, 0x3d]) : Buffer.alloc(0);

  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = finBit | rsvBits | (options.opcode & 0x0f);
    header[1] = (masked ? 0x80 : 0) | len;
  } else {
    header = Buffer.alloc(4);
    header[0] = finBit | rsvBits | (options.opcode & 0x0f);
    header[1] = (masked ? 0x80 : 0) | 126;
    header.writeUInt16BE(len, 2);
  }

  const body = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) {
    body[i] = masked
      ? (options.payload[i] ?? 0) ^ (maskKey[i & 3] ?? 0)
      : (options.payload[i] ?? 0);
  }
  return Buffer.concat([header, maskKey, body]);
}

function createMockDuplex(): { readonly sock: Duplex; readonly written: Buffer[] } {
  const written: Buffer[] = [];
  const sock = new Duplex({
    read() {
      // Inbound frames pushed via sock.emit('data', ...)
    },
    write(chunk, _encoding, callback) {
      if (Buffer.isBuffer(chunk)) {
        written.push(Buffer.from(chunk));
      } else if (chunk instanceof Uint8Array) {
        written.push(Buffer.from(chunk));
      }
      callback();
    },
  });
  return { sock, written };
}

describe('RFC 6455 WebSocket adapter & attachNodeHttpUpgrade', () => {
  it('handles fragmented binary frames, interleaved Ping->Pong, and Close handshakes', async () => {
    const { sock, written } = createMockDuplex();

    const ws = createRfc6455WebSocketAdapter(sock);
    const messages: { data: unknown; isBinary: unknown }[] = [];
    const closes: { code: unknown; reason: unknown }[] = [];
    ws.on?.('message', (data, isBinary) => {
      messages.push({ data, isBinary });
    });
    ws.on?.('close', (code, reason) => {
      closes.push({ code, reason });
    });

    // Fragment 1 (FIN=0, binary)
    sock.emit(
      'data',
      buildClientFrame({
        fin: false,
        opcode: 0x02,
        payload: new Uint8Array([1, 2, 3]),
      }),
    );
    // Interleaved Ping (FIN=1, opcode=0x09)
    sock.emit(
      'data',
      buildClientFrame({
        fin: true,
        opcode: 0x09,
        payload: new Uint8Array([0xaa, 0xbb]),
      }),
    );
    // Fragment 2 (FIN=1, continuation opcode=0x00)
    sock.emit(
      'data',
      buildClientFrame({
        fin: true,
        opcode: 0x00,
        payload: new Uint8Array([4, 5]),
      }),
    );

    expect(messages).toHaveLength(1);
    expect(messages[0]?.isBinary).toBe(true);
    expect(messages[0]?.data).toEqual(new Uint8Array([1, 2, 3, 4, 5]));
    // Server replied with Pong (0x8a, len=2, 0xaa, 0xbb)
    expect(written.some((b) => b[0] === 0x8a && b[1] === 2 && b[2] === 0xaa && b[3] === 0xbb)).toBe(
      true,
    );

    // Client Close (1000, 'bye')
    const closePayload = Buffer.concat([Buffer.from([0x03, 0xe8]), Buffer.from('bye', 'utf8')]);
    sock.emit('data', buildClientFrame({ opcode: 0x08, payload: closePayload }));
    expect(ws.readyState).toBe(NODE_WS_READY_STATE_CLOSED);
    expect(closes).toEqual([{ code: 1000, reason: 'bye' }]);
  });

  it('rejects unmasked frames with 1002 and oversized frames with 1009', () => {
    const { sock: sock1 } = createMockDuplex();
    const ws1 = createRfc6455WebSocketAdapter(sock1);
    const closes1: number[] = [];
    ws1.on?.('close', (code) => {
      if (typeof code === 'number') closes1.push(code);
    });
    sock1.emit(
      'data',
      buildClientFrame({ opcode: 0x02, masked: false, payload: new Uint8Array([1]) }),
    );
    expect(closes1).toEqual([1002]);
    expect(ws1.readyState).toBe(NODE_WS_READY_STATE_CLOSED);

    const { sock: sock2 } = createMockDuplex();
    const ws2 = createRfc6455WebSocketAdapter(sock2, undefined, {
      maxPayloadBytes: 1024,
    });
    const closes2: number[] = [];
    ws2.on?.('close', (code) => {
      if (typeof code === 'number') closes2.push(code);
    });
    sock2.emit(
      'data',
      buildClientFrame({ opcode: 0x02, payload: new Uint8Array(1025) }),
    );
    expect(closes2).toEqual([1009]);
    expect(ws2.readyState).toBe(NODE_WS_READY_STATE_CLOSED);
  });

  it('guards against zero-byte continuation floods, NaN maxPayloadBytes, invalid UTF-8 (1007), and invalid close codes (1002)', () => {
    // 1. Zero-byte continuation flood (>1024 fragments) closes with 1009
    const { sock: sockFlood } = createMockDuplex();
    const wsFlood = createRfc6455WebSocketAdapter(sockFlood, undefined, {
      maxPayloadBytes: Number.NaN,
    });
    const floodCloses: number[] = [];
    wsFlood.on?.('close', (code) => {
      if (typeof code === 'number') floodCloses.push(code);
    });
    sockFlood.emit('data', buildClientFrame({ fin: false, opcode: 0x02, payload: new Uint8Array(0) }));
    for (let i = 0; i < 1030; i++) {
      if (wsFlood.readyState === NODE_WS_READY_STATE_CLOSED) break;
      sockFlood.emit('data', buildClientFrame({ fin: false, opcode: 0x00, payload: new Uint8Array(0) }));
    }
    expect(floodCloses).toEqual([1009]);

    // 2. Invalid UTF-8 text frame closes with 1007
    const { sock: sockUtf8 } = createMockDuplex();
    const wsUtf8 = createRfc6455WebSocketAdapter(sockUtf8);
    const utf8Closes: number[] = [];
    wsUtf8.on?.('close', (code) => {
      if (typeof code === 'number') utf8Closes.push(code);
    });
    sockUtf8.emit('data', buildClientFrame({ opcode: 0x01, payload: new Uint8Array([0xff, 0xfe]) }));
    expect(utf8Closes).toEqual([1007]);

    // 3. 1-byte close frame & reserved close code 1006 both fail with 1002
    const { sock: sockClose1 } = createMockDuplex();
    const wsClose1 = createRfc6455WebSocketAdapter(sockClose1);
    const c1: number[] = [];
    wsClose1.on?.('close', (code) => {
      if (typeof code === 'number') c1.push(code);
    });
    sockClose1.emit('data', buildClientFrame({ opcode: 0x08, payload: new Uint8Array([0x03]) }));
    expect(c1).toEqual([1002]);

    const { sock: sockClose2 } = createMockDuplex();
    const wsClose2 = createRfc6455WebSocketAdapter(sockClose2);
    const c2: number[] = [];
    wsClose2.on?.('close', (code) => {
      if (typeof code === 'number') c2.push(code);
    });
    sockClose2.emit('data', buildClientFrame({ opcode: 0x08, payload: new Uint8Array([0x03, 0xee]) }));
    expect(c2).toEqual([1002]);

    // 4. Multi-byte UTF-8 close reason truncation preserves valid UTF-8 codepoints
    const { sock: sockTrunc, written: truncWritten } = createMockDuplex();
    const wsTrunc = createRfc6455WebSocketAdapter(sockTrunc);
    wsTrunc.close(1000, 'é'.repeat(80));
    const closeFrame = truncWritten[0];
    expect(closeFrame).toBeDefined();
    if (closeFrame !== undefined) {
      const payloadLen = closeFrame[1] ?? 0;
      expect(payloadLen).toBeLessThanOrEqual(125);
      // Must decode cleanly with fatal UTF-8 decoder (no split multi-byte char)
      expect(() =>
        new TextDecoder('utf-8', { fatal: true }).decode(closeFrame.subarray(4, 2 + payloadLen)),
      ).not.toThrow();
    }
  });

  it('defers programmatic ws.close() event via queueMicrotask, enforces writableLength backpressure cap, and rate-limits Ping floods', async () => {
    // 1. Programmatic ws.close() flips readyState synchronously and emits 'close' on microtask (preventing re-entrant supersede bugs)
    const { sock: closeSock } = createMockDuplex();
    const wsDefer = createRfc6455WebSocketAdapter(closeSock);
    const deferredCloses: { code: unknown; reason: unknown }[] = [];
    wsDefer.on?.('close', (code, reason) => {
      deferredCloses.push({ code, reason });
    });
    wsDefer.close(1000, 'Superseded');
    expect(wsDefer.readyState).toBe(NODE_WS_READY_STATE_CLOSED);
    expect(deferredCloses).toEqual([]);
    await new Promise<void>((r) => queueMicrotask(r));
    expect(deferredCloses).toEqual([{ code: 1000, reason: 'Superseded' }]);

    // 2. Slow consumer stalling TCP writes beyond maxSendBufferBytes is closed & destroyed
    const stalledSock = new Duplex({
      highWaterMark: 16_384,
      read() {},
      write(_chunk, _enc, _cb) {
        // Intentionally never invoke _cb to simulate stalled TCP peer buffering in writableLength
      },
    });
    const wsStalled = createRfc6455WebSocketAdapter(stalledSock, undefined, {
      maxSendBufferBytes: 2048,
    });
    const stalledCloses: number[] = [];
    wsStalled.on?.('close', (code) => {
      if (typeof code === 'number') stalledCloses.push(code);
    });
    for (let i = 0; i < 8; i++) {
      wsStalled.send(new Uint8Array(600));
    }
    await new Promise<void>((r) => queueMicrotask(r));
    expect(wsStalled.readyState).toBe(NODE_WS_READY_STATE_CLOSED);
    expect(stalledSock.destroyed).toBe(true);
    expect(stalledCloses.length).toBe(1);

    // 3. Ping flood exceeding maxPingsPerWindow closes socket with 1008
    const { sock: pingSock, written: pingWritten } = createMockDuplex();
    const wsPing = createRfc6455WebSocketAdapter(pingSock, undefined, {
      maxPingsPerWindow: 4,
    });
    const pingCloses: number[] = [];
    wsPing.on?.('close', (code) => {
      if (typeof code === 'number') pingCloses.push(code);
    });
    for (let i = 0; i < 8; i++) {
      pingSock.emit(
        'data',
        buildClientFrame({ opcode: 0x09, payload: new Uint8Array([i]) }),
      );
    }
    expect(wsPing.readyState).toBe(NODE_WS_READY_STATE_CLOSED);
    expect(pingCloses).toEqual([1008]);
    const pongsSent = pingWritten.filter((b) => b[0] === 0x8a);
    expect(pongsSent.length).toBeLessThanOrEqual(4);
  });

  it('normalizes uppercase and default-port Host headers while rejecting invalid or missing Host headers with 400', async () => {
    const httpServer = createServer();
    const capturedExpectedOrigins: (string | null | undefined)[] = [];
    const fakeRoomServer: Pick<
      NodeRoomServer<BaseSimConfig, BaseSimCommand>,
      'authenticateWsUpgrade' | 'attachAuthenticatedWebSocket'
    > = {
      authenticateWsUpgrade: async (_roomId, headers) => {
        capturedExpectedOrigins.push(headers.expectedOrigin);
        return {
          ok: false as const,
          status: 401 as const,
          error: 'unauth',
        };
      },
      attachAuthenticatedWebSocket: () => ({
        accepted: false as const,
        status: 401 as const,
        error: 'unauth',
      }),
    };
    const detach = attachNodeHttpUpgrade(httpServer, fakeRoomServer);
    try {
      const sendUpgrade = (hostHeader: string | undefined): string => {
        const { sock, written } = createMockDuplex();
        const headers: Record<string, string> = {
          upgrade: 'websocket',
          connection: 'Upgrade',
          'sec-websocket-version': '13',
          'sec-websocket-key': Buffer.alloc(16, 3).toString('base64'),
          origin: 'http://victim.example',
        };
        if (hostHeader !== undefined) {
          headers['host'] = hostHeader;
        }
        httpServer.emit(
          'upgrade',
          {
            method: 'GET',
            url: '/api/rooms/room-1/ws',
            headers,
            socket: { remoteAddress: '127.0.0.1' },
          },
          sock,
          Buffer.alloc(0),
        );
        return Buffer.concat(written).toString('utf8');
      };

      // Invalid & missing Host must reject with 400 before calling authenticateWsUpgrade
      expect(sendUpgrade('evil/host')).toContain('400 Bad Request');
      expect(sendUpgrade('victim.example:99999')).toContain('400 Bad Request');
      expect(sendUpgrade(undefined)).toContain('400 Bad Request');
      expect(capturedExpectedOrigins).toEqual([]);

      // Valid uppercase + default port :80 normalizes to 'http://victim.example' and reaches authenticateWsUpgrade
      sendUpgrade('Victim.EXAMPLE:80');
      await new Promise((r) => globalThis.setTimeout(r, 10));
      expect(capturedExpectedOrigins).toEqual(['http://victim.example']);
    } finally {
      detach();
    }
  });

  it('rejects protocol-relative //attacker.com CSWSH upgrade URLs with 400, bad WS versions with 426, and avoids zombie peers on async disconnect', async () => {
    const httpServer = createServer();
    let attachedCount = 0;
    let resolveAuth: (() => void) | null = null;
    const fakeRoomServer: Pick<
      NodeRoomServer<BaseSimConfig, BaseSimCommand>,
      'authenticateWsUpgrade' | 'attachAuthenticatedWebSocket'
    > = {
      authenticateWsUpgrade: async () => {
        if (resolveAuth !== null) {
          await new Promise<void>((resolve) => {
            resolveAuth = resolve;
          });
        }
        return {
          ok: false as const,
          status: 403 as const,
          error: 'rejected',
        };
      },
      attachAuthenticatedWebSocket: () => {
        attachedCount += 1;
        return {
          accepted: false as const,
          status: 403 as const,
          error: 'rejected',
        };
      },
    };
    const detach = attachNodeHttpUpgrade(httpServer, fakeRoomServer);
    try {
      const runUpgrade = (reqOverrides: Record<string, unknown>): string => {
        const { sock, written } = createMockDuplex();
        const req = {
          method: 'GET',
          url: '/api/rooms/room-1/ws',
          headers: {
            host: 'victim.example',
            upgrade: 'websocket',
            connection: 'Upgrade',
            'sec-websocket-version': '13',
            'sec-websocket-key': Buffer.alloc(16, 1).toString('base64'),
            origin: 'http://attacker.example',
          },
          socket: { remoteAddress: '127.0.0.1' },
          ...reqOverrides,
        };
        httpServer.emit('upgrade', req, sock, Buffer.alloc(0));
        return Buffer.concat(written).toString('utf8');
      };

      expect(
        runUpgrade({ url: '//attacker.example/api/rooms/room-1/ws' }),
      ).toContain('400 Bad Request');
      expect(
        runUpgrade({
          headers: {
            host: 'victim.example%2eattacker',
            upgrade: 'websocket',
            connection: 'Upgrade',
            'sec-websocket-version': '13',
            'sec-websocket-key': Buffer.alloc(16, 1).toString('base64'),
          },
        }),
      ).toContain('400 Bad Request');
      expect(
        runUpgrade({
          headers: {
            host: 'victim.example!bad:8080',
            upgrade: 'websocket',
            connection: 'Upgrade',
            'sec-websocket-version': '13',
            'sec-websocket-key': Buffer.alloc(16, 1).toString('base64'),
          },
        }),
      ).toContain('400 Bad Request');
      expect(
        runUpgrade({
          headers: {
            host: 'victim.example',
            upgrade: 'websocket',
            connection: 'Upgrade',
            'sec-websocket-version': '8',
            'sec-websocket-key': Buffer.alloc(16, 1).toString('base64'),
          },
        }),
      ).toContain('426 Upgrade Required');

      // Client disconnects & emits TCP reset error while async auth is pending: must not crash or attach
      const { sock: raceSock } = createMockDuplex();
      resolveAuth = () => {};
      httpServer.emit(
        'upgrade',
        {
          method: 'GET',
          url: '/api/rooms/room-1/ws',
          headers: {
            host: 'victim.example',
            upgrade: 'websocket',
            connection: 'Upgrade',
            'sec-websocket-version': '13',
            'sec-websocket-key': Buffer.alloc(16, 2).toString('base64'),
          },
          socket: { remoteAddress: '127.0.0.1' },
        },
        raceSock,
        Buffer.alloc(0),
      );
      expect(() => raceSock.emit('error', new Error('ECONNRESET'))).not.toThrow();
      raceSock.destroy();
      resolveAuth();
      await new Promise((r) => globalThis.setTimeout(r, 15));
      expect(attachedCount).toBe(0);
    } finally {
      detach();
    }
  });

  it('wires node:http + NodeRoomServer + LockstepClient via attachNodeHttpUpgrade over real loopback TCP', async () => {
    interface PingCfg extends BaseSimConfig {
      readonly tickHz: 20;
      readonly playerCount: number;
    }
    interface PingCmd extends BaseSimCommand {
      readonly add: number;
    }

    const cmdCodec = createCommandStreamCodec<PingCfg, PingCmd>({
      validateCommand(cmd) {
        if (cmd.playerId < 1 || cmd.playerId > 2) {
          throw new RangeError(`Invalid playerId ${cmd.playerId}`);
        }
      },
      writeCommand(w, cmd, seqDelta) {
        w.writeVarintU32(seqDelta);
        w.writeByte(cmd.playerId);
        w.writeByte(cmd.kind);
        w.writeZigZagI32(cmd.add);
      },
      readCommand(r, tick, prevSeq, _prevPlayer, idx) {
        const seqDelta = r.readVarintU32();
        return {
          tick,
          seq: idx === 0 ? seqDelta : (prevSeq + seqDelta) >>> 0,
          playerId: r.readByte(),
          kind: r.readByte(),
          add: r.readZigZagI32(),
        };
      },
    });
    const encodeCfg = (c: PingCfg): Uint8Array => {
      const w = new BinaryWriter(2);
      w.writeByte(c.tickHz);
      w.writeByte(c.playerCount);
      return w.toUint8Array();
    };
    const decodeCfg = (b: Uint8Array, off = 0): PingCfg => {
      const r = new BinaryReader(b, off);
      if (r.readByte() !== 20) throw new RangeError('Expected 20Hz');
      return { tickHz: 20, playerCount: r.readByte() };
    };
    const protocol = createLockstepProtocolCodec<PingCfg, PingCmd>({
      maxPlayers: 2,
      isValidMatchStatus: (raw): raw is number => raw === 0 || raw === 1,
      encodeConfig: encodeCfg,
      decodeConfig: decodeCfg,
      encodeCommandPacket: cmdCodec.encodeCommandPacket,
      decodeCommandPacket: cmdCodec.decodeCommandPacket,
      encodeTickCommands: cmdCodec.encodeTickCommands,
      decodeTickCommands: cmdCodec.decodeTickCommands,
    });

    class MiniSim implements SimModule<PingCfg, PingCmd, null, number> {
      public readonly simVersion = '0.1.0';
      private seed = 1;
      private cfg: PingCfg = { tickHz: 20, playerCount: 1 };
      private tick = 0;
      private branchId = 0;
      private sum = 0;
      public init(seed: number, config: PingCfg): void {
        this.seed = seed >>> 0;
        this.cfg = config;
        this.tick = 0;
        this.branchId = 0;
        this.sum = 0;
      }
      public setBranchId(b: number): void {
        this.branchId = b >>> 0;
      }
      public getTick(): number {
        return this.tick;
      }
      public getRenderBufferByteLength(): number {
        return 0;
      }
      public step(tick: number, commands: readonly PingCmd[]): void {
        this.tick = tick >>> 0;
        for (const cmd of commands) {
          this.sum = (this.sum + cmd.add) | 0;
        }
      }
      public hash(): StateDigest {
        const h = fnv1aI32(fnv1aU32(FNV1A_OFFSET_BASIS, this.tick), this.sum);
        return createStateDigest(h, 0, 0, 0, 0);
      }
      public serialize(): Uint8Array {
        const w = new BinaryWriter(16);
        w.writeU32LE(this.seed);
        w.writeU32LE(this.tick);
        w.writeByte(this.cfg.playerCount);
        w.writeI32LE(this.sum);
        return w.toUint8Array();
      }
      public deserialize(bytes: Uint8Array): void {
        const r = new BinaryReader(bytes);
        this.seed = r.readU32LE();
        this.tick = r.readU32LE();
        this.cfg = { tickHz: 20, playerCount: r.readByte() };
        this.sum = r.readI32LE();
      }
      public packRenderFrame(): PackedFrameMeta<null, number> {
        return {
          tick: this.tick,
          branchId: this.branchId,
          activeUnits: 0,
          worldVersion: 0,
          worldDelta: null,
          hud: this.sum,
          hashes: this.hash(),
        };
      }
    }

    const adapter: RoomLockstepAdapter<
      PingCfg,
      PingCmd,
      BaseJoinRoomRequest,
      'slot0' | 'slot1' | 'slot2' | 'slot3' | 'slot4',
      number,
      never,
      NodeWebSocketLike
    > = {
      simVersion: '0.1.0',
      activeMatchStatus: LOCKSTEP_MATCH_ACTIVE,
      defaultTickHz: 20,
      protocol,
      createDefaultConfig: () => ({ tickHz: 20, playerCount: 1 }),
      createRoomConfig: (req) => ({ tickHz: 20, playerCount: req.playerCount ?? 1 }),
      getPlayerCount: (cfg) => cfg.playerCount,
      configsEqual: (a, b) => a.tickHz === b.tickHz && a.playerCount === b.playerCount,
      stampIngressCommand: (cmd, tick, seq, slot) => ({
        tick,
        seq,
        playerId: slot,
        kind: cmd.kind,
        add: cmd.add,
      }),
      inspectSnapshotHeader: (blob) => {
        const r = new BinaryReader(blob);
        return {
          seed: r.readU32LE(),
          tick: r.readU32LE(),
          config: { tickHz: 20, playerCount: r.readByte() },
        };
      },
      encodeReplayCommandStream: cmdCodec.encodeReplayCommandStream,
    };

    const roomServer = new NodeRoomServer({
      adapter,
      openRoomSql: () => openNodeSqliteRoomPort(':memory:'),
      parseJoinRequest: parseBaseJoinRoomRequest,
    });
    const httpServer = createServer((req, res) => {
      void roomServer.handleNodeRequest(req, res);
    });
    const detachUpgrade = attachNodeHttpUpgrade(httpServer, roomServer);

    await new Promise<void>((resolveListen) => {
      httpServer.listen(0, '127.0.0.1', () => resolveListen());
    });
    const addr = httpServer.address();
    const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
    const baseOrigin = `http://127.0.0.1:${port}`;

    const sim = new MiniSim();
    const bridge = createLockstepHostBridge<number>();
    const host = new DirectSimHost(sim, {
      tickHz: 20,
      onFrame: bridge.onFrame,
      onConfirmedTick: bridge.onConfirmedTick,
    });
    const client = new LockstepClient(
      host,
      createLockstepClientAdapter({
        protocol,
        createDefaultConfig: () => ({ tickHz: 20, playerCount: 1 }),
      }),
      { baseOrigin, tabProbeTimeoutMs: 10 },
    );
    bridge.attach(client);

    try {
      await client.connect('upgrade-helper-room', { playerCount: 1 });
      const deadline1 = Date.now() + 2500;
      while (client.getState().connectedMask === 0 && Date.now() < deadline1) {
        await new Promise((r) => globalThis.setTimeout(r, 10));
      }
      expect(client.getState().connectedMask).toBe(1);
      expect(client.sendCommands([{ tick: 0, seq: 0, playerId: 1, kind: 1, add: 13 }])).toBe(true);

      const deadline2 = Date.now() + 2500;
      while ((sim.packRenderFrame().hud ?? 0) < 13 && Date.now() < deadline2) {
        await new Promise((r) => globalThis.setTimeout(r, 20));
      }
      expect(sim.packRenderFrame().hud).toBe(13);
    } finally {
      bridge.detach();
      client.dispose();
      host.dispose();
      detachUpgrade();
      httpServer.close();
      await roomServer.close();
    }
  });

  it('flushes rejectHttp before socket.destroy(), emits Retry-After on 429/503 upgrades, and destroys post-101 throws without writing HTTP 500 bytes', async () => {
    const httpServer = createServer();
    const upgradeErrors: unknown[] = [];
    const baseProtocol = createLockstepProtocolCodec<BaseSimConfig, BaseSimCommand>({
      maxPlayers: 2,
      isValidMatchStatus: (raw): raw is number => raw === 0,
      encodeConfig: () => new Uint8Array([20]),
      decodeConfig: () => ({ tickHz: 20 }),
      encodeCommandPacket: () => new Uint8Array(0),
      decodeCommandPacket: () => ({ branchId: 0, tick: 0, commands: [] }),
      encodeTickCommands: () => new Uint8Array([0]),
      decodeTickCommands: () => [],
    });
    const baseAdapter: RoomLockstepAdapter<
      BaseSimConfig,
      BaseSimCommand,
      BaseJoinRoomRequest,
      'slot0' | 'slot1' | 'slot2' | 'slot3' | 'slot4',
      number,
      never,
      NodeWebSocketLike
    > = {
      simVersion: '0.1.0',
      activeMatchStatus: LOCKSTEP_MATCH_ACTIVE,
      protocol: baseProtocol,
      createDefaultConfig: () => ({ tickHz: 20 }),
      createRoomConfig: () => ({ tickHz: 20 }),
      configsEqual: () => true,
      getPlayerCount: () => 2,
      stampIngressCommand: (cmd) => cmd,
      inspectSnapshotHeader: () => ({ seed: 1, tick: 0, config: { tickHz: 20 } }),
      encodeReplayCommandStream: () => new Uint8Array(0),
    };
    const backingServer = new NodeRoomServer({
      adapter: baseAdapter,
      openRoomSql: () => openNodeSqliteRoomPort(':memory:'),
      parseJoinRequest: parseBaseJoinRoomRequest,
    });
    const realCore = await backingServer.getOrOpenRoom('room-1');

    let nextAuthResult: NodeWsUpgradeAuthResult<BaseSimConfig, BaseSimCommand> = {
      ok: false,
      status: 429,
      error: 'rate limited',
      retryAfterSeconds: 45,
    };

    const fakeRoomServer: Pick<
      NodeRoomServer<BaseSimConfig, BaseSimCommand>,
      'authenticateWsUpgrade' | 'attachAuthenticatedWebSocket'
    > = {
      authenticateWsUpgrade: async () => nextAuthResult,
      attachAuthenticatedWebSocket: () => {
        throw new Error('post_101_attach_crash');
      },
    };

    const detach = attachNodeHttpUpgrade(httpServer, fakeRoomServer, {
      onUpgradeError: (err) => upgradeErrors.push(err),
    });

    const createAsyncFlushDuplex = () => {
      const flushed: Buffer[] = [];
      let destroyedBeforeFlush = false;
      let pendingWrite = false;
      const sock = new Duplex({
        read() {},
        write(chunk, _enc, cb) {
          pendingWrite = true;
          const buf = Buffer.isBuffer(chunk) ? Buffer.from(chunk) : Buffer.from(chunk);
          globalThis.setTimeout(() => {
            if (sock.destroyed) {
              destroyedBeforeFlush = true;
              return;
            }
            flushed.push(buf);
            pendingWrite = false;
            cb();
          }, 10);
        },
        destroy(err, cb) {
          if (pendingWrite) {
            destroyedBeforeFlush = true;
          }
          cb(err);
        },
      });
      return {
        sock,
        flushed,
        wasDestroyedBeforeFlush: () => destroyedBeforeFlush,
      };
    };

    const emitUpgrade = (sock: Duplex) => {
      httpServer.emit(
        'upgrade',
        {
          method: 'GET',
          url: '/api/rooms/room-1/ws',
          headers: {
            host: '127.0.0.1:8080',
            upgrade: 'websocket',
            connection: 'Upgrade',
            'sec-websocket-version': '13',
            'sec-websocket-key': Buffer.alloc(16, 5).toString('base64'),
            origin: 'http://127.0.0.1:8080',
          },
          socket: { remoteAddress: '127.0.0.1' },
        },
        sock,
        Buffer.alloc(0),
      );
    };

    try {
      // 1. Async-flush Duplex receives full 429 + Connection: close + Content-Length: 0 + Retry-After: 45 BEFORE destroy()
      const d429 = createAsyncFlushDuplex();
      emitUpgrade(d429.sock);
      await new Promise((r) => globalThis.setTimeout(r, 40));
      const text429 = Buffer.concat(d429.flushed).toString('utf8');
      expect(d429.wasDestroyedBeforeFlush()).toBe(false);
      expect(d429.sock.destroyed).toBe(true);
      expect(text429).toContain('HTTP/1.1 429 Rejected\r\n');
      expect(text429).toContain('Connection: close\r\n');
      expect(text429).toContain('Content-Length: 0\r\n');
      expect(text429).toContain('Retry-After: 45\r\n');

      // 2. 503 without explicit retryAfterSeconds still emits Retry-After: 60
      nextAuthResult = { ok: false, status: 503, error: 'spectators full' };
      const d503 = createAsyncFlushDuplex();
      emitUpgrade(d503.sock);
      await new Promise((r) => globalThis.setTimeout(r, 40));
      const text503 = Buffer.concat(d503.flushed).toString('utf8');
      expect(text503).toContain('HTTP/1.1 503 Rejected\r\n');
      expect(text503).toContain('Retry-After: 60\r\n');

      // 3. Post-101 throw inside attachAuthenticatedWebSocket destroys socket WITHOUT appending HTTP/1.1 500 bytes!
      nextAuthResult = {
        ok: true,
        roomId: 'room-1',
        core: realCore,
        identity: { slot: 1, playerUid: 'u1', role: 'host' },
        selectedProtocol: 'lockstep.v1',
      };
      const { sock: post101Sock, written: post101Written } = createMockDuplex();
      emitUpgrade(post101Sock);
      await new Promise((r) => globalThis.setTimeout(r, 20));
      const wireAfter101 = Buffer.concat(post101Written).toString('utf8');
      expect(wireAfter101).toContain('HTTP/1.1 101 Switching Protocols\r\n');
      expect(wireAfter101).not.toContain('500 Internal Server Error');
      expect(post101Sock.destroyed).toBe(true);
      expect(upgradeErrors).toHaveLength(1);
    } finally {
      detach();
      await backingServer.close();
    }
  });

  it('keeps activeJoins pinned across the authenticateWsUpgrade -> 101 -> attachAuthenticatedWebSocket microtask gap and releases pin if socket closes mid-upgrade', async () => {
    let nowMs = 10_000;
    const httpServer = createServer();
    const baseProtocol = createLockstepProtocolCodec<BaseSimConfig, BaseSimCommand>({
      maxPlayers: 2,
      isValidMatchStatus: (raw): raw is number => raw === 0,
      encodeConfig: () => new Uint8Array([20]),
      decodeConfig: () => ({ tickHz: 20 }),
      encodeCommandPacket: () => new Uint8Array(0),
      decodeCommandPacket: () => ({ branchId: 0, tick: 0, commands: [] }),
      encodeTickCommands: () => new Uint8Array([0]),
      decodeTickCommands: () => [],
    });
    const baseAdapter: RoomLockstepAdapter<
      BaseSimConfig,
      BaseSimCommand,
      BaseJoinRoomRequest,
      'slot0' | 'slot1' | 'slot2' | 'slot3' | 'slot4',
      number,
      never,
      NodeWebSocketLike
    > = {
      simVersion: '0.1.0',
      activeMatchStatus: LOCKSTEP_MATCH_ACTIVE,
      protocol: baseProtocol,
      createDefaultConfig: () => ({ tickHz: 20 }),
      createRoomConfig: () => ({ tickHz: 20 }),
      configsEqual: () => true,
      getPlayerCount: () => 2,
      stampIngressCommand: (cmd) => cmd,
      inspectSnapshotHeader: () => ({ seed: 1, tick: 0, config: { tickHz: 20 } }),
      encodeReplayCommandStream: () => new Uint8Array(0),
    };

    const roomServer = new NodeRoomServer({
      adapter: baseAdapter,
      openRoomSql: () => openNodeSqliteRoomPort(':memory:'),
      parseJoinRequest: parseBaseJoinRoomRequest,
      idleEvictMs: 1_000,
      nowMs: () => nowMs,
    });
    const detach = attachNodeHttpUpgrade(httpServer, roomServer);

    try {
      const joinRes = await roomServer.handleFetch(
        new Request('http://127.0.0.1:8080/api/rooms/toctou-room/join', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ playerCount: 2 }),
        }),
      );
      const joined = baseProtocol.parseJoinRoomResponse(await joinRes.json());

      // Advance past idleEvictMs so room is idle-evictable whenever activeJoins === 0 && connectedPlayers === 0
      nowMs += 5_000;

      // Wrap attachAuthenticatedWebSocket to prove evictIdleRooms() CANNOT evict the room immediately prior to attach!
      const origAttach = roomServer.attachAuthenticatedWebSocket.bind(roomServer);
      let evictedRightBeforeAttach = -1;
      roomServer.attachAuthenticatedWebSocket = (sock, auth) => {
        evictedRightBeforeAttach = roomServer.evictIdleRooms(nowMs);
        return origAttach(sock, auth);
      };

      const { sock, written } = createMockDuplex();
      httpServer.emit(
        'upgrade',
        {
          method: 'GET',
          url: '/api/rooms/toctou-room/ws',
          headers: {
            host: '127.0.0.1:8080',
            upgrade: 'websocket',
            connection: 'Upgrade',
            'sec-websocket-version': '13',
            'sec-websocket-key': Buffer.alloc(16, 7).toString('base64'),
            'sec-websocket-protocol': baseProtocol
              .buildClientWsProtocols(joined.sessionToken)
              .join(', '),
            origin: 'http://127.0.0.1:8080',
          },
          socket: { remoteAddress: '127.0.0.1' },
        },
        sock,
        Buffer.alloc(0),
      );

      await new Promise((r) => globalThis.setTimeout(r, 30));
      const wire = Buffer.concat(written).toString('utf8');
      expect(wire).toContain('HTTP/1.1 101 Switching Protocols\r\n');
      expect(evictedRightBeforeAttach).toBe(0);
      expect(roomServer.getRoomCore('toctou-room')?.getConnectedPlayerCount()).toBe(1);
      sock.destroy();
      await new Promise((r) => globalThis.setTimeout(r, 10));

      // Now test socket closing mid-upgrade (while token hashing is in flight) -> pin MUST still release so evictIdleRooms succeeds!
      nowMs += 5_000;
      const { sock: abortedSock } = createMockDuplex();
      httpServer.emit(
        'upgrade',
        {
          method: 'GET',
          url: '/api/rooms/toctou-room/ws',
          headers: {
            host: '127.0.0.1:8080',
            upgrade: 'websocket',
            connection: 'Upgrade',
            'sec-websocket-version': '13',
            'sec-websocket-key': Buffer.alloc(16, 8).toString('base64'),
            'sec-websocket-protocol': baseProtocol
              .buildClientWsProtocols(joined.sessionToken)
              .join(', '),
            origin: 'http://127.0.0.1:8080',
          },
          socket: { remoteAddress: '127.0.0.1' },
        },
        abortedSock,
        Buffer.alloc(0),
      );
      abortedSock.destroy();
      await new Promise((r) => globalThis.setTimeout(r, 30));
      expect(roomServer.evictIdleRooms(nowMs)).toBe(1);
      expect(roomServer.activeRoomCount).toBe(0);
    } finally {
      detach();
      await roomServer.close();
    }
  });
});
