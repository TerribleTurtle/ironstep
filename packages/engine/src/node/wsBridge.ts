import { isSendableCloseCode } from '../room/roomHelpers.ts';

const UTF8_DECODER = new TextDecoder();

export const NODE_WS_READY_STATE_OPEN = 1 as const;
export const NODE_WS_READY_STATE_CLOSED = 3 as const;

export interface NodeWebSocketMessageEventLike {
  readonly data: unknown;
}

export interface NodeWebSocketCloseEventLike {
  readonly code?: number;
  readonly reason?: string;
}

/**
 * Structural server-side WebSocket interface compatible with `ws` (`WebSocket`),
 * WHATWG/Deno sockets (`addEventListener`), and in-memory test peers with `0`
 * runtime dependencies.
 */
export interface NodeWebSocketLike {
  readonly readyState: number;
  send(data: Uint8Array | string): void;
  close(code?: number, reason?: string): void;
  on?(event: string, listener: (...args: readonly unknown[]) => void): unknown;
  addEventListener?(
    type: string,
    listener: (event: unknown) => void,
  ): void;
}

export interface NodeWebSocketHandlers {
  readonly onMessage: (data: Uint8Array | string) => void;
  readonly onClose: (code: number, reason: string) => void;
  readonly onError: (err: unknown) => void;
}

/**
 * Coerce raw incoming WebSocket frame payloads from `ws` (`Buffer`, `ArrayBuffer`,
 * `Buffer[]`, or `string`) or WHATWG sockets (`ArrayBuffer`, `Uint8Array`, `string`)
 * into a canonical `Uint8Array | string`.
 */
