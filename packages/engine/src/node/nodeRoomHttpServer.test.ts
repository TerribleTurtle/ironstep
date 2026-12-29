import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  LOCKSTEP_MATCH_ACTIVE,
  createLockstepProtocolCodec,
  parseBaseJoinRoomRequest,
} from '../protocol/index.ts';
import type { BaseJoinRoomRequest } from '../protocol/index.ts';
import { createCommandStreamCodec } from '../sim/replayCodec.ts';
import type { BaseSimCommand, BaseSimConfig } from '../sim/types.ts';
import { NodeRoomServer } from './nodeRoomServer.ts';
import {
  DEFAULT_STATIC_MIME_BY_EXT,
  startNodeRoomHttpServer,
} from './nodeRoomHttpServer.ts';
import { openNodeSqliteRoomPort } from './sqlitePort.ts';

interface MiniConfig extends BaseSimConfig {
  readonly playerCount: number;
}

interface MiniCmd extends BaseSimCommand {
  readonly mask: number;
}

const MINI_CMD_CODEC = createCommandStreamCodec<MiniConfig, MiniCmd>({
  validateCommand() {},
  writeCommand(writer, cmd) {
    writer.writeByte(cmd.mask & 0xff);
  },
  readCommand(reader, tick, prevSeq, prevPlayerId) {
    return {
      tick,
      seq: prevSeq + 1,
      playerId: prevPlayerId,
      kind: 1,
      mask: reader.readByte(),
    };
  },
});

const MINI_PROTOCOL = createLockstepProtocolCodec<MiniConfig, MiniCmd>({
  maxPlayers: 4,
  isValidMatchStatus: (raw): raw is number => raw === 0 || raw === 1,
  encodeConfig: (cfg) => new Uint8Array([cfg.tickHz ?? 20, cfg.playerCount]),
  decodeConfig: (bytes) => ({
    tickHz: bytes[0] ?? 20,
    playerCount: bytes[1] ?? 2,
  }),
  encodeCommandPacket: MINI_CMD_CODEC.encodeCommandPacket,
  decodeCommandPacket: MINI_CMD_CODEC.decodeCommandPacket,
  encodeTickCommands: MINI_CMD_CODEC.encodeTickCommands,
  decodeTickCommands: MINI_CMD_CODEC.decodeTickCommands,
});

function createMiniRoomServer(): NodeRoomServer<
  MiniConfig,
  MiniCmd,
  BaseJoinRoomRequest
> {
  return new NodeRoomServer<MiniConfig, MiniCmd, BaseJoinRoomRequest>({
    adapter: {
      simVersion: '1.0.0',
      activeMatchStatus: LOCKSTEP_MATCH_ACTIVE,
      defaultTickHz: 20,
      protocol: MINI_PROTOCOL,
      createDefaultConfig: () => ({ tickHz: 20, playerCount: 2 }),
      createRoomConfig: (req) => ({
        tickHz: 20,
        playerCount: req.playerCount ?? 2,
      }),
      getPlayerCount: (cfg) => cfg.playerCount,
      configsEqual: (a, b) =>
        a.tickHz === b.tickHz && a.playerCount === b.playerCount,
      stampIngressCommand: (cmd, tick, seq, slot) => ({
        tick,
        seq,
        playerId: slot,
        kind: cmd.kind,
        mask: cmd.mask,
      }),
      inspectSnapshotHeader: () => ({
        simVersion: '1.0.0',
        seed: 1337,
        tick: 0,
        config: { tickHz: 20, playerCount: 2 },
      }),
      encodeReplayCommandStream: MINI_CMD_CODEC.encodeReplayCommandStream,
    },
    openRoomSql: () => openNodeSqliteRoomPort(':memory:'),
    parseJoinRequest: parseBaseJoinRoomRequest,
  });
}

