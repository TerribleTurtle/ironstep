import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, normalize, resolve, sep } from 'node:path';
import process from 'node:process';
import {
  NO_INDEX_ROBOTS_TAG,
  NodeRoomServer,
  attachNodeHttpUpgrade,
  createDirectorySqliteRoomStorage,
  openNodeSqliteRoomPort,
} from '@terribleturtles/ironstep/node';
import {
  TIDEBREAK_PROTOCOL_CODEC,
  TIDEBREAK_ROOM_MAX_SNAPSHOT_BYTES,
  parseTidebreakJoinRoomRequest,
} from '../src/game/net/protocol.ts';
import type {
  TidebreakDigestSlot,
  TidebreakJoinRoomRequest,
} from '../src/game/net/protocol.ts';
import {
  TIDEBREAK_CMD_CODEC,
  inspectTidebreakSnapshotHeader,
  tidebreakConfigsEqual,
} from '../src/game/sim/codec.ts';
import {
  DEFAULT_COOP_PLAYERS,
  DEFAULT_GRID_SIZE,
  DEFAULT_UNIT_CAP,
  MATCH_ACTIVE,
  TIDEBREAK_SIM_VERSION,
  TIDEBREAK_TICK_HZ,
  createDefaultTidebreakConfig,
} from '../src/game/sim/config.ts';
import type {
  TidebreakCommand,
  TidebreakConfig,
  TidebreakMatchStatus,
} from '../src/game/sim/config.ts';

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': NO_INDEX_ROBOTS_TAG,
};

const DEFAULT_TIDEBREAK_PORT = 8790 as const;
const WS_MAX_PAYLOAD_BYTES = 6 * 1024 * 1024;
const WS_MAX_SEND_BUFFER_BYTES = 16 * 1024 * 1024;

export interface StartedTidebreakNodeServer {
  readonly port: number;
  readonly origin: string;
  readonly roomServer: NodeRoomServer<
    TidebreakConfig,
    TidebreakCommand,
    TidebreakJoinRoomRequest,
    TidebreakDigestSlot,
    TidebreakMatchStatus
  >;
  readonly close: () => Promise<void>;
}