export function coerceNodeWsMessage(
  raw: unknown,
  isBinary?: boolean,
): Uint8Array | string | null {
  if (typeof raw === 'string') {
    return raw;
  }
  if (raw instanceof Uint8Array) {
    if (isBinary === false) {
      return UTF8_DECODER.decode(raw);
    }
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  if (raw instanceof ArrayBuffer) {
    if (isBinary === false) {
      return UTF8_DECODER.decode(new Uint8Array(raw));
    }
    return new Uint8Array(raw);
  }
  if (ArrayBuffer.isView(raw)) {
    const view = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    return isBinary === false ? UTF8_DECODER.decode(view) : view;
  }
  if (Array.isArray(raw)) {
    let total = 0;
    const parts: Uint8Array[] = [];
    for (let i = 0; i < raw.length; i++) {
      const chunk = raw[i];
      if (chunk instanceof Uint8Array) {
        parts.push(chunk);
        total += chunk.byteLength;
      } else if (chunk instanceof ArrayBuffer) {
        const u8 = new Uint8Array(chunk);
        parts.push(u8);
        total += u8.byteLength;
      } else if (ArrayBuffer.isView(chunk)) {
        const u8 = new Uint8Array(
          chunk.buffer,
          chunk.byteOffset,
          chunk.byteLength,
        );
        parts.push(u8);
        total += u8.byteLength;
      }
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (part !== undefined) {
        merged.set(part, offset);
        offset += part.byteLength;
      }
    }
    return isBinary === false ? UTF8_DECODER.decode(merged) : merged;
  }
  return null;
}

export function coerceNodeWsCloseReason(raw: unknown): string {
  if (typeof raw === 'string') {
    return raw;
  }
  if (raw instanceof Uint8Array) {
    return UTF8_DECODER.decode(raw);
  }
  if (raw instanceof ArrayBuffer) {
    return UTF8_DECODER.decode(new Uint8Array(raw));
  }
  if (ArrayBuffer.isView(raw)) {
    return UTF8_DECODER.decode(
      new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength),
    );
  }
  return '';
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * Subscribe to `message`, `close`, and `error` events on either a Node `EventEmitter`-style
 * socket (`ws`) or a WHATWG `EventTarget`-style socket.
 */
export function wireNodeWebSocketEvents(
  socket: NodeWebSocketLike,
  handlers: NodeWebSocketHandlers,
): void {
  if (typeof socket.on === 'function') {
    socket.on('message', (data: unknown, isBinary?: unknown) => {
      const coerced = coerceNodeWsMessage(
        data,
        typeof isBinary === 'boolean' ? isBinary : undefined,
      );
      if (coerced !== null) {
        handlers.onMessage(coerced);
      }
    });
    socket.on('close', (code: unknown, reason: unknown) => {
      const closeCode = typeof code === 'number' ? code : 1000;
      handlers.onClose(closeCode, coerceNodeWsCloseReason(reason));
    });
    socket.on('error', (err: unknown) => {
      handlers.onError(err);
    });
    return;
  }

  if (typeof socket.addEventListener === 'function') {
    socket.addEventListener('message', (ev: unknown) => {
      const data = isObjectRecord(ev) ? ev['data'] : ev;
      const coerced = coerceNodeWsMessage(data);
      if (coerced !== null) {
        handlers.onMessage(coerced);
      }
    });
    socket.addEventListener('close', (ev: unknown) => {
      const code =
        isObjectRecord(ev) && typeof ev['code'] === 'number' ? ev['code'] : 1000;
      const reason =
        isObjectRecord(ev) ? coerceNodeWsCloseReason(ev['reason']) : '';
      handlers.onClose(code, reason);
    });
    socket.addEventListener('error', (ev: unknown) => {
      handlers.onError(ev);
    });
    return;
  }

  throw new TypeError(
    'NodeWebSocketLike must implement either .on(event, fn) or .addEventListener(type, fn)',
  );
}

export interface InMemoryClientSocketHandlers {
  readonly onOpen: () => void;
  readonly onMessage: (data: ArrayBuffer | Uint8Array | string) => void;
  readonly onClose: (code: number, reason: string) => void;
  readonly onError: (message: string) => void;
}

export interface InMemoryClientSocketConnection {
  send(data: Uint8Array | string): void;
  close(code?: number, reason?: string): void;
}

export interface InMemoryPeerPair {
  readonly serverSocket: NodeWebSocketLike;
  readonly connectClient: (
    handlers: InMemoryClientSocketHandlers,
  ) => InMemoryClientSocketConnection;
}

/**
 * Deterministic in-process duplex WebSocket pair linking `NodeRoomServer.attachWebSocket`
 * directly to a client socket adapter (such as `@terribleturtles/ironstep/net` `LockstepClient`)
 * for zero-port integration tests and headless simulations.
 */
export function createInMemoryPeerPair(): InMemoryPeerPair {
  let serverReadyState: number = NODE_WS_READY_STATE_OPEN;
  let clientClosed = false;
  let clientHandlers: InMemoryClientSocketHandlers | null = null;
  const pendingToClient: (Uint8Array | string)[] = [];
  let pendingClientClose: { code: number; reason: string } | null = null;

  const serverListeners = new Map<string, ((...args: readonly unknown[]) => void)[]>();

  const emitServer = (event: string, ...args: readonly unknown[]): void => {
    const list = serverListeners.get(event);
    if (list === undefined) return;
    for (let i = 0; i < list.length; i++) {
      list[i]?.(...args);
    }
  };

  const deliverToClient = (payload: Uint8Array | string): void => {
    const cloned = typeof payload === 'string' ? payload : payload.slice();
    queueMicrotask(() => {
      if (clientClosed) return;
      if (clientHandlers !== null) {
        clientHandlers.onMessage(cloned);
      } else {
        pendingToClient.push(cloned);
      }
    });
  };

  const serverSocket: NodeWebSocketLike = {
    get readyState() {
      return serverReadyState;
    },
    send(data: Uint8Array | string): void {
      if (serverReadyState !== NODE_WS_READY_STATE_OPEN) {
        return;
      }
      deliverToClient(data);
    },
    close(code = 1000, reason = ''): void {
      if (serverReadyState === NODE_WS_READY_STATE_CLOSED) {
        return;
      }
      serverReadyState = NODE_WS_READY_STATE_CLOSED;
      const safeCode = isSendableCloseCode(code) ? code : 1000;
      queueMicrotask(() => {
        emitServer('close', safeCode, reason);
        if (!clientClosed) {
          clientClosed = true;
          if (clientHandlers !== null) {
            clientHandlers.onClose(safeCode, reason);
          } else {
            pendingClientClose = { code: safeCode, reason };
          }
        }
      });
    },
    on(event: string, listener: (...args: readonly unknown[]) => void): void {
      let list = serverListeners.get(event);
      if (list === undefined) {
        list = [];
        serverListeners.set(event, list);
      }
      list.push(listener);
    },
  };

  const connectClient = (
    handlers: InMemoryClientSocketHandlers,
  ): InMemoryClientSocketConnection => {
    clientHandlers = handlers;
    queueMicrotask(() => {
      if (clientClosed && pendingClientClose !== null) {
        handlers.onClose(pendingClientClose.code, pendingClientClose.reason);
        return;
      }
      handlers.onOpen();
      while (pendingToClient.length > 0 && !clientClosed) {
        const next = pendingToClient.shift();
        if (next !== undefined) {
          handlers.onMessage(next);
        }
      }
      if (pendingClientClose !== null) {
        handlers.onClose(pendingClientClose.code, pendingClientClose.reason);
      }
    });

    return {
      send(data: Uint8Array | string): void {
        if (clientClosed || serverReadyState !== NODE_WS_READY_STATE_OPEN) {
          return;
        }
        const cloned = typeof data === 'string' ? data : data.slice();
        const isBinary = typeof cloned !== 'string';
        queueMicrotask(() => {
          if (serverReadyState === NODE_WS_READY_STATE_OPEN) {
            emitServer('message', cloned, isBinary);
          }
        });
      },
      close(code = 1000, reason = ''): void {
        if (clientClosed) return;
        clientClosed = true;
        const safeCode = isSendableCloseCode(code) ? code : 1000;
        queueMicrotask(() => {
          if (serverReadyState !== NODE_WS_READY_STATE_CLOSED) {
            serverReadyState = NODE_WS_READY_STATE_CLOSED;
            emitServer('close', safeCode, reason);
          }
          handlers.onClose(safeCode, reason);
        });
      },
    };
  };

  return { serverSocket, connectClient };
}