describe('startNodeRoomHttpServer unified Node HTTP/SPA + WS server factory', () => {
  it('serves /api/health, routes /api/rooms/*, serves SPA static files with strict containment, and handles EADDRINUSE + idempotent close', async () => {
    expect(DEFAULT_STATIC_MIME_BY_EXT['.wasm']).toBe('application/wasm');

    const tempParent = mkdtempSync(join(tmpdir(), 'ironstep-node-http-'));
    const distDir = join(tempParent, 'dist');
    const siblingDir = join(tempParent, 'dist-secret');
    mkdirSync(distDir, { recursive: true });
    mkdirSync(siblingDir, { recursive: true });
    writeFileSync(join(distDir, 'index.html'), '<!doctype html><title>App</title>', 'utf8');
    writeFileSync(join(distDir, 'mod.wasm'), new Uint8Array([0, 97, 115, 109]), 'utf8');
    writeFileSync(join(distDir, 'custom.xyz'), 'hello-xyz', 'utf8');
    writeFileSync(join(siblingDir, 'leak.txt'), 'TOP_SECRET', 'utf8');

    const roomServer = createMiniRoomServer();
    const srv = await startNodeRoomHttpServer({
      roomServer,
      port: 0,
      distDir,
      probeEndpoint: {
        path: '/api/ping',
        payload: () => ({ ok: true, service: 'mini-test' }),
      },
      extraMimeByExt: { '.xyz': 'text/x-xyz; charset=utf-8' },
    });

    try {
      // GET & HEAD probe endpoint
      const probe = await fetch(`${srv.origin}/api/ping`);
      expect(probe.status).toBe(200);
      expect(probe.headers.get('x-content-type-options')).toBe('nosniff');
      expect(probe.headers.get('x-robots-tag')).toContain('noindex');
      expect(probe.headers.get('cache-control')).toBe('no-store');
      expect(await probe.json()).toEqual({ ok: true, service: 'mini-test' });

      const probeHead = await fetch(`${srv.origin}/api/ping`, { method: 'HEAD' });
      expect(probeHead.status).toBe(200);
      expect(await probeHead.text()).toBe('');

      const probePost = await fetch(`${srv.origin}/api/ping`, { method: 'POST' });
      expect(probePost.status).toBe(405);

      // Room API delegation
      const joined = await fetch(`${srv.origin}/api/rooms/room-a1/join`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ seed: 77, playerCount: 2 }),
      });
      expect(joined.status).toBe(200);
      expect(roomServer.activeRoomCount).toBe(1);

      // Unmatched /api/* returns 404 JSON
      const unknownApi = await fetch(`${srv.origin}/api/does-not-exist`);
      expect(unknownApi.status).toBe(404);

      // Static files + custom MIME + extensionless SPA fallback
      const wasmRes = await fetch(`${srv.origin}/mod.wasm`);
      expect(wasmRes.status).toBe(200);
      expect(wasmRes.headers.get('content-type')).toBe('application/wasm');

      const xyzRes = await fetch(`${srv.origin}/custom.xyz`);
      expect(xyzRes.status).toBe(200);
      expect(xyzRes.headers.get('content-type')).toBe('text/x-xyz; charset=utf-8');

      const spaRoute = await fetch(`${srv.origin}/play/room-a1`);
      expect(spaRoute.status).toBe(200);
      expect(await spaRoute.text()).toContain('<title>App</title>');

      // Missing asset with extension returns 404 (not index.html)
      const missingJs = await fetch(`${srv.origin}/assets/missing.js`);
      expect(missingJs.status).toBe(404);

      // Sibling-prefix traversal rejected
      const traversal = await fetch(`${srv.origin}/..%2fdist-secret%2fleak.txt`);
      expect(traversal.status).toBe(404);
      expect(await traversal.text()).not.toContain('TOP_SECRET');

      // Malformed percent encoding rejected with 400
      const badUri = await fetch(`${srv.origin}/%E0%A4%A`);
      expect(badUri.status).toBe(400);

      // Non-GET/HEAD on static route returns 405
      const staticPost = await fetch(`${srv.origin}/`, { method: 'POST' });
      expect(staticPost.status).toBe(405);

      // Duplicate port rejects cleanly and closes its roomServer
      const collidingRoomServer = createMiniRoomServer();
      await expect(
        startNodeRoomHttpServer({
          roomServer: collidingRoomServer,
          port: srv.port,
          distDir,
        }),
      ).rejects.toThrow();

      // Close is idempotent
      await srv.close();
      await srv.close();
    } finally {
      await srv.close();
      rmSync(tempParent, { recursive: true, force: true });
    }
  });

  it('operates in API-only mode when distDir and probeEndpoint are omitted', async () => {
    const srv = await startNodeRoomHttpServer({
      roomServer: createMiniRoomServer(),
      port: 0,
      distDir: null,
    });
    try {
      const rootRes = await fetch(`${srv.origin}/`);
      expect(rootRes.status).toBe(404);
      const apiRes = await fetch(`${srv.origin}/api/ping`);
      expect(apiRes.status).toBe(404);
    } finally {
      await srv.close();
    }
  });
});
