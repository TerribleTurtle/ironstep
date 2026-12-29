import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '../..');
export const DEFAULT_CDP_TIMEOUT_MS = 15000;

export function resolveViteBinPath() {
  const vitePkgPath = require.resolve('vite/package.json');
  return path.join(path.dirname(vitePkgPath), 'bin', 'vite.js');
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function pollUntil(
  predicate,
  {
    timeoutMs = 5000,
    intervalMs = 60,
    description = 'condition',
    describeFailure = null,
    throwOnTimeout = true,
  } = {},
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) {
      return value;
    }
    await sleep(intervalMs);
  }
  if (throwOnTimeout) {
    const detail = describeFailure ? ` (${await describeFailure()})` : '';
    throw new Error(`Timed out waiting for ${description}${detail}`);
  }
  return null;
}

export function findChromeBinary() {
  const fromEnv = process.env.CHROME_PATH;
  if (fromEnv && existsSync(fromEnv)) {
    return fromEnv;
  }

  const candidates = [];
  if (process.platform === 'win32') {
    const pf = process.env['ProgramFiles'] ?? 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
    const local = process.env['LOCALAPPDATA'] ?? '';
    candidates.push(
      path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    );
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    );
  } else {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
    );
  }

  for (const p of candidates) {
    if (p && existsSync(p)) return p;
  }
  throw new Error(
    'No Chrome/Chromium/Edge binary found. Set CHROME_PATH to your browser executable.',
  );
}

export async function getFreePort() {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (addr === null || typeof addr === 'string') {
        srv.close(() => reject(new Error('Failed to allocate free TCP port')));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

const DEFAULT_LAUNCH_TIMEOUT_MS = process.env.CI === 'true' ? 45000 : 15000;

function attachPipeDrain(child, maxChars = 4096) {
  let stderrTail = '';
  const append = (chunk) => {
    stderrTail += String(chunk);
    if (stderrTail.length > maxChars) {
      stderrTail = stderrTail.slice(-maxChars);
    }
  };
  child.stdout?.on('data', () => {
    // Drain stdout continuously so OS pipe buffers never block child processes on Linux
  });
  child.stderr?.on('data', append);
  return () => stderrTail.trim();
}

export async function waitForHttp(
  url,
  timeoutMs = DEFAULT_LAUNCH_TIMEOUT_MS,
  { child = null, getStderr = null } = {},
) {
  return await pollUntil(
    async () => {
      if (child !== null && (child.exitCode !== null || child.signalCode !== null)) {
        const stderr = getStderr ? getStderr() : '';
        const suffix = stderr ? `\nstderr:\n${stderr}` : '';
        throw new Error(
          `Process exited before ${url} became ready (code=${String(child.exitCode)}, signal=${String(child.signalCode)})${suffix}`,
        );
      }
      try {
        const res = await fetch(url);
        return res.ok ? res : null;
      } catch {
        return null;
      }
    },
    {
      timeoutMs,
      intervalMs: 120,
      description: url,
      describeFailure: getStderr
        ? () => {
            const stderr = getStderr();
            return stderr ? `stderr: ${stderr}` : 'no stderr output';
          }
        : null,
    },
  );
}

export class CdpSession {
  constructor(wsUrl, defaultTimeoutMs = DEFAULT_CDP_TIMEOUT_MS) {
    this.wsUrl = wsUrl;
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
  }

  rejectAllPending(reason) {
    const err = reason instanceof Error ? reason : new Error(String(reason));
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      const connectTimer = setTimeout(() => {
        reject(new Error(`Timed out connecting to CDP WebSocket: ${this.wsUrl}`));
      }, this.defaultTimeoutMs);
      this.ws.addEventListener(
        'open',
        () => {
          clearTimeout(connectTimer);
          resolve();
        },
        { once: true },
      );
      this.ws.addEventListener(
        'error',
        (err) => {
          clearTimeout(connectTimer);
          reject(err);
        },
        { once: true },
      );
    });
    this.ws.addEventListener('close', (event) => {
      this.rejectAllPending(
        new Error(
          `CDP WebSocket closed unexpectedly (code=${event.code}, reason=${event.reason || 'none'})`,
        ),
      );
    });
    this.ws.addEventListener('error', () => {
      this.rejectAllPending(new Error('CDP WebSocket encountered a transport error'));
    });
    this.ws.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data));
      if (typeof msg.id === 'number') {
        const entry = this.pending.get(msg.id);
        if (entry) {
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) {
            entry.reject(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
          } else {
            entry.resolve(msg.result ?? {});
          }
        }
      } else if (typeof msg.method === 'string') {
        const handlers = this.listeners.get(msg.method);
        if (handlers) {
          for (const fn of handlers) fn(msg.params ?? {});
        }
      }
    });
  }

  on(method, handler) {
    let set = this.listeners.get(method);
    if (!set) {
      set = new Set();
      this.listeners.set(method, set);
    }
    set.add(handler);
  }

  send(method, params = {}, timeoutMs = this.defaultTimeoutMs) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`CDP WebSocket not open for ${method}`));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP RPC timeout after ${timeoutMs}ms: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  close() {
    this.rejectAllPending(new Error('CDP session closed'));
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }
}

