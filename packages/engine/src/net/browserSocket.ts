import {
  CLOSE_REASON_SUPERSEDED,
  coerceBinaryPayload,
} from '../protocol/index.ts';

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface RoomSocketHandlers {
  readonly onOpen: () => void;
  readonly onMessage: (data: ArrayBuffer | Uint8Array | string) => void;
  readonly onClose: (code: number, reason: string) => void;
  readonly onError: (message: string) => void;
}

export interface RoomSocketConnection {
  send(data: Uint8Array | string): void;
  close(code?: number, reason?: string): void;
}

export type OpenRoomSocketFn = (
  wsUrl: string,
  protocols: readonly string[],
  handlers: RoomSocketHandlers,
) => RoomSocketConnection | Promise<RoomSocketConnection>;

export type RoomFetchFn = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

export function formatDisconnectReason(
  roomId: string | null,
  code: number,
  reason: string,
): string {
  if (reason === CLOSE_REASON_SUPERSEDED) {
    return 'Disconnected: this room seat was opened in another tab or window.';
  }
  if (reason.length > 0) {
    return `Disconnected: ${reason}`;
  }
  const label = roomId !== null && roomId.length > 0 ? ` "${roomId}"` : '';
  return `Disconnected from room${label} (code ${code}).`;
}

function deriveHttpOriginFromWsUrl(wsUrl: string): string | null {
  try {
    const parsed = new URL(wsUrl);
    if (parsed.protocol === 'ws:') {
      return `http://${parsed.host}`;
    }
    if (parsed.protocol === 'wss:') {
      return `https://${parsed.host}`;
    }
    return parsed.origin !== 'null' ? parsed.origin : null;
  } catch {
    return null;
  }
}

function instantiateWebSocket(
  wsUrl: string,
  protocols: readonly string[],
): WebSocket {
  if (!('window' in globalThis) && !('document' in globalThis)) {
    const derivedOrigin = deriveHttpOriginFromWsUrl(wsUrl);
    if (derivedOrigin !== null) {
      try {
        return Reflect.construct(WebSocket, [
          wsUrl,
          {
            protocols: [...protocols],
            headers: { Origin: derivedOrigin },
          },
        ]);
      } catch {
        // Fall back to standard WHATWG protocol-array signature
      }
    }
  }
  return new WebSocket(wsUrl, [...protocols]);
}

export function defaultOpenBrowserSocket(
  wsUrl: string,
  protocols: readonly string[],
  handlers: RoomSocketHandlers,
): Promise<RoomSocketConnection> {
  return new Promise<RoomSocketConnection>((resolve, reject) => {
    const ws = instantiateWebSocket(wsUrl, protocols);
    ws.binaryType = 'arraybuffer';
    let opened = false;
    let settled = false;
    let closed = false;
    let inboundChain = Promise.resolve();

    const connection: RoomSocketConnection = {
      send(data) {
        if (closed || ws.readyState !== 1) {
          return;
        }
        if (typeof data === 'string') {
          ws.send(data);
        } else if (data.buffer instanceof ArrayBuffer) {
          ws.send(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
        } else {
          ws.send(new Uint8Array(data));
        }
      },
      close(code, reason) {
        closed = true;
        try {
          if (code !== undefined) {
            ws.close(code, reason);
          } else {
            ws.close();
          }
        } catch {
          // Ignore close on already-closed socket
        }
      },
    };

    ws.addEventListener('message', (event: MessageEvent) => {
      if (closed) return;
      const payload: unknown = event.data;
      if (typeof payload === 'string') {
        handlers.onMessage(payload);
        return;
      }
      const binary = coerceBinaryPayload(payload);
      if (binary !== null) {
        handlers.onMessage(binary);
      } else if (typeof Blob !== 'undefined' && payload instanceof Blob) {
        inboundChain = inboundChain
          .then(async () => {
            if (closed) return;
            const buf = await payload.arrayBuffer();
            if (closed) return;
            handlers.onMessage(new Uint8Array(buf));
          })
          .catch((err: unknown) => {
            if (closed) return;
            const detail = err instanceof Error ? err.message : String(err);
            handlers.onError(`Room WebSocket binary frame read failed: ${detail}`);
          });
      }
    });

    ws.addEventListener('open', () => {
      if (settled) return;
      settled = true;
      opened = true;
      handlers.onOpen();
      resolve(connection);
    });

    ws.addEventListener('close', (event: CloseEvent) => {
      closed = true;
      const code = typeof event.code === 'number' ? event.code : 1006;
      const reason = typeof event.reason === 'string' ? event.reason : '';
      if (!opened) {
        if (!settled) {
          settled = true;
          const detail = reason.length > 0 ? `: ${reason}` : '';
          reject(
            new Error(
              `Room WebSocket handshake closed before open (code ${code}${detail})`,
            ),
          );
        }
        return;
      }
      handlers.onClose(code, reason);
    });

    ws.addEventListener('error', () => {
      if (!opened) {
        if (!settled) {
          settled = true;
          reject(new Error('Room WebSocket handshake failed'));
        }
        return;
      }
      handlers.onError('Room WebSocket transport error');
    });
  });
}

export function resolveDefaultOrigin(): string {
  const g: unknown = globalThis;
  if (isPlainRecord(g) && isPlainRecord(g['location'])) {
    const origin = g['location']['origin'];
    if (typeof origin === 'string' && origin.length > 0) {
      return origin;
    }
  }
  return 'http://example.com';
}

export function toWebSocketOrigin(httpOrigin: string): string {
  if (httpOrigin.startsWith('https://')) {
    return `wss://${httpOrigin.slice('https://'.length)}`;
  }
  if (httpOrigin.startsWith('http://')) {
    return `ws://${httpOrigin.slice('http://'.length)}`;
  }
  return httpOrigin;
}
