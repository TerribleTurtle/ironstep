import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, normalize, resolve, sep } from 'node:path';
import process from 'node:process';
import {
  NO_INDEX_ROBOTS_TAG,
  NodeRoomServer,
  attachNodeHttpUpgrade,
  openNodeSqliteRoomPort,
} from '@terribleturtles/ironstep/node';
import { LOCKSTEP_MATCH_ACTIVE } from '@terribleturtles/ironstep/protocol';
import { LAB_PROTOCOL, parseLabJoinRoomRequest } from '../src/game/net/protocol.ts';
import type { LabDigestSlot, LabJoinRoomRequest } from '../src/game/net/protocol.ts';
import {
  DEFAULT_LAB_CONFIG,
  LAB_CMD_CODEC,
  LAB_SIM_VERSION,
  LAB_TICK_HZ,
  inspectLabSnapshotHeader,
} from '../src/game/sim/labSim.ts';
import type { LabCommand, LabConfig } from '../src/game/sim/labSim.ts';

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': NO_INDEX_ROBOTS_TAG,
};

export interface StartedLabNodeServer {
  readonly port: number;
  readonly origin: string;
  readonly close: () => Promise<void>;
}

export async function startLabNodeServer(options?: {
  readonly port?: number;
  readonly host?: string;
  readonly distDir?: string | null;
}): Promise<StartedLabNodeServer> {
  const host = options?.host ?? '127.0.0.1';
  const requestedPort = options?.port ?? 8789;
  const distRoot =
    options?.distDir !== undefined && options.distDir !== null
      ? resolve(options.distDir)
      : null;
  const distPrefix =
    distRoot !== null
      ? distRoot.endsWith(sep)
        ? distRoot
        : `${distRoot}${sep}`
      : null;

  const roomServer = new NodeRoomServer<
    LabConfig,
    LabCommand,
    LabJoinRoomRequest,
    LabDigestSlot
  >({
    adapter: {
      simVersion: LAB_SIM_VERSION,
      activeMatchStatus: LOCKSTEP_MATCH_ACTIVE,
      defaultTickHz: LAB_TICK_HZ,
      protocol: LAB_PROTOCOL,
      createDefaultConfig: () => DEFAULT_LAB_CONFIG,
      createRoomConfig: (req) => ({
        tickHz: req.tickHz ?? LAB_TICK_HZ,
        playerCount: req.playerCount ?? 2,
      }),
      getPlayerCount: (cfg) => cfg.playerCount,
      configsEqual: (a, b) => a.tickHz === b.tickHz && a.playerCount === b.playerCount,
      stampIngressCommand: (cmd, tick, seq, slot) => ({
        tick,
        seq,
        playerId: slot,
        kind: cmd.kind,
        mask: cmd.mask,
      }),
      inspectSnapshotHeader: inspectLabSnapshotHeader,
      encodeReplayCommandStream: LAB_CMD_CODEC.encodeReplayCommandStream,
    },
    openRoomSql: () => openNodeSqliteRoomPort(':memory:'),
    parseJoinRequest: parseLabJoinRoomRequest,
  });

  const httpServer = createServer((req, res) => {
    const method = (req.method ?? 'GET').toUpperCase();
    const rawUrl = req.url ?? '/';
    const reqPath = rawUrl.split('?')[0] ?? '/';

    if (reqPath === '/api/health') {
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(method === 'HEAD' ? undefined : JSON.stringify({ ok: true, service: 'ironstep-lab-node' }));
      return;
    }

    if (reqPath.startsWith('/api/')) {
      void roomServer.handleNodeRequest(req, res);
      return;
    }

    if (distRoot !== null && distPrefix !== null) {
      if (method !== 'GET' && method !== 'HEAD') {
        res.writeHead(405, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Method Not Allowed');
        return;
      }

      let decodedPath: string;
      try {
        decodedPath = decodeURIComponent(reqPath);
      } catch {
        res.writeHead(400, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Bad Request');
        return;
      }

      const rel = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
      const candidate = resolve(distRoot, normalize(rel));
      const withinDist = candidate.startsWith(distPrefix);
      if (withinDist && existsSync(candidate) && statSync(candidate).isFile()) {
        const mime = MIME_BY_EXT[extname(candidate)] ?? 'application/octet-stream';
        res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': mime });
        res.end(method === 'HEAD' ? undefined : readFileSync(candidate));
        return;
      }

      // Only SPA-fallback extensionless routes; missing static assets (e.g. .js/.css/.map) return 404.
      if (withinDist && extname(decodedPath) === '') {
        const fallback = join(distRoot, 'index.html');
        if (existsSync(fallback)) {
          res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'text/html; charset=utf-8' });
          res.end(method === 'HEAD' ? undefined : readFileSync(fallback));
          return;
        }
      }
    }

    res.writeHead(404, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(method === 'HEAD' ? undefined : 'Not Found');
  });

  const detachUpgrade = attachNodeHttpUpgrade(httpServer, roomServer);

  try {
    await new Promise<void>((resolveListen, rejectListen) => {
      const onError = (err: Error): void => {
        httpServer.off('listening', onListening);
        rejectListen(err);
      };
      const onListening = (): void => {
        httpServer.off('error', onError);
        resolveListen();
      };
      httpServer.once('error', onError);
      httpServer.once('listening', onListening);
      httpServer.listen(requestedPort, host);
    });
  } catch (err: unknown) {
    detachUpgrade();
    await roomServer.close();
    throw err;
  }

  const addr = httpServer.address();
  const actualPort = typeof addr === 'object' && addr !== null ? addr.port : requestedPort;

  return {
    port: actualPort,
    origin: `http://${host}:${actualPort}`,
    close: async () => {
      detachUpgrade();
      await roomServer.close();
      await new Promise<void>((resolveClose) => httpServer.close(() => resolveClose()));
    },
  };
}

const isMain =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(import.meta.filename);

if (isMain) {
  const portArg = Number(process.env['PORT'] ?? '8789');
  const serveDist = process.argv.includes('--serve-dist');
  const distDir = serveDist ? resolve(import.meta.dirname, '..', 'dist') : null;
  const started = await startLabNodeServer({
    port: Number.isInteger(portArg) && portArg >= 0 ? portArg : 8789,
    distDir,
  });
  let shuttingDown = false;
  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    void started.close().finally(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  console.log(`[ironstep-lab] NodeRoomServer listening on ${started.origin}`);
}