export async function stopChildProcess(child, timeoutMs = 3000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  const exited = new Promise((resolve) => {
    let exitTimer = null;
    const onClose = () => {
      if (exitTimer !== null) {
        clearTimeout(exitTimer);
        exitTimer = null;
      }
      resolve();
    };
    child.once('close', onClose);
    exitTimer = setTimeout(() => {
      exitTimer = null;
      child.off('close', onClose);
      resolve();
    }, timeoutMs);
    exitTimer.unref();
  });
  child.kill();
  await exited;
}

export async function startNodeSmokeServer({
  entryPath,
  args = [],
  cwd,
  env = process.env,
  healthPath = '/api/health',
  timeoutMs = 12_000,
} = {}) {
  if (!entryPath || typeof entryPath !== 'string') {
    throw new Error('startNodeSmokeServer requires a non-empty entryPath');
  }
  const port = await getFreePort();
  const origin = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [entryPath, ...args], {
    cwd,
    env: { ...env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const getStderr = attachPipeDrain(child, 4096);

  try {
    await waitForHttp(`${origin}${healthPath}`, timeoutMs, { child, getStderr });
  } catch (err) {
    await stopChildProcess(child).catch(() => {});
    throw err;
  }

  return {
    origin,
    port,
    async stop() {
      await stopChildProcess(child);
    },
  };
}

export async function startViteServer({
  appRoot,
  host = '127.0.0.1',
  timeoutMs = DEFAULT_LAUNCH_TIMEOUT_MS,
} = {}) {
  if (!appRoot || typeof appRoot !== 'string') {
    throw new Error('startViteServer requires a non-empty appRoot path');
  }
  const port = await getFreePort();
  const viteBin = resolveViteBinPath();
  const child = spawn(
    process.execPath,
    [viteBin, '--host', host, '--port', String(port), '--strictPort'],
    {
      cwd: appRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const getStderr = attachPipeDrain(child);

  const url = `http://${host}:${port}/`;
  try {
    await waitForHttp(url, timeoutMs, { child, getStderr });
  } catch (err) {
    child.kill();
    throw err;
  }
  return {
    url,
    stop() {
      child.kill();
    },
  };
}

export const LINUX_CI_CHROME_FLAGS = Object.freeze([
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--disable-dev-shm-usage',
  '--use-gl=angle',
  '--use-angle=swiftshader',
  '--enable-unsafe-swiftshader',
  '--mute-audio',
]);

export function buildHeadlessChromeArgs({
  debugPort,
  userDataDir,
  windowWidth = 1280,
  windowHeight = 720,
  platform = process.platform,
  env = process.env,
} = {}) {
  const isLinuxCi = platform === 'linux' && env?.CI === 'true';
  return [
    '--headless=new',
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    `--window-size=${windowWidth},${windowHeight}`,
    ...(isLinuxCi ? LINUX_CI_CHROME_FLAGS : []),
    'about:blank',
  ];
}

export async function startHeadlessChrome({
  tempPrefix = 'ironstep-cdp-',
  windowWidth = 1280,
  windowHeight = 720,
  timeoutMs = DEFAULT_LAUNCH_TIMEOUT_MS,
  maxAttempts = process.env.CI === 'true' ? 2 : 1,
} = {}) {
  const chromeBin = findChromeBinary();
  let lastError = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const debugPort = await getFreePort();
    const userDataDir = mkdtempSync(path.join(os.tmpdir(), tempPrefix));

    const child = spawn(
      chromeBin,
      buildHeadlessChromeArgs({
        debugPort,
        userDataDir,
        windowWidth,
        windowHeight,
      }),
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const getStderr = attachPipeDrain(child);

    // Preserve exact Windows teardown order: kill Chrome -> await exit (cleared/unref'd 3s timeout) -> remove temp dir
    const cleanupChrome = async () => {
      await stopChildProcess(child, 3000);
      try {
        await rm(userDataDir, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 150,
        });
      } catch {
        // Best-effort fallback if an OS handle outlives retries
      }
    };

    try {
      const listUrl = `http://127.0.0.1:${debugPort}/json/list`;
      const res = await waitForHttp(listUrl, timeoutMs, { child, getStderr });
      const targets = await res.json();
      const pageTarget =
        targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl) ?? null;
      if (!pageTarget) {
        throw new Error('Failed to locate CDP page target');
      }
      return {
        wsUrl: pageTarget.webSocketDebuggerUrl,
        debugPort,
        stop: cleanupChrome,
      };
    } catch (err) {
      await cleanupChrome();
      lastError = err;
      if (attempt < maxAttempts) {
        await sleep(500);
      }
    }
  }

  throw lastError ?? new Error('Failed to launch headless Chrome');
}

export function createCdpMonitorCollector() {
  const consoleErrors = [];
  const pageExceptions = [];
  const failedResponses = [];
  const auditIssues = [];

  const attachCdpMonitors = async (session) => {
    await session.send('Page.enable');
    await session.send('Runtime.enable');
    await session.send('Network.enable');
    await session.send('Performance.enable');
    await session.send('Audits.enable');
    await session.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    });
    try {
      await session.send('HeapProfiler.enable');
    } catch {
      // Optional in restricted CDP builds
    }

    session.on('Audits.issueAdded', (params) => {
      const issue = params.issue;
      if (issue) {
        auditIssues.push(`${issue.code ?? 'UnknownIssue'}: ${JSON.stringify(issue.details ?? {})}`);
      }
    });

    session.on('Runtime.consoleAPICalled', (params) => {
      if (params.type === 'error') {
        const text = (params.args ?? [])
          .map((a) => a.value ?? a.description ?? '')
          .join(' ');
        consoleErrors.push(text);
      }
    });
    session.on('Runtime.exceptionThrown', (params) => {
      const desc =
        params.exceptionDetails?.exception?.description ??
        params.exceptionDetails?.text ??
        'Uncaught exception';
      pageExceptions.push(desc);
    });
    const requestUrls = new Map();
    session.on('Network.requestWillBeSent', (params) => {
      if (typeof params.requestId === 'string') {
        requestUrls.set(params.requestId, params.request?.url ?? '');
      }
    });
    session.on('Network.responseReceived', (params) => {
      const status = params.response?.status ?? 0;
      if (status >= 400) {
        failedResponses.push(`${status} ${params.response?.url ?? ''}`);
      }
    });
    session.on('Network.loadingFailed', (params) => {
      if (params.canceled === true) {
        return;
      }
      const reqUrl = requestUrls.get(params.requestId) ?? params.requestId ?? 'unknown';
      failedResponses.push(`${params.errorText ?? 'loadingFailed'} ${reqUrl}`);
    });
  };

  return {
    consoleErrors,
    pageExceptions,
    failedResponses,
    auditIssues,
    attachCdpMonitors,
  };
}