export async function startTidebreakNodeServer(options?: {
  readonly port?: number;
  readonly host?: string;
  readonly distDir?: string | null;
  readonly dataDir?: string | null;
  readonly allowedOrigins?: readonly string[];
  readonly nowMs?: () => number;
  readonly setTimer?: (callback: () => void, delayMs: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
}): Promise<StartedTidebreakNodeServer> {
  const host = options?.host ?? '127.0.0.1';
  const requestedPort = options?.port ?? DEFAULT_TIDEBREAK_PORT;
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
  const storage =
    options?.dataDir !== undefined && options.dataDir !== null
      ? createDirectorySqliteRoomStorage(resolve(options.dataDir))
      : null;

  const roomServer = new NodeRoomServer<
    TidebreakConfig,
    TidebreakCommand,
    TidebreakJoinRoomRequest,
    TidebreakDigestSlot,
    TidebreakMatchStatus
  >({
    adapter: {
      simVersion: TIDEBREAK_SIM_VERSION,
      activeMatchStatus: MATCH_ACTIVE,
      defaultTickHz: TIDEBREAK_TICK_HZ,
      protocol: TIDEBREAK_PROTOCOL_CODEC,
      createDefaultConfig: () =>
        createDefaultTidebreakConfig(
          DEFAULT_UNIT_CAP,
          DEFAULT_GRID_SIZE,
          DEFAULT_COOP_PLAYERS,
        ),
      createRoomConfig: (req) => {
        const maxUnits = req.maxUnits ?? DEFAULT_UNIT_CAP;
        const gridSize = req.gridSize ?? DEFAULT_GRID_SIZE;
        return {
          tickHz: req.tickHz ?? TIDEBREAK_TICK_HZ,
          gridSize,
          maxUnits,
          initialUnits: req.initialUnits ?? maxUnits,
          playerCount: req.playerCount ?? DEFAULT_COOP_PLAYERS,
        };
      },
      getPlayerCount: (cfg) => cfg.playerCount ?? DEFAULT_COOP_PLAYERS,
      configsEqual: tidebreakConfigsEqual,
      stampIngressCommand: (cmd, tick, seq, slot) => ({
        tick,
        seq,
        playerId: slot,
        kind: cmd.kind,
        argA: cmd.argA,
        argB: cmd.argB,
        argC: cmd.argC,
      }),
      inspectSnapshotHeader: inspectTidebreakSnapshotHeader,
      encodeReplayCommandStream: TIDEBREAK_CMD_CODEC.encodeReplayCommandStream,
    },
    ...(storage !== null
      ? {
          roomExists: storage.roomExists,
          openRoomSql: storage.openRoomSql,
        }
      : {
          openRoomSql: () => openNodeSqliteRoomPort(':memory:'),
        }),
    parseJoinRequest: parseTidebreakJoinRoomRequest,
    maxSnapshotBytes: TIDEBREAK_ROOM_MAX_SNAPSHOT_BYTES,
    ...(options?.allowedOrigins !== undefined
      ? { allowedOrigins: options.allowedOrigins }
      : {}),
    ...(options?.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
    ...(options?.setTimer !== undefined ? { setTimer: options.setTimer } : {}),
    ...(options?.clearTimer !== undefined
      ? { clearTimer: options.clearTimer }
      : {}),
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
      res.end(
        method === 'HEAD'
          ? undefined
          : JSON.stringify({
              ok: true,
              service: 'tidebreak-node',
              storage: storage !== null ? 'sqlite-dir' : 'sqlite-memory',
              maxSnapshotBytes: TIDEBREAK_ROOM_MAX_SNAPSHOT_BYTES,
            }),
      );
      return;
    }

    if (reqPath.startsWith('/api/')) {
      void roomServer.handleNodeRequest(req, res);
      return;
    }

    if (distRoot !== null && distPrefix !== null) {
      if (method !== 'GET' && method !== 'HEAD') {
        res.writeHead(405, {
          ...SECURITY_HEADERS,
          'Content-Type': 'text/plain; charset=utf-8',
        });
        res.end('Method Not Allowed');
        return;
      }

      let decodedPath: string;
      try {
        decodedPath = decodeURIComponent(reqPath);
      } catch {
        res.writeHead(400, {
          ...SECURITY_HEADERS,
          'Content-Type': 'text/plain; charset=utf-8',
        });
        res.end('Bad Request');
        return;
      }

      const rel =
        decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
      const candidate = resolve(distRoot, normalize(rel));
      const withinDist = candidate.startsWith(distPrefix);
      if (withinDist && existsSync(candidate) && statSync(candidate).isFile()) {
        const mime =
          MIME_BY_EXT[extname(candidate)] ?? 'application/octet-stream';
        res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': mime });
        res.end(method === 'HEAD' ? undefined : readFileSync(candidate));
        return;
      }

      if (withinDist && extname(decodedPath) === '') {
        const fallback = join(distRoot, 'index.html');
        if (existsSync(fallback)) {
          res.writeHead(200, {
            ...SECURITY_HEADERS,
            'Content-Type': 'text/html; charset=utf-8',
          });
          res.end(method === 'HEAD' ? undefined : readFileSync(fallback));
          return;
        }
      }
    }

    res.writeHead(404, {
      ...SECURITY_HEADERS,
      'Content-Type': 'text/plain; charset=utf-8',
    });
    res.end(method === 'HEAD' ? undefined : 'Not Found');
  });

  const detachUpgrade = attachNodeHttpUpgrade(httpServer, roomServer, {
    maxPayloadBytes: WS_MAX_PAYLOAD_BYTES,
    maxSendBufferBytes: WS_MAX_SEND_BUFFER_BYTES,
  });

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
  const actualPort =
    typeof addr === 'object' && addr !== null ? addr.port : requestedPort;

  return {
    port: actualPort,
    origin: `http://${host}:${actualPort}`,
    roomServer,
    close: async () => {
      detachUpgrade();
      await roomServer.close();
      await new Promise<void>((resolveClose) =>
        httpServer.close(() => resolveClose()),
      );
    },
  };
}

function readCliFlagValue(argv: readonly string[], flag: string): string | null {
  const idx = argv.indexOf(flag);
  if (idx === -1) return null;
  const val = argv[idx + 1];
  return val !== undefined && !val.startsWith('--') ? val : null;
}

const isMain =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(import.meta.filename);

if (isMain) {
  const portArg = Number(process.env['PORT'] ?? String(DEFAULT_TIDEBREAK_PORT));
  const serveDist = process.argv.includes('--serve-dist');
  const distDir = serveDist ? resolve(import.meta.dirname, '..', 'dist') : null;
  const dataDirFlag =
    readCliFlagValue(process.argv, '--data-dir') ??
    process.env['TIDEBREAK_DATA_DIR'] ??
    null;
  const dataDir =
    process.argv.includes('--memory') || dataDirFlag === ':memory:'
      ? null
      : dataDirFlag;
  const started = await startTidebreakNodeServer({
    port:
      Number.isInteger(portArg) && portArg >= 0
        ? portArg
        : DEFAULT_TIDEBREAK_PORT,
    distDir,
    dataDir,
  });
  let shuttingDown = false;
  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    void started.close().finally(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  console.log(
    `[tidebreak] NodeRoomServer listening on ${started.origin} (${dataDir !== null ? `sqlite-dir:${resolve(dataDir)}` : 'sqlite-memory'})`,
  );
}