export const BAD_INTERNET_LATENCY_PROFILE_MS = Object.freeze([
  125, 180, 145, 175, 130, 165,
]);

/**
 * Install a toggleable, strictly FIFO WebSocket latency+jitter hook on a CDP tab
 * before `Page.navigate`. Only affects `/api/rooms/` sockets when enabled, leaving
 * Vite HMR and normal scenario phases untouched.
 */
export async function installWebSocketJitterHook(cdp) {
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      const OrigWebSocket = window.WebSocket;
      const ONE_WAY_JITTER_MS = [62, 90, 72, 88, 65, 82];
      let txIdx = 0;
      let rxIdx = 0;
      window.__ironstepNetJitter = { enabled: false, delayedTx: 0, delayedRx: 0 };

      class JitterWebSocket extends OrigWebSocket {
        constructor(url, protocols) {
          if (protocols !== undefined) {
            super(url, protocols);
          } else {
            super(url);
          }
          const urlStr = typeof url === 'string' ? url : String(url);
          this.__isRoomSocket = urlStr.includes('/api/rooms/');
          this.__txQueue = [];
          this.__rxQueue = [];
          this.__txTimer = null;
          this.__rxTimer = null;
          this.__txLastTarget = 0;
          this.__rxLastTarget = 0;
          this.__closed = false;
          this.__msgListeners = new Map();
          super.addEventListener('close', () => {
            this.__closed = true;
            if (this.__txTimer !== null) {
              clearTimeout(this.__txTimer);
              this.__txTimer = null;
            }
            if (this.__rxTimer !== null) {
              clearTimeout(this.__rxTimer);
              this.__rxTimer = null;
            }
            this.__txQueue.length = 0;
            this.__rxQueue.length = 0;
          });
        }

        __drainTx() {
          this.__txTimer = null;
          if (this.__closed) {
            this.__txQueue.length = 0;
            return;
          }
          while (this.__txQueue.length > 0) {
            const head = this.__txQueue[0];
            const waitMs = head.deliverAt - performance.now();
            if (waitMs > 0.5) {
              this.__txTimer = setTimeout(() => this.__drainTx(), Math.ceil(waitMs));
              return;
            }
            this.__txQueue.shift();
            if (this.readyState === OrigWebSocket.OPEN) {
              super.send(head.payload);
            }
          }
        }

        __drainRx() {
          this.__rxTimer = null;
          if (this.__closed) {
            this.__rxQueue.length = 0;
            return;
          }
          while (this.__rxQueue.length > 0) {
            const head = this.__rxQueue[0];
            const waitMs = head.deliverAt - performance.now();
            if (waitMs > 0.5) {
              this.__rxTimer = setTimeout(() => this.__drainRx(), Math.ceil(waitMs));
              return;
            }
            this.__rxQueue.shift();
            head.listener.call(this, head.event);
          }
        }

        send(data) {
          const jitterOn = this.__isRoomSocket && window.__ironstepNetJitter.enabled;
          if (!jitterOn && this.__txQueue.length === 0) {
            super.send(data);
            return;
          }
          const now = performance.now();
          const extraMs = jitterOn ? ONE_WAY_JITTER_MS[txIdx++ % ONE_WAY_JITTER_MS.length] : 0;
          const deliverAt = Math.max(this.__txLastTarget, now + extraMs);
          this.__txLastTarget = deliverAt;
          const payload =
            data instanceof ArrayBuffer
              ? data.slice(0)
              : ArrayBuffer.isView(data)
                ? new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength))
                : data;
          if (jitterOn) {
            window.__ironstepNetJitter.delayedTx++;
          }
          this.__txQueue.push({ deliverAt, payload });
          if (this.__txTimer === null) {
            this.__txTimer = setTimeout(
              () => this.__drainTx(),
              Math.max(1, Math.ceil(deliverAt - now)),
            );
          }
        }

        addEventListener(type, listener, options) {
          if (type !== 'message' || typeof listener !== 'function' || !this.__isRoomSocket) {
            super.addEventListener(type, listener, options);
            return;
          }
          const wrapped = (event) => {
            const jitterOn = window.__ironstepNetJitter.enabled;
            if (!jitterOn && this.__rxQueue.length === 0) {
              listener.call(this, event);
              return;
            }
            const now = performance.now();
            const extraMs = jitterOn ? ONE_WAY_JITTER_MS[rxIdx++ % ONE_WAY_JITTER_MS.length] : 0;
            const deliverAt = Math.max(this.__rxLastTarget, now + extraMs);
            this.__rxLastTarget = deliverAt;
            if (jitterOn) {
              window.__ironstepNetJitter.delayedRx++;
            }
            this.__rxQueue.push({ deliverAt, listener, event });
            if (this.__rxTimer === null) {
              this.__rxTimer = setTimeout(
                () => this.__drainRx(),
                Math.max(1, Math.ceil(deliverAt - now)),
              );
            }
          };
          this.__msgListeners.set(listener, wrapped);
          super.addEventListener(type, wrapped, options);
        }

        removeEventListener(type, listener, options) {
          if (type === 'message' && this.__msgListeners.has(listener)) {
            const wrapped = this.__msgListeners.get(listener);
            this.__msgListeners.delete(listener);
            super.removeEventListener(type, wrapped, options);
            return;
          }
          super.removeEventListener(type, listener, options);
        }
      }

      window.WebSocket = JitterWebSocket;
    })();`,
  });
}

export async function setBadInternetConditions(
  cdp,
  {
    latencyMs = 150,
    downloadBytesPerSec = 500_000,
    uploadBytesPerSec = 250_000,
    enableWsJitter = true,
  } = {},
) {
  await cdp.send('Network.emulateNetworkConditions', {
    offline: false,
    latency: latencyMs,
    downloadThroughput: downloadBytesPerSec,
    uploadThroughput: uploadBytesPerSec,
  });
  await cdp.send('Runtime.evaluate', {
    expression: `(() => {
      if (window.__ironstepNetJitter) {
        window.__ironstepNetJitter.enabled = ${enableWsJitter ? 'true' : 'false'};
      }
    })()`,
    returnByValue: true,
  });
}

export async function clearBadInternetConditions(cdp) {
  try {
    await cdp.send('Runtime.evaluate', {
      expression: `(() => {
        if (window.__ironstepNetJitter) {
          window.__ironstepNetJitter.enabled = false;
        }
      })()`,
      returnByValue: true,
    });
  } catch {
    // Ignore if page target is closing
  }
  try {
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1,
    });
  } catch {
    // Ignore if CDP session already closed
  }
}

export async function readWebSocketJitterStats(cdp) {
  const res = await cdp.send('Runtime.evaluate', {
    expression: `window.__ironstepNetJitter ? { ...window.__ironstepNetJitter } : null`,
    returnByValue: true,
  });
  return res.result?.value ?? null;
}

export async function openExtraTab(
  debugPort,
  attachCdpMonitors,
  { width = 1280, height = 720 } = {},
) {
  const verRes = await waitForHttp(`http://127.0.0.1:${debugPort}/json/version`, 10000);
  const ver = await verRes.json();
  const browserCdp = new CdpSession(ver.webSocketDebuggerUrl);
  await browserCdp.connect();
  let targetId = '';
  try {
    const created = await browserCdp.send('Target.createTarget', {
      url: 'about:blank',
      newWindow: true,
      width,
      height,
    });
    targetId = created.targetId;
  } finally {
    browserCdp.close();
  }

  const targetWsUrl = await pollUntil(
    async () => {
      const listRes = await waitForHttp(`http://127.0.0.1:${debugPort}/json/list`, 5000);
      const list = await listRes.json();
      const found = list.find((t) => t.id === targetId && t.webSocketDebuggerUrl);
      return found ? found.webSocketDebuggerUrl : null;
    },
    {
      timeoutMs: 10000,
      intervalMs: 60,
      description: `CDP WebSocket URL for targetId=${targetId}`,
    },
  );

  const tabCdp = new CdpSession(targetWsUrl);
  await tabCdp.connect();
  await attachCdpMonitors(tabCdp);

  let closed = false;
  return {
    cdp: tabCdp,
    targetId,
    async close() {
      if (closed) return;
      closed = true;
      tabCdp.close();
      const bCdp = new CdpSession(ver.webSocketDebuggerUrl);
      await bCdp.connect();
      try {
        await bCdp.send('Target.closeTarget', { targetId });
      } catch {
        // target may already have closed
      } finally {
        bCdp.close();
      }
    },
  };
}

function sanitizeFileSegment(raw, fallback = 'repro') {
  const cleaned = String(raw ?? '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return cleaned.length > 0 ? cleaned : fallback;
}

export function resolveReproDumpDir(explicitDir = null, env = process.env) {
  if (typeof explicitDir === 'string' && explicitDir.trim().length > 0) {
    return path.resolve(explicitDir.trim());
  }
  const fromEnv = env?.IRONSTEP_REPRO_DIR;
  if (typeof fromEnv === 'string' && fromEnv.trim().length > 0) {
    return path.resolve(fromEnv.trim());
  }
  return path.join(os.tmpdir(), 'ironstep-repro-dumps');
}

export function writeReproDumpFile(
  payload,
  {
    appName = 'ironstep',
    scenario = 'repro',
    tag = 'bundle',
    outputDir = null,
    env = process.env,
    timestampMs = Date.now(),
  } = {},
) {
  const dir = resolveReproDumpDir(outputDir, env);
  mkdirSync(dir, { recursive: true });
  const fileName = `${sanitizeFileSegment(appName)}-${sanitizeFileSegment(scenario)}-${sanitizeFileSegment(tag)}-${timestampMs}.repro.json`;
  const filePath = path.join(dir, fileName);
  writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  return filePath;
}

/**
 * Fetch the live server `/api/rooms/:roomId/bug-bundle` and dump a self-contained
 * `.repro.json` diagnostic file whenever a multi-tab / bad-internet co-op browser
 * scenario fails. Best-effort: never masks the original scenario failures.
 */
export async function dumpCoopReproBundleOnFailure({
  appName,
  scenario = 'coop',
  roomId,
  url,
  failures,
  extraContext = null,
  outputDir = null,
  env = process.env,
  fetchImpl = globalThis.fetch,
  fetchTimeoutMs = 5_000,
} = {}) {
  if (!Array.isArray(failures) || failures.length === 0) {
    return null;
  }

  let origin = null;
  try {
    origin = new URL(url).origin;
  } catch {
    // Keep origin null when scenario URL is unavailable or malformed
  }

  let serverBundle = null;
  let fetchError = null;
  if (origin !== null && typeof roomId === 'string' && roomId.length > 0) {
    try {
      const signal =
        typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
          ? AbortSignal.timeout(fetchTimeoutMs)
          : undefined;
      const res = await fetchImpl(
        `${origin}/api/rooms/${encodeURIComponent(roomId)}/bug-bundle`,
        signal !== undefined ? { signal } : undefined,
      );
      if (res.ok) {
        serverBundle = await res.json();
      } else {
        fetchError = `HTTP ${res.status}`;
      }
    } catch (err) {
      fetchError = err instanceof Error ? err.message : String(err);
    }
  }

  const payload = {
    kind: 'ironstep.browserCoopRepro',
    version: 1,
    dumpedAtIso: new Date().toISOString(),
    appName: String(appName ?? 'ironstep'),
    scenario: String(scenario ?? 'coop'),
    roomId: String(roomId ?? ''),
    failures: [...failures],
    ...(extraContext !== null ? { extraContext } : {}),
    ...(fetchError !== null ? { bugBundleFetchError: fetchError } : {}),
    serverBundle,
  };

  try {
    const filePath = writeReproDumpFile(payload, {
      appName,
      scenario,
      tag: roomId || 'room',
      outputDir,
      env,
    });
    console.error(`[REPRO] Dumped co-op failure repro bundle to ${filePath}`);
    return filePath;
  } catch (err) {
    console.error(
      `[REPRO] Failed to write co-op repro dump: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}
