#!/usr/bin/env node
/**
 * Objective real-browser visual & interaction verification for Pylon Fall.
 *
 * Connects to headless Chrome/Edge over standard Chrome DevTools Protocol (CDP)
 * using only Node built-ins (no extra npm dependencies) and verifies pixel-truth
 * invariants across 6 live WebGPU scenarios (DPR 1.0/1.5/2.0, 1440p + 128x128 &
 * 192x192 maps, 4P multi-tab Co-op/Spectator/Paused Blueprints/Host Reset, and
 * 844x390 @3x landscape mobile touch controls):
 *   1. Zero console errors, uncaught page exceptions, >=400 network responses, or Chrome Audits issues
 *   2. Core visibly centered at viewport center & Spawn Portal beacons rendered on startup across DPRs
 *   3. Wave 1 Calm 5:00 timer + directional forecast HUD, 8-button hotbar, Mute/Shake/Dev toggles & Web Audio peak probe
 *   4. All 3 enemy archetypes visibly rendered on canvas (catches ParticleContainer upload bugs)
 *   5. Left-click places a wall, right-click erases it at the EXACT clicked CSS coordinate, and invalid/power previews match
 *   6. Relay Pylon BFS power-link HUD/pixels, wheel-zoom cursor anchoring, WASD pan & resize
 *   7. Rewind scrubber visually removes placed walls and Branch Here bumps branchId
 *   8. Live turret fire/kills + emerald FX, Core breach -> 7-metric Defeat scorecard, modal Tab focus-trap, Retry Same Seed / New Seed & JSHeapUsedSize stability
 *
 * Usage:
 *   npm run test:browser
 *   node scripts/verify-browser.mjs --url http://localhost:4173/
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

// --- Minimal zero-dependency PNG decoder (8-bit RGB / RGBA) ---

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePng(buffer) {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) {
    if (buffer[i] !== sig[i]) {
      throw new Error('Invalid PNG signature');
    }
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatChunks = [];

  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd > buffer.length) break;

    if (type === 'IHDR') {
      width = buffer.readUInt32BE(dataStart);
      height = buffer.readUInt32BE(dataStart + 4);
      bitDepth = buffer[dataStart + 8];
      colorType = buffer[dataStart + 9];
    } else if (type === 'IDAT') {
      idatChunks.push(buffer.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4; // skip CRC
  }

  if (bitDepth !== 8 || (colorType !== 6 && colorType !== 2)) {
    throw new Error(`Unsupported PNG format: bitDepth=${bitDepth}, colorType=${colorType}`);
  }

  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const raw = inflateSync(Buffer.concat(idatChunks));
  const rgba = new Uint8Array(width * height * 4);
  const prevRow = new Uint8Array(stride);
  const currRow = new Uint8Array(stride);

  let inPos = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[inPos++];
    for (let x = 0; x < stride; x++) {
      const byte = raw[inPos++];
      const a = x >= bpp ? currRow[x - bpp] : 0;
      const b = prevRow[x];
      const c = x >= bpp ? prevRow[x - bpp] : 0;
      let val = byte;
      if (filter === 1) val = (byte + a) & 0xff;
      else if (filter === 2) val = (byte + b) & 0xff;
      else if (filter === 3) val = (byte + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) val = (byte + paethPredictor(a, b, c)) & 0xff;
      else if (filter !== 0) throw new Error(`Unsupported PNG filter: ${filter}`);
      currRow[x] = val;
    }

    const rowOut = y * width * 4;
    for (let px = 0; px < width; px++) {
      const src = px * bpp;
      const dst = rowOut + px * 4;
      rgba[dst] = currRow[src];
      rgba[dst + 1] = currRow[src + 1];
      rgba[dst + 2] = currRow[src + 2];
      rgba[dst + 3] = bpp === 4 ? currRow[src + 3] : 255;
    }
    prevRow.set(currRow);
  }

  return { width, height, rgba };
}

function samplePixel(png, px, py) {
  const cx = Math.max(0, Math.min(png.width - 1, Math.round(px)));
  const cy = Math.max(0, Math.min(png.height - 1, Math.round(py)));
  const idx = (cy * png.width + cx) * 4;
  return {
    r: png.rgba[idx],
    g: png.rgba[idx + 1],
    b: png.rgba[idx + 2],
    a: png.rgba[idx + 3],
  };
}

// Color predicates matching PixiSwarmRenderer theme.ts palette
const isCoreCyan = ({ r, g, b }) => b >= 180 && g >= 130 && r <= 200 && b - r >= 25;
// Full-HP wall fill (#4d7aa6) & bevel (#7eb2e0); excludes bright sky-blue hover outline (#38bdf8, b>=220)
const isWallBlue = ({ r, g, b }) =>
  b >= 115 && b <= 235 && g >= 85 && g <= 190 && r >= 55 && r <= 145 && b - r >= 22;
// Powered Relay Pylon indigo/cyan beacon (#6366f1 / #67e8f9)
const isPylonIndigo = ({ r, g, b }) => b >= 195 && r >= 75 && r <= 235 && b - g >= 20;
// Powered Pulse Turret emerald (#10b981 / #6ee7b7) & pulse bolt FX (#34d399)
const isPulseEmerald = ({ r, g, b }) => g >= 145 && r <= 130 && b >= 90 && g - r >= 45;
// Enemy archetypes sharing the single procedural atlas:
// Swarmer (#f97316 orange), Armored Breaker (#dc2626 crimson), Runner (#d946ef magenta)
const isUnitEmber = ({ r, g, b }) => r >= 185 && g >= 70 && g <= 195 && b <= 75;
const isUnitBreaker = ({ r, g, b }) => r >= 165 && g <= 65 && b <= 75 && r - g >= 105;
const isUnitRunner = ({ r, g, b }) =>
  r >= 155 && b >= 165 && g <= 140 && r - g >= 45 && b - g >= 55;
const isOpenTerrain = ({ r, g, b }) => r <= 36 && g <= 46 && b <= 58;
const isRoughTerrain = ({ r, g, b }) =>
  r >= 20 && r <= 82 && g >= 35 && g <= 112 && b >= 25 && b <= 92 && g > b && g > r;
const isBuildableFloor = (px) => isOpenTerrain(px) || isRoughTerrain(px);
// Spawn Portal pad & idle pulsing ultraviolet/indigo beacon (#4c1d95 / #7c3aed / #8b5cf6 / #a78bfa)
const isPortalViolet = ({ r, g, b }) =>
  b >= 130 && r >= 70 && b - g >= 45 && r - g >= 18;
// Starter Ore Vein amber crystals (#d98a16 / #f5b731)
const isStarterOreAmber = ({ r, g, b }) =>
  r >= 170 && g >= 110 && g <= 220 && b <= 95 && r - b >= 95;
// Live cyan dashed power-link preview (#34d2f7 / #38bdf8) between Core/Pylon and hovered building
const isPowerPreviewCyan = ({ r, g, b }) =>
  b >= 150 && g >= 115 && r <= 135 && b - r >= 45;

function countPixelsNearCss(png, cssX, cssY, cssW, cssH, radiusCssPx, predicate) {
  const scaleX = png.width / cssW;
  const scaleY = png.height / cssH;
  const centerX = Math.round(cssX * scaleX);
  const centerY = Math.round(cssY * scaleY);
  const rx = Math.max(1, Math.round(radiusCssPx * scaleX));
  const ry = Math.max(1, Math.round(radiusCssPx * scaleY));

  let matches = 0;
  let total = 0;
  for (let y = Math.max(0, centerY - ry); y <= Math.min(png.height - 1, centerY + ry); y++) {
    for (let x = Math.max(0, centerX - rx); x <= Math.min(png.width - 1, centerX + rx); x++) {
      total++;
      if (predicate(samplePixel(png, x, y))) {
        matches++;
      }
    }
  }
  return { matches, total, centerRgb: samplePixel(png, centerX, centerY) };
}

function countPixelsInBoxCss(png, x0, y0, x1, y1, cssW, cssH, predicate) {
  const scaleX = png.width / cssW;
  const scaleY = png.height / cssH;
  const px0 = Math.max(0, Math.floor(x0 * scaleX));
  const py0 = Math.max(0, Math.floor(y0 * scaleY));
  const px1 = Math.min(png.width - 1, Math.ceil(x1 * scaleX));
  const py1 = Math.min(png.height - 1, Math.ceil(y1 * scaleY));

  let matches = 0;
  for (let y = py0; y <= py1; y++) {
    for (let x = px0; x <= px1; x++) {
      if (predicate(samplePixel(png, x, y))) {
        matches++;
      }
    }
  }
  return matches;
}

function findOpenTerrainPoint(png, cssW, cssH, candidates, predicate = isOpenTerrain) {
  for (const pt of candidates) {
    const res = countPixelsNearCss(png, pt.x, pt.y, cssW, cssH, 8, predicate);
    if (res.total > 0 && res.matches / res.total >= 0.92) {
      return pt;
    }
  }
  return null;
}

// --- Browser discovery & minimal CDP client ---

function findChromeBinary() {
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

async function getFreePort() {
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

async function waitForHttp(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return res;
    } catch {
      // retry until timeout
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

const DEFAULT_CDP_TIMEOUT_MS = 15000;

class CdpSession {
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

async function startViteServer() {
  const port = await getFreePort();
  const viteBin = path.join(REPO_ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
  const child = spawn(
    process.execPath,
    [viteBin, '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
    {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  const url = `http://127.0.0.1:${port}/`;
  try {
    await waitForHttp(url, 15000);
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

async function startHeadlessChrome() {
  const chromeBin = findChromeBinary();
  const debugPort = await getFreePort();
  const userDataDir = mkdtempSync(path.join(os.tmpdir(), 'pylonfall-cdp-'));

  const child = spawn(
    chromeBin,
    [
      '--headless=new',
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${userDataDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--window-size=1280,720',
      'about:blank',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );

  const cleanupChrome = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => {
        child.once('close', resolve);
        setTimeout(resolve, 3000);
      });
      child.kill();
      await exited;
    }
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

  let pageTarget;
  try {
    const listUrl = `http://127.0.0.1:${debugPort}/json/list`;
    const res = await waitForHttp(listUrl, 15000);
    const targets = await res.json();
    pageTarget = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl) ?? null;
    if (!pageTarget) {
      throw new Error('Failed to locate CDP page target');
    }
  } catch (err) {
    await cleanupChrome();
    throw err;
  }

  return {
    wsUrl: pageTarget.webSocketDebuggerUrl,
    debugPort,
    stop: cleanupChrome,
  };
}

// --- High-level page helpers ---

async function evalJs(cdp, expression) {
  const res = await cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (res.exceptionDetails) {
    const desc =
      res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? 'Eval error';
    throw new Error(desc);
  }
  return res.result?.value;
}

async function waitFrames(cdp, count = 4) {
  await evalJs(
    cdp,
    `(async () => { for (let i = 0; i < ${count}; i++) await new Promise(r => requestAnimationFrame(r)); })()`,
  );
}

async function readHudSafeFrame(cdp, width, height, mapTiles = 80) {
  return await evalJs(
    cdp,
    `(() => {
      const worldPx = ${mapTiles} * 16;
      const topBar = document.querySelector('.pf-top-bar');
      const hotbarDock = document.querySelector('.pf-hotbar-dock');
      const topInset = topBar ? Math.max(0, Math.ceil(topBar.getBoundingClientRect().bottom) + 4) : 0;
      const bottomInset = hotbarDock ? Math.max(0, Math.ceil(${height} - hotbarDock.getBoundingClientRect().top) + 4) : 0;
      const safeH = Math.max(1, ${height} - topInset - bottomInset);
      const fitZoom = Math.max(0.16, Math.min(2.2, Math.min(${width} / worldPx, safeH / worldPx) * 0.96));
      const tileCssPx = 16 * fitZoom;
      const mapHalfPx = (worldPx * 0.5) * fitZoom;
      const coreX = Math.round(${width} * 0.5);
      const coreY = Math.round(topInset + safeH * 0.5);
      const hasCorePlateDom = document.querySelector('.pf-core-plate') !== null;
      return { topInset, bottomInset, safeH, fitZoom, tileCssPx, mapHalfPx, coreX, coreY, hasCorePlateDom };
    })()`,
  );
}

function parseFormattedInt(raw) {
  const cleaned = String(raw ?? '0').replace(/[^0-9-]/g, '');
  return Number.parseInt(cleaned, 10) || 0;
}

async function readHud(cdp) {
  return await evalJs(
    cdp,
    `(() => {
      const parseFmtInt = (raw) => Number.parseInt(String(raw ?? '0').replace(/[^0-9-]/g, ''), 10) || 0;
      const map = {};
      for (const m of document.querySelectorAll('.pf-metric')) {
        const label = m.querySelector('.pf-metric-label')?.textContent?.trim() ?? '';
        const val = m.querySelector('.pf-metric-value')?.textContent?.trim() ?? '';
        map[label] = val;
      }
      const backend = document.querySelector('.pf-backend-pill')?.textContent?.trim() ?? '';
      const statePill = document.querySelector('.pf-state-pill');
      const state = statePill?.textContent?.trim() ?? '';
      const statePillVisible = statePill instanceof HTMLElement ? !statePill.hidden : false;
      const topBar = document.querySelector('.pf-top-bar');
      const matchState = topBar?.getAttribute('data-match-state') ?? '';
      const matchRow = document.querySelector('.pf-match-row');
      const primaryRailVisibleTexts = matchRow
        ? Array.from(matchRow.querySelectorAll('span, button'))
            .filter((el) => {
              if (el.closest('#pf-player-menu')) return false;
              if (el instanceof HTMLElement && el.hidden) return false;
              const r = el.getBoundingClientRect();
              return r.width > 0 && r.height > 0;
            })
            .map((el) => (el.textContent ?? '').trim())
        : [];
      const menuPopover = document.getElementById('pf-player-menu');
      let menuOpen = false;
      if (menuPopover) {
        try {
          menuOpen = menuPopover.matches(':popover-open');
        } catch {
          menuOpen = menuPopover.classList.contains(':popover-open');
        }
      }
      const menuSeed = document.querySelector('.pf-menu-seed')?.textContent?.trim() ?? '';
      const menuButtons = menuPopover
        ? Array.from(menuPopover.querySelectorAll('button')).map((b) => (b.textContent ?? '').trim())
        : [];
      const deckGroups = Array.from(document.querySelectorAll('.pf-hotbar-group-label')).map(
        (el) => (el.textContent ?? '').trim(),
      );
      const blueprintSpecName =
        document.querySelector('.pf-blueprint-name')?.textContent?.trim() ?? '';
      const blueprintSpecText =
        document.querySelector('.pf-blueprint-specs')?.textContent?.trim() ?? '';
      const h1Count = document.querySelectorAll('h1').length;
      const errEl = document.querySelector('.pf-error-banner');
      const errVisible = errEl?.getAttribute('data-visible') === 'true';
      const errText = errVisible ? (errEl?.textContent?.trim() ?? '') : '';
      const waveBadge = document.querySelector('.pf-wave-badge')?.textContent?.trim() ?? '';
      const waveTimer = document.querySelector('.pf-wave-timer')?.textContent?.trim() ?? '';
      const waveCountdownEl = document.querySelector('.pf-wave-countdown');
      const waveForecast = waveCountdownEl?.textContent?.trim() ?? '';
      const waveForecastUrgent = waveCountdownEl?.getAttribute('data-urgent') === 'true';
      const waveForecastUrgency = waveCountdownEl?.getAttribute('data-urgency') ?? '';
      const readyCardEl = document.querySelector('.pf-ready-card');
      const readyCardVisible = readyCardEl?.getAttribute('data-visible') === 'true';
      const readySeedVal = document.getElementById('pf-ready-seed-input')?.value ?? '';
      const timelinePillEl = document.querySelector('button.pf-timeline-pill');
      const timelinePillText = timelinePillEl?.textContent?.trim() ?? '';
      const timelinePanelEl = document.getElementById('pf-timeline-panel');
      const timelineOpen = timelinePanelEl?.getAttribute('data-open') === 'true';
      const timelineBookmarkCount = document.querySelectorAll('.pf-timeline-pin-chip[data-kind="bookmark"]').length;
      const hotbarCardEl = document.querySelector('.pf-hotbar-card');
      const hotbarCardVisible = hotbarCardEl?.getAttribute('data-visible') === 'true';
      const hotbarCardTitle = document.querySelector('.pf-hotbar-card-title')?.textContent?.trim() ?? '';
      const hotbarCardCategory = hotbarCardEl?.getAttribute('data-category') ?? '';
      const controlsTrigger = document.querySelector('button.pf-controls-trigger');
      const controlsAriaControls = controlsTrigger?.getAttribute('aria-controls') ?? '';
      const controlsAriaExpanded = controlsTrigger?.getAttribute('aria-expanded') ?? '';
      const legendEl = document.getElementById('pf-legend-drawer');
      const legendOpen = legendEl?.getAttribute('data-open') === 'true';
      const legendPausePill = document.querySelector('.pf-legend-pause-pill');
      const legendPausePillVisible =
        legendPausePill instanceof HTMLElement ? !legendPausePill.hidden : false;
      const toBox = (el) => {
        if (!(el instanceof HTMLElement)) return null;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return null;
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
      };
      const topBarRect = toBox(topBar);
      const readyCardRect = readyCardVisible ? toBox(readyCardEl) : null;
      const legendRect = legendOpen ? toBox(legendEl) : null;
      const inspectorEl = document.querySelector('.pf-inspector');
      const inspectorVisible = inspectorEl?.getAttribute('data-visible') === 'true';
      const inspectorRect = inspectorVisible ? toBox(inspectorEl) : null;
      const pressedHotbarBtns = Array.from(
        document.querySelectorAll('.pf-hotbar-toolbar button[aria-pressed="true"]'),
      );
      const pressedHotbarCount = pressedHotbarBtns.length;
      const pressedHotbarLabel =
        pressedHotbarBtns[0]?.textContent?.trim() ?? '';
      const placementBadgeEl = document.querySelector('.pf-placement-badge');
      const placementBadgeVisible = placementBadgeEl?.getAttribute('data-visible') === 'true';
      const placementBadgeTone = placementBadgeEl?.getAttribute('data-tone') ?? '';
      const placementBadgeText = placementBadgeEl?.textContent?.trim() ?? '';
      const devDrawer = document.getElementById('pf-dev-drawer');
      const devDrawerOpen = devDrawer?.getAttribute('data-open') === 'true';
      const devDrawerHeight = devDrawer ? Math.round(devDrawer.getBoundingClientRect().height) : 0;
      const hotbarCount = document.querySelectorAll('.pf-hotbar-toolbar button[data-building-id]').length;
      const dialog = document.querySelector('dialog.pf-match-dialog');
      const dialogOpen = dialog instanceof HTMLDialogElement ? dialog.open : false;
      const dialogOutcome = dialog?.getAttribute('data-outcome') ?? '';
      const dialogTitle = document.getElementById('pf-match-title')?.textContent?.trim() ?? '';
      const dialogStats = {};
      if (dialog) {
        for (const stat of dialog.querySelectorAll('.pf-match-stat')) {
          const dt = stat.querySelector('dt')?.textContent?.trim() ?? '';
          const dd = stat.querySelector('dd')?.textContent?.trim() ?? '';
          if (dt) dialogStats[dt] = dd;
        }
      }
      const dialogButtons = dialog
        ? Array.from(dialog.querySelectorAll('.pf-match-actions button')).map(
            (b) => (b.textContent ?? '').trim(),
          )
        : [];
      const activeEl = document.activeElement;
      const activeInDialog =
        dialog instanceof HTMLDialogElement && activeEl !== null ? dialog.contains(activeEl) : false;
      const activeEscapedToPage =
        activeEl !== null &&
        activeEl !== document.body &&
        activeEl !== document.documentElement &&
        !activeInDialog;
      const activeText = activeEl instanceof HTMLElement ? (activeEl.textContent ?? '').trim() : '';
      const activeIsLegendToggle =
        activeEl instanceof HTMLElement && activeEl.classList.contains('pf-legend-toggle');
      const muteBtn = document.querySelector('button.pf-btn-mute');
      const shakeBtn = document.querySelector('button.pf-btn-shake');
      const mutePressed = muteBtn?.getAttribute('aria-pressed') === 'true';
      const shakePressed = shakeBtn?.getAttribute('aria-pressed') === 'true';
      const timelineText = document.querySelector('.pf-timeline-title .pf-metric-value')?.textContent ?? '';
      const seedMatch = /Seed\\s+(\\d+)/.exec(timelineText);
      const devSeed = seedMatch ? seedMatch[1] : '';
      const hasMainLandmark = document.querySelectorAll('main').length === 1;
      const pauseBtn = Array.from(document.querySelectorAll('button')).find(b => {
        const txt = (b.textContent ?? '').trim();
        return txt.startsWith('Pause') || txt.startsWith('Play (') || txt.startsWith('Start (');
      });
      const pauseHasAriaPressed = pauseBtn ? pauseBtn.hasAttribute('aria-pressed') : false;
      const themeColor =
        document.querySelector('meta[name="theme-color"]')?.getAttribute('content') ?? '';
      const brandTranslate =
        document.querySelector('h1.pf-brand')?.getAttribute('translate') ?? '';
      const stageCanvas = document.querySelector('.pf-stage canvas');
      const canvasTabIndex = stageCanvas instanceof HTMLCanvasElement ? stageCanvas.tabIndex : -1;
      const canvasRole = stageCanvas?.getAttribute('role') ?? '';
      const tileLiveEl = document.getElementById('pf-tile-live');
      const tileLiveText = tileLiveEl?.textContent?.trim() ?? '';
      const tileLiveAttr = tileLiveEl?.getAttribute('aria-live') ?? '';
      const inspectorTitleText =
        document.querySelector('.pf-inspector-title')?.textContent?.trim() ?? '';
      const unaffordableHintExists = document.getElementById('pf-unaffordable-hint') !== null;
      const buildBtns = Array.from(
        document.querySelectorAll('.pf-hotbar-toolbar button[data-building-id]'),
      );
      let buildButtonAriaOk = buildBtns.length > 0;
      let unaffordableButtonCount = 0;
      for (const b of buildBtns) {
        const aff = b.getAttribute('data-affordable');
        const desc = b.getAttribute('aria-describedby') ?? '';
        if (aff === 'false') {
          unaffordableButtonCount++;
          if (desc !== 'pf-unaffordable-hint') {
            buildButtonAriaOk = false;
          }
        } else if (desc === 'pf-unaffordable-hint') {
          buildButtonAriaOk = false;
        }
      }
      let minVisibleFontPx = Infinity;
      let minVisibleFontSample = '';
      for (const el of document.querySelectorAll('body *')) {
        if (!(el instanceof HTMLElement)) continue;
        const style = getComputedStyle(el);
        if (
          style.display === 'none' ||
          style.visibility === 'hidden' ||
          style.opacity === '0'
        ) {
          continue;
        }
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        let hasDirectText = false;
        for (const node of el.childNodes) {
          if (node.nodeType === Node.TEXT_NODE && (node.textContent ?? '').trim().length > 0) {
            hasDirectText = true;
            break;
          }
        }
        if (!hasDirectText) continue;
        const fs = Number.parseFloat(style.fontSize);
        if (Number.isFinite(fs) && fs < minVisibleFontPx) {
          minVisibleFontPx = fs;
          minVisibleFontSample = el.tagName + '.' + el.className + ':' + fs + 'px';
        }
      }
      return {
        backend,
        state,
        statePillVisible,
        matchState,
        primaryRailVisibleTexts,
        menuOpen,
        menuSeed,
        menuButtons,
        deckGroups,
        blueprintSpecName,
        blueprintSpecText,
        h1Count,
        tick: parseFmtInt(map['TICK']),
        branch: map['BRANCH'] ?? '',
        units: map['UNITS'] ?? '',
        coreText: map['CORE'] ?? '',
        creditsFull: map['CREDITS'] ?? '',
        credits: parseFmtInt((map['CREDITS'] ?? '0').split(' ')[0]),
        grid: map['GRID'] ?? '',
        walls: parseFmtInt((map['WALLS'] ?? '0').split(' ')[0]),
        kills: parseFmtInt((map['KILLS'] ?? '0').split(' ')[0]),
        fps: parseFmtInt(map['FPS']),
        errorBanner: errText,
        waveBadge,
        waveTimer,
        waveForecast,
        waveForecastUrgent,
        waveForecastUrgency,
        readyCardVisible,
        readyCardRect,
        readySeedVal,
        topBarRect,
        timelinePillText,
        timelineOpen,
        timelineBookmarkCount,
        hotbarCardVisible,
        hotbarCardTitle,
        hotbarCardCategory,
        controlsAriaControls,
        controlsAriaExpanded,
        legendOpen,
        legendPausePillVisible,
        legendRect,
        inspectorVisible,
        inspectorRect,
        inspectorTitleText,
        pressedHotbarCount,
        pressedHotbarLabel,
        placementBadgeVisible,
        placementBadgeTone,
        placementBadgeText,
        devDrawerOpen,
        devDrawerHeight,
        hotbarCount,
        dialogOpen,
        dialogOutcome,
        dialogTitle,
        dialogStats,
        dialogButtons,
        activeInDialog,
        activeEscapedToPage,
        activeText,
        activeIsLegendToggle,
        mutePressed,
        shakePressed,
        devSeed,
        hasMainLandmark,
        pauseHasAriaPressed,
        themeColor,
        brandTranslate,
        canvasTabIndex,
        canvasRole,
        tileLiveText,
        tileLiveAttr,
        unaffordableHintExists,
        buildButtonAriaOk,
        unaffordableButtonCount,
        minVisibleFontPx,
        minVisibleFontSample,
      };
    })()`,
  );
}

async function setMenuPopover(cdp, wantOpen) {
  const hud = await readHud(cdp);
  if (hud.menuOpen !== wantOpen) {
    await clickSelectorTrusted(cdp, 'button.pf-menu-toggle');
    await waitFrames(cdp, 2);
  }
}

async function setDevDrawer(cdp, wantOpen) {
  const hud = await readHud(cdp);
  if (hud.devDrawerOpen !== wantOpen) {
    await setMenuPopover(cdp, true);
    await clickSelectorTrusted(cdp, 'button.pf-dev-toggle');
    await waitFrames(cdp, 2);
    if (!wantOpen) {
      await setMenuPopover(cdp, false);
    }
  }
}

async function setTimelinePanel(cdp, wantOpen) {
  const hud = await readHud(cdp);
  if (hud.timelineOpen !== wantOpen) {
    await clickSelectorTrusted(cdp, 'button.pf-timeline-pill');
    await waitFrames(cdp, 2);
  }
}

async function waitForSimReady(cdp, minTick = 4) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const hud = await readHud(cdp);
    const devReady = !hud.devDrawerOpen || hud.tick >= minTick;
    if (
      hud.backend !== 'INIT' &&
      hud.backend !== '' &&
      hud.credits > 0 &&
      hud.grid !== '' &&
      hud.grid !== '—' &&
      devReady
    ) {
      await waitFrames(cdp, 4);
      return hud;
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error('Timed out waiting for simulation ticks to start');
}

async function waitForDevTick(cdp, minTick) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const hud = await readHud(cdp);
    if (hud.tick >= minTick) {
      return hud;
    }
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error(`Timed out waiting for Dev HUD tick >= ${minTick}`);
}

async function capturePng(cdp) {
  const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
  return decodePng(Buffer.from(data, 'base64'));
}

async function readJsHeapUsedBytes(cdp) {
  try {
    await cdp.send('HeapProfiler.collectGarbage');
  } catch {
    // HeapProfiler may be unavailable; continue with Performance.getMetrics
  }
  const { metrics } = await cdp.send('Performance.getMetrics');
  const entry = (metrics ?? []).find((m) => m.name === 'JSHeapUsedSize');
  return typeof entry?.value === 'number' ? entry.value : 0;
}

async function pressKey(cdp, key, code, windowsVirtualKeyCode) {
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key,
    code,
    windowsVirtualKeyCode,
  });
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key,
    code,
    windowsVirtualKeyCode,
  });
}

async function clickSelectorTrusted(cdp, selector) {
  const rect = await evalJs(
    cdp,
    `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      if (typeof el.scrollIntoView === 'function') {
        el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width * 0.5, y: r.top + r.height * 0.5 };
    })()`,
  );
  if (!rect) {
    throw new Error(`Element "${selector}" not found for trusted click`);
  }
  await mouseClick(cdp, rect.x, rect.y, 'left');
}

async function clickButtonByPrefix(cdp, prefix, scopeSelector = '') {
  const clicked = await evalJs(
    cdp,
    `(() => {
      const root = ${JSON.stringify(scopeSelector)}
        ? document.querySelector(${JSON.stringify(scopeSelector)})
        : document;
      if (!root) return false;
      const btn = Array.from(root.querySelectorAll('button')).find(
        b => (b.textContent ?? '').trim().startsWith(${JSON.stringify(prefix)})
      );
      if (!btn) return false;
      btn.click();
      return true;
    })()`,
  );
  if (!clicked) {
    throw new Error(
      `HUD button starting with "${prefix}" not found${scopeSelector ? ` in "${scopeSelector}"` : ''}`,
    );
  }
}

async function ensurePaused(cdp) {
  const hud = await readHud(cdp);
  if (
    hud.matchState === 'live' ||
    hud.matchState === 'combat' ||
    hud.state === 'LIVE' ||
    hud.state === 'COMBAT'
  ) {
    await clickButtonByPrefix(cdp, 'Pause');
    await waitFrames(cdp, 3);
  }
}

function rectsOverlap(a, b) {
  if (!a || !b) return false;
  return !(a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top);
}

async function stepTicks(cdp, count = 2) {
  const wasOpen = (await readHud(cdp)).devDrawerOpen;
  if (!wasOpen) {
    await setDevDrawer(cdp, true);
  }
  const before = (await readHud(cdp)).tick;
  for (let i = 0; i < count; i++) {
    await clickButtonByPrefix(cdp, 'Step +1');
    const target = before + i + 1;
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const now = (await readHud(cdp)).tick;
      if (now >= target) break;
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  if (!wasOpen) {
    await setDevDrawer(cdp, false);
  }
  await waitFrames(cdp, 3);
}

async function mouseClick(cdp, x, y, button = 'left') {
  const buttons = button === 'right' ? 2 : 1;
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x,
    y,
    button: 'none',
    buttons: 0,
  });
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x,
    y,
    button,
    buttons,
    clickCount: 1,
  });
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x,
    y,
    button,
    buttons: 0,
    clickCount: 1,
  });
}

async function mouseWheelZoom(cdp, x, y, deltaY) {
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x,
    y,
    button: 'none',
    buttons: 0,
  });
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseWheel',
    x,
    y,
    deltaX: 0,
    deltaY,
  });
  await waitFrames(cdp, 4);
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(`ASSERTION FAILED: ${message}`);
  }
}

// --- Scenario Runner ---

async function runScenario(cdp, url, { name, width, height, dpr, testZoomPanRewind, testResize }) {
  const failures = [];
  const check = (cond, msg) => {
    if (!cond) failures.push(msg);
  };

  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: dpr,
    mobile: false,
  });

  await cdp.send('Page.navigate', { url });
  const readyHud = await waitForSimReady(cdp, 0);
  check(
    readyHud.errorBanner === '',
    `Unexpected HUD error banner: ${readyHud.errorBanner}`,
  );
  check(
    readyHud.matchState === 'ready' &&
      readyHud.state === 'READY' &&
      readyHud.statePillVisible &&
      readyHud.readyCardVisible &&
      readyHud.waveTimer.startsWith('0:00'),
    `Expected solo boot in READY gate at 0:00 (matchState="${readyHud.matchState}", state="${readyHud.state}", pillVis=${readyHud.statePillVisible}, cardVis=${readyHud.readyCardVisible}, timer="${readyHud.waveTimer}")`,
  );

  // 1. Verify Core is visibly centered at HUD-safe playable midpoint & HTML .pf-core-plate is removed
  const safeFrame = await readHudSafeFrame(cdp, width, height);
  check(
    !safeFrame.hasCorePlateDom,
    'Expected legacy HTML .pf-core-plate removed in favor of canvas vector Core HP rim bar',
  );
  const startPng = await capturePng(cdp);
  const coreCenter = countPixelsNearCss(
    startPng,
    safeFrame.coreX,
    safeFrame.coreY,
    width,
    height,
    6,
    isCoreCyan,
  );
  check(
    coreCenter.matches >= 4,
    `Core not centered at HUD-safe (${safeFrame.coreX}, ${safeFrame.coreY}) [dpr=${dpr}]: matched ${coreCenter.matches} cyan px (center rgb=${JSON.stringify(coreCenter.centerRgb)})`,
  );

  // 1b. Verify all 4 Spawn Portal rift beacons & starter ore are unobstructed inside the HUD-safe rect
  const portalBeaconPx = countPixelsInBoxCss(
    startPng,
    24,
    safeFrame.topInset,
    width - 24,
    height - safeFrame.bottomInset,
    width,
    height,
    isPortalViolet,
  );
  check(
    portalBeaconPx >= 24,
    `Expected >=24 visible Spawn Portal violet beacon pixels on startup [dpr=${dpr}], found ${portalBeaconPx}`,
  );
  const mapLeft = Math.max(0, Math.floor(safeFrame.coreX - safeFrame.mapHalfPx));
  const mapRight = Math.min(width, Math.ceil(safeFrame.coreX + safeFrame.mapHalfPx));
  const northPortalPx = countPixelsInBoxCss(
    startPng,
    mapLeft,
    safeFrame.topInset,
    mapRight,
    Math.round(safeFrame.coreY - safeFrame.mapHalfPx * 0.55),
    width,
    height,
    isPortalViolet,
  );
  const southPortalPx = countPixelsInBoxCss(
    startPng,
    mapLeft,
    Math.round(safeFrame.coreY + safeFrame.mapHalfPx * 0.55),
    mapRight,
    height - safeFrame.bottomInset,
    width,
    height,
    isPortalViolet,
  );
  const westPortalPx = countPixelsInBoxCss(
    startPng,
    mapLeft,
    safeFrame.topInset,
    Math.round(safeFrame.coreX - safeFrame.mapHalfPx * 0.55),
    height - safeFrame.bottomInset,
    width,
    height,
    isPortalViolet,
  );
  const eastPortalPx = countPixelsInBoxCss(
    startPng,
    Math.round(safeFrame.coreX + safeFrame.mapHalfPx * 0.55),
    safeFrame.topInset,
    mapRight,
    height - safeFrame.bottomInset,
    width,
    height,
    isPortalViolet,
  );
  check(
    northPortalPx >= 6 && southPortalPx >= 6 && westPortalPx >= 6 && eastPortalPx >= 6,
    `Expected all 4 Spawn Portals unobstructed in HUD-safe rect (${width}x${height}, top=${safeFrame.topInset}, bottom=${safeFrame.bottomInset}), got N=${northPortalPx} E=${eastPortalPx} S=${southPortalPx} W=${westPortalPx}`,
  );
  const starterOreRadiusPx = Math.round(12 * safeFrame.tileCssPx);
  const starterOrePx = countPixelsInBoxCss(
    startPng,
    safeFrame.coreX - starterOreRadiusPx,
    Math.max(safeFrame.topInset, safeFrame.coreY - starterOreRadiusPx),
    safeFrame.coreX + starterOreRadiusPx,
    Math.min(height - safeFrame.bottomInset, safeFrame.coreY + starterOreRadiusPx),
    width,
    height,
    isStarterOreAmber,
  );
  check(
    starterOrePx >= 8,
    `Expected visible starter Ore Vein amber pixels near Core [dpr=${dpr}], found ${starterOrePx}`,
  );

  // Click Start Wave Timer (Space) -> transitions READY -> LIVE & unlocks Web Audio
  await clickSelectorTrusted(cdp, 'button.pf-ready-start-btn');
  const startLiveDeadline = Date.now() + 5000;
  while (Date.now() < startLiveDeadline) {
    const livePoll = await readHud(cdp);
    if (livePoll.matchState === 'live' && !livePoll.readyCardVisible) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  await waitFrames(cdp, 3);
  const initialHud = await readHud(cdp);
  check(
    initialHud.waveBadge.includes('WAVE 1/5') && initialHud.waveBadge.includes('CALM'),
    `Expected Wave 1/5 Calm badge on startup, got "${initialHud.waveBadge}"`,
  );
  check(
    initialHud.waveTimer.includes('/ 5:00'),
    `Expected 5:00 match timer in HUD, got "${initialHud.waveTimer}"`,
  );
  check(
    initialHud.waveForecast.includes('IN ') &&
      initialHud.waveForecast.includes('NORTH') &&
      initialHud.waveForecast.includes('32 Swarmers'),
    `Expected directional Wave 1 forecast HUD ("IN ... · NORTH · 32 Swarmers"), got "${initialHud.waveForecast}"`,
  );
  check(
    initialHud.hotbarCount === 8,
    `Expected 8 buildable buttons in hotbar, found ${initialHud.hotbarCount}`,
  );
  check(
    !initialHud.devDrawerOpen && initialHud.devDrawerHeight === 0,
    `Expected Dev telemetry drawer collapsed by default (open=${initialHud.devDrawerOpen}, h=${initialHud.devDrawerHeight})`,
  );
  check(
    !initialHud.dialogOpen,
    'Expected Victory/Defeat modal dialog closed during active match',
  );
  check(
    initialHud.hasMainLandmark,
    'Expected exactly one <main> landmark in document',
  );
  check(
    initialHud.h1Count === 1,
    `Expected exactly one <h1> heading in document, found ${initialHud.h1Count}`,
  );
  check(
    initialHud.grid === 'Ready',
    `Expected idle GRID metric to read "Ready", got "${initialHud.grid}"`,
  );
  check(
    !initialHud.statePillVisible && initialHud.matchState === 'live',
    `Expected LIVE state pill stripped from primary rail while live (visible=${initialHud.statePillVisible}, matchState="${initialHud.matchState}")`,
  );
  const forbiddenPrimaryTokens = ['WebGPU', 'WebGL2', 'LIVE', 'UNITS', 'Shake', 'Dev'];
  const leakedPrimary = initialHud.primaryRailVisibleTexts.filter((t) =>
    forbiddenPrimaryTokens.some((tok) => t === tok || t.startsWith(`${tok} `)),
  );
  check(
    leakedPrimary.length === 0,
    `Expected WebGPU/LIVE/UNITS/Shake/Dev stripped from primary top rail, found ${JSON.stringify(leakedPrimary)}`,
  );
  check(
    JSON.stringify(initialHud.deckGroups) === JSON.stringify(['INFRA', 'TURRETS', 'TOOLS']),
    `Expected Build Deck group headers ["INFRA","TURRETS","TOOLS"], got ${JSON.stringify(initialHud.deckGroups)}`,
  );
  check(
    initialHud.blueprintSpecName === '1: Wall' && initialHud.blueprintSpecText.includes('HP'),
    `Expected Selected Blueprint Spec Strip initialized to "1: Wall", got name="${initialHud.blueprintSpecName}" specs="${initialHud.blueprintSpecText}"`,
  );
  check(
    !initialHud.pauseHasAriaPressed,
    'Expected dynamic Pause/Play button not to combine changing label with aria-pressed',
  );
  check(
    !initialHud.mutePressed && initialHud.shakePressed,
    `Expected default Mute=false & Shake=true toggles on startup, got mute=${initialHud.mutePressed} shake=${initialHud.shakePressed}`,
  );
  check(
    initialHud.themeColor.toLowerCase() === '#0a0d12' && initialHud.brandTranslate === 'no',
    `Expected <meta name="theme-color" content="#0a0d12"> and translate="no" on brand, got theme="${initialHud.themeColor}" translate="${initialHud.brandTranslate}"`,
  );
  check(
    initialHud.canvasTabIndex === 0 && initialHud.canvasRole === 'application',
    `Expected focusable canvas (tabIndex=0, role="application"), got tabIndex=${initialHud.canvasTabIndex} role="${initialHud.canvasRole}"`,
  );
  check(
    initialHud.unaffordableHintExists && initialHud.buildButtonAriaOk,
    `Expected ARIA affordability wiring on build buttons (hintExists=${initialHud.unaffordableHintExists}, ariaOk=${initialHud.buildButtonAriaOk})`,
  );
  check(
    initialHud.minVisibleFontPx >= 11.99,
    `Expected live-DOM text floor >=12px, found ${initialHud.minVisibleFontPx}px (${initialHud.minVisibleFontSample})`,
  );
  const expectedCoreText = await evalJs(
    cdp,
    `(() => { const fmt = new Intl.NumberFormat(); return fmt.format(5000) + '/' + fmt.format(5000); })()`,
  );
  check(
    initialHud.coreText === expectedCoreText,
    `Expected Intl.NumberFormat formatted CORE counter ("${expectedCoreText}"), got "${initialHud.coreText}"`,
  );

  // 1c. Verify live Player Menu popover (decoupled from Dev Drawer), Shake toggle & Web Audio digital signal probe
  await setMenuPopover(cdp, true);
  const menuOpenHud = await readHud(cdp);
  check(
    menuOpenHud.menuOpen &&
      !menuOpenHud.devDrawerOpen &&
      /^Seed\s+\d+$/.test(menuOpenHud.menuSeed) &&
      menuOpenHud.menuButtons.includes('Retry Seed') &&
      menuOpenHud.menuButtons.includes('New Seed'),
    `Expected live Player Menu popover open & populated while Dev Drawer closed (open=${menuOpenHud.menuOpen}, devOpen=${menuOpenHud.devDrawerOpen}, seed="${menuOpenHud.menuSeed}", btns=${JSON.stringify(menuOpenHud.menuButtons)})`,
  );
  await clickSelectorTrusted(cdp, 'button.pf-btn-shake');
  await waitFrames(cdp, 2);
  const shakeOffHud = await readHud(cdp);
  check(
    !shakeOffHud.shakePressed,
    'Expected Shake button aria-pressed="false" after clicking Shake toggle in Menu',
  );
  await clickSelectorTrusted(cdp, 'button.pf-btn-shake');
  await waitFrames(cdp, 2);
  const shakeOnHud = await readHud(cdp);
  check(
    shakeOnHud.shakePressed,
    'Expected Shake button aria-pressed="true" after re-enabling Shake toggle in Menu',
  );
  await setMenuPopover(cdp, false);

  // Probe digital audio signal after real user gesture (clicking Shake above unlocked AudioContext)
  const audioProbe = await evalJs(
    cdp,
    `(async () => {
      const probe = window.__pfAudioProbe;
      if (!probe) return { available: false };
      const triggered1 = probe.triggerProbeCue();
      await new Promise(r => setTimeout(r, 45));
      let peakUnmuted = 0;
      for (let i = 0; i < 6; i++) {
        peakUnmuted = Math.max(peakUnmuted, probe.samplePeak());
        await new Promise(r => setTimeout(r, 12));
      }
      return {
        available: true,
        state: probe.getState(),
        triggered1,
        peakUnmuted,
      };
    })()`,
  );
  check(
    audioProbe.available && audioProbe.state === 'running',
    `Expected Web Audio AudioContext running after user gesture [dpr=${dpr}], got ${JSON.stringify(audioProbe)}`,
  );
  check(
    audioProbe.triggered1 && audioProbe.peakUnmuted > 0.001,
    `Expected unmuted Web Audio digital signal peak > 0.001 [dpr=${dpr}], got ${JSON.stringify(audioProbe)}`,
  );

  // Press M hotkey to mute -> aria-pressed="true", localStorage persisted, digital peak === 0
  await pressKey(cdp, 'm', 'KeyM', 77);
  await waitFrames(cdp, 2);
  const mutedHud = await readHud(cdp);
  const mutedCheck = await evalJs(
    cdp,
    `(async () => {
      await new Promise(r => setTimeout(r, 110));
      const probe = window.__pfAudioProbe;
      const blocked = probe ? probe.triggerProbeCue() : false;
      const peakMuted = probe ? probe.samplePeak() : -1;
      const stored = window.localStorage.getItem('pylonfall.audio.muted');
      return { blocked, peakMuted, stored };
    })()`,
  );
  check(
    mutedHud.mutePressed && mutedCheck.stored === '1',
    `Expected M hotkey to set Mute aria-pressed="true" and persist localStorage="1", got pressed=${mutedHud.mutePressed} stored="${mutedCheck.stored}"`,
  );
  check(
    !mutedCheck.blocked && mutedCheck.peakMuted <= 0.0005,
    `Expected muted Web Audio digital silence (<=0.0005) [dpr=${dpr}], got ${JSON.stringify(mutedCheck)}`,
  );

  // Unmute via Mute button -> aria-pressed="false" and signal restores > 0.001
  await clickButtonByPrefix(cdp, 'Mute');
  await waitFrames(cdp, 2);
  const unmutedCheck = await evalJs(
    cdp,
    `(async () => {
      await new Promise(r => setTimeout(r, 40));
      const probe = window.__pfAudioProbe;
      const triggered2 = probe ? probe.triggerProbeCue() : false;
      await new Promise(r => setTimeout(r, 35));
      let peakRestored = 0;
      for (let i = 0; i < 6; i++) {
        peakRestored = Math.max(peakRestored, probe ? probe.samplePeak() : 0);
        await new Promise(r => setTimeout(r, 12));
      }
      return { triggered2, peakRestored };
    })()`,
  );
  const unmutedHud = await readHud(cdp);
  check(
    !unmutedHud.mutePressed && unmutedCheck.triggered2 && unmutedCheck.peakRestored > 0.001,
    `Expected unmuting via Mute button to restore audio peak > 0.001 [dpr=${dpr}], got pressed=${unmutedHud.mutePressed} check=${JSON.stringify(unmutedCheck)}`,
  );

  await setDevDrawer(cdp, true);
  const devOpenHud = await waitForDevTick(cdp, 6);
  check(
    devOpenHud.devDrawerOpen && devOpenHud.devDrawerHeight > 40 && !devOpenHud.menuOpen,
    `Expected Dev telemetry drawer visible after clicking Dev toggle in Menu (open=${devOpenHud.devDrawerOpen}, h=${devOpenHud.devDrawerHeight}, menuOpen=${devOpenHud.menuOpen})`,
  );
  await setDevDrawer(cdp, false);
  const devClosedHud = await readHud(cdp);
  check(
    !devClosedHud.devDrawerOpen && devClosedHud.devDrawerHeight === 0,
    `Expected Dev telemetry drawer collapsed after second Dev toggle (open=${devClosedHud.devDrawerOpen}, h=${devClosedHud.devDrawerHeight})`,
  );

  // 1d. Verify non-colliding Field Guide (zero Legend/Inspector overlap, solo auto-pause, focus restore) & Esc brush disarm
  await clickSelectorTrusted(cdp, 'button.pf-legend-toggle');
  await waitFrames(cdp, 2);
  // Hover Core while Field Guide is open so both Legend & Hover Inspector are visibly rendered simultaneously
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: safeFrame.coreX,
    y: safeFrame.coreY,
    button: 'none',
    buttons: 0,
  });
  await waitFrames(cdp, 3);
  const legendOpenHud = await readHud(cdp);
  check(
    legendOpenHud.legendOpen &&
      legendOpenHud.matchState === 'paused' &&
      legendOpenHud.legendPausePillVisible,
    `Expected Field Guide to open and auto-pause solo LIVE match (open=${legendOpenHud.legendOpen}, matchState="${legendOpenHud.matchState}", pausePill=${legendOpenHud.legendPausePillVisible})`,
  );
  check(
    legendOpenHud.inspectorVisible &&
      legendOpenHud.legendRect !== null &&
      legendOpenHud.inspectorRect !== null &&
      !rectsOverlap(legendOpenHud.legendRect, legendOpenHud.inspectorRect),
    `Expected zero Field Guide / Hover Inspector overlap (legend=${JSON.stringify(legendOpenHud.legendRect)}, inspector=${JSON.stringify(legendOpenHud.inspectorRect)})`,
  );
  await pressKey(cdp, 'Escape', 'Escape', 27);
  const legendResumeDeadline = Date.now() + 1500;
  let legendClosedHud = await readHud(cdp);
  while (Date.now() < legendResumeDeadline) {
    if (!legendClosedHud.legendOpen && legendClosedHud.matchState === 'live') {
      break;
    }
    await new Promise((r) => setTimeout(r, 30));
    legendClosedHud = await readHud(cdp);
  }
  await waitFrames(cdp, 2);
  legendClosedHud = await readHud(cdp);
  check(
    !legendClosedHud.legendOpen &&
      legendClosedHud.matchState === 'live' &&
      legendClosedHud.activeIsLegendToggle,
    `Expected Esc to close Field Guide, auto-resume LIVE, and restore focus to Legend trigger (open=${legendClosedHud.legendOpen}, matchState="${legendClosedHud.matchState}", restoredFocus=${legendClosedHud.activeIsLegendToggle})`,
  );

  // Esc with no overlays open disarms active build brush to neutral 'inspect'
  await pressKey(cdp, 'Escape', 'Escape', 27);
  await waitFrames(cdp, 2);
  const disarmedHud = await readHud(cdp);
  check(
    disarmedHud.pressedHotbarCount === 0 && disarmedHud.blueprintSpecName === 'Inspect Mode',
    `Expected Esc with no overlays open to disarm brush to Inspect Mode (pressed=${disarmedHud.pressedHotbarCount}, spec="${disarmedHud.blueprintSpecName}")`,
  );
  await clickButtonByPrefix(cdp, '1: Wall');
  await waitFrames(cdp, 2);

  // 2. Spawn a mixed 1k sandbox wave (polling UNITS in Dev Drawer) and verify COMBAT pill + all 3 enemy archetypes
  await setDevDrawer(cdp, true);
  await clickButtonByPrefix(cdp, '+1k', '#pf-dev-drawer');
  const spawnWaitDeadline = Date.now() + 5000;
  while (Date.now() < spawnWaitDeadline) {
    const h = await readHud(cdp);
    const activeCount = parseFormattedInt((h.units ?? '0').split('/')[0]);
    if (activeCount >= 500) break;
    await new Promise((r) => setTimeout(r, 60));
  }
  await setDevDrawer(cdp, false);
  await waitFrames(cdp, 4);
  const combatSpawnHud = await readHud(cdp);
  check(
    combatSpawnHud.matchState === 'combat' &&
      combatSpawnHud.state === 'COMBAT' &&
      combatSpawnHud.statePillVisible,
    `Expected live COMBAT status pill while enemies are active (matchState="${combatSpawnHud.matchState}", state="${combatSpawnHud.state}", pillVis=${combatSpawnHud.statePillVisible})`,
  );
  const swarmPng = await capturePng(cdp);
  const unitPx = countPixelsInBoxCss(
    swarmPng,
    40,
    110,
    width - 40,
    height - 120,
    width,
    height,
    isUnitEmber,
  );
  const breakerPx = countPixelsInBoxCss(
    swarmPng,
    40,
    110,
    width - 40,
    height - 120,
    width,
    height,
    isUnitBreaker,
  );
  const runnerPx = countPixelsInBoxCss(
    swarmPng,
    40,
    110,
    width - 40,
    height - 120,
    width,
    height,
    isUnitRunner,
  );
  check(
    unitPx >= 100,
    `Expected >=100 visible Swarmer (ember) pixels on canvas [dpr=${dpr}], found ${unitPx}`,
  );
  check(
    breakerPx >= 20,
    `Expected >=20 visible Breaker (crimson) pixels on canvas [dpr=${dpr}], found ${breakerPx}`,
  );
  check(
    runnerPx >= 20,
    `Expected >=20 visible Runner (magenta) pixels on canvas [dpr=${dpr}], found ${runnerPx}`,
  );

  // 2b. Verify live passive credits tick up while LIVE without any building edit
  const creditsBeforeLive = initialHud.credits;
  const liveDeadline = Date.now() + 6000;
  let afterLiveHud = initialHud;
  while (Date.now() < liveDeadline) {
    afterLiveHud = await readHud(cdp);
    if (afterLiveHud.credits > creditsBeforeLive) break;
    await new Promise((r) => setTimeout(r, 80));
  }
  check(
    afterLiveHud.credits > creditsBeforeLive,
    `Expected live passive CREDITS to increase while LIVE, stayed at ${creditsBeforeLive}->${afterLiveHud.credits}`,
  );

  // Pause so units don't cover or attack placed walls
  await ensurePaused(cdp);
  const pausedPng = await capturePng(cdp);

  // 3. Pick a clean open terrain coordinate near HUD-safe Core Plaza and verify click-to-wall pixel alignment
  const tilePx = safeFrame.tileCssPx;
  const openCandidates = [
    { x: Math.round(safeFrame.coreX + 5.5 * tilePx), y: safeFrame.coreY },
    { x: Math.round(safeFrame.coreX - 5.5 * tilePx), y: safeFrame.coreY },
    { x: Math.round(safeFrame.coreX + 4 * tilePx), y: safeFrame.coreY },
    { x: Math.round(safeFrame.coreX - 4 * tilePx), y: safeFrame.coreY },
    { x: Math.round(safeFrame.coreX + 4.5 * tilePx), y: Math.round(safeFrame.coreY + 3.5 * tilePx) },
    { x: Math.round(safeFrame.coreX - 4.5 * tilePx), y: Math.round(safeFrame.coreY - 3.5 * tilePx) },
    { x: Math.round(safeFrame.coreX), y: Math.round(safeFrame.coreY + 5 * tilePx) },
  ];
  const target = findOpenTerrainPoint(pausedPng, width, height, openCandidates);
  assert(target !== null, `Could not find open dark terrain point in scenario "${name}"`);

  await setDevDrawer(cdp, true);
  const wallsBefore = (await readHud(cdp)).walls;
  await setDevDrawer(cdp, false);
  await mouseClick(cdp, target.x, target.y, 'left');
  await stepTicks(cdp, 2);

  await setDevDrawer(cdp, true);
  const afterPlaceHud = await readHud(cdp);
  await setDevDrawer(cdp, false);
  const afterPlacePng = await capturePng(cdp);
  const placedHere = countPixelsNearCss(
    afterPlacePng,
    target.x,
    target.y,
    width,
    height,
    4,
    isWallBlue,
  );
  check(
    afterPlaceHud.walls === wallsBefore + 1,
    `Expected WALLS to increment from ${wallsBefore} to ${wallsBefore + 1}, got ${afterPlaceHud.walls}`,
  );
  check(
    placedHere.matches >= 4,
    `Wall pixel missing at clicked point (${target.x}, ${target.y}) [dpr=${dpr}]: matched ${placedHere.matches} wall-blue px (center rgb=${JSON.stringify(placedHere.centerRgb)})`,
  );

  // 4. Right-click at the EXACT same coordinate to erase the wall
  await mouseClick(cdp, target.x, target.y, 'right');
  // Move cursor away so hover outline doesn't sit on the erased cell
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: 16,
    y: 16,
    button: 'none',
    buttons: 0,
  });
  await stepTicks(cdp, 2);
  const afterErasePng = await capturePng(cdp);
  const erasedHere = countPixelsNearCss(
    afterErasePng,
    target.x,
    target.y,
    width,
    height,
    3,
    isWallBlue,
  );
  check(
    erasedHere.matches === 0,
    `Expected wall erased at (${target.x}, ${target.y}) [dpr=${dpr}], still found ${erasedHere.matches} wall-blue px`,
  );

  // 4b. Pre-click placement clarity: click-gated "Tile Occupied", passive "Needs Ore Vein",
  //     live cyan power-link preview + amber unpowered warning
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: safeFrame.coreX,
    y: safeFrame.coreY,
    button: 'none',
    buttons: 0,
  });
  await waitFrames(cdp, 3);
  const occupiedHoverHud = await readHud(cdp);
  check(
    !occupiedHoverHud.placementBadgeVisible,
    `Expected passive hover over Core to suppress "Tile Occupied" badge [dpr=${dpr}], got visible=${occupiedHoverHud.placementBadgeVisible} text="${occupiedHoverHud.placementBadgeText}"`,
  );
  await mouseClick(cdp, safeFrame.coreX, safeFrame.coreY, 'left');
  await waitFrames(cdp, 3);
  const occupiedClickHud = await readHud(cdp);
  check(
    occupiedClickHud.placementBadgeVisible &&
      occupiedClickHud.placementBadgeTone === 'error' &&
      occupiedClickHud.placementBadgeText === 'Tile Occupied',
    `Expected clicking occupied Core to pulse "Tile Occupied" badge [dpr=${dpr}], got visible=${occupiedClickHud.placementBadgeVisible} tone="${occupiedClickHud.placementBadgeTone}" text="${occupiedClickHud.placementBadgeText}"`,
  );

  await clickButtonByPrefix(cdp, '3: Extractor');
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: target.x,
    y: target.y,
    button: 'none',
    buttons: 0,
  });
  await waitFrames(cdp, 3);
  const invalidHoverHud = await readHud(cdp);
  check(
    invalidHoverHud.placementBadgeVisible &&
      invalidHoverHud.placementBadgeTone === 'error' &&
      invalidHoverHud.placementBadgeText === 'Needs Ore Vein',
    `Expected invalid-placement badge "Needs Ore Vein" when hovering Extractor on open ground [dpr=${dpr}], got visible=${invalidHoverHud.placementBadgeVisible} tone="${invalidHoverHud.placementBadgeTone}" text="${invalidHoverHud.placementBadgeText}"`,
  );

  // Hover a Pulse Turret inside Core 12-tile relay range (~5.5 tiles from Core) -> live cyan dashed power-link preview
  const poweredTarget = findOpenTerrainPoint(afterErasePng, width, height, [
    { x: Math.round(safeFrame.coreX + 5.5 * tilePx), y: safeFrame.coreY },
    { x: Math.round(safeFrame.coreX - 5.5 * tilePx), y: safeFrame.coreY },
    { x: safeFrame.coreX, y: Math.round(safeFrame.coreY + 5.5 * tilePx) },
    { x: safeFrame.coreX, y: Math.round(safeFrame.coreY - 5.5 * tilePx) },
    { x: Math.round(safeFrame.coreX + 4.5 * tilePx), y: Math.round(safeFrame.coreY + 3.5 * tilePx) },
    { x: Math.round(safeFrame.coreX - 4.5 * tilePx), y: Math.round(safeFrame.coreY - 3.5 * tilePx) },
  ]);
  assert(
    poweredTarget !== null,
    `Could not find open tile inside Core relay range for power-link preview check [dpr=${dpr}]`,
  );
  await clickButtonByPrefix(cdp, '4: Pulse');
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: poweredTarget.x,
    y: poweredTarget.y,
    button: 'none',
    buttons: 0,
  });
  await waitFrames(cdp, 3);
  const validPowerHoverHud = await readHud(cdp);
  check(
    validPowerHoverHud.blueprintSpecName === '4: Pulse' &&
      validPowerHoverHud.blueprintSpecText.includes('DMG'),
    `Expected Selected Blueprint Spec Strip to update to "4: Pulse" turret specs, got name="${validPowerHoverHud.blueprintSpecName}" specs="${validPowerHoverHud.blueprintSpecText}"`,
  );
  const previewPng = await capturePng(cdp);
  const midLinkX = Math.round((safeFrame.coreX + poweredTarget.x) * 0.5);
  const midLinkY = Math.round((safeFrame.coreY + poweredTarget.y) * 0.5);
  const previewLinkPx = countPixelsNearCss(
    previewPng,
    midLinkX,
    midLinkY,
    width,
    height,
    10,
    isPowerPreviewCyan,
  );
  check(
    !validPowerHoverHud.placementBadgeVisible,
    `Expected no warning badge when hovering powered Pulse Turret inside Core range, got "${validPowerHoverHud.placementBadgeText}"`,
  );
  check(
    previewLinkPx.matches >= 4,
    `Expected live cyan power-link preview pixels midway between Core and (${poweredTarget.x}, ${poweredTarget.y}) [dpr=${dpr}], matched ${previewLinkPx.matches}`,
  );

  // Hover Pulse Turret outside Core 12-tile relay range on a buildable canyon tile -> amber unpowered warning badge
  const farCandidates = [];
  for (const dxTiles of [19, 22, -19, -22]) {
    for (const dyTiles of [0, -2.5, 2.5, -5, 5, -7.5, 7.5]) {
      farCandidates.push({
        x: Math.max(40, Math.min(width - 40, Math.round(safeFrame.coreX + dxTiles * tilePx))),
        y: Math.max(
          safeFrame.topInset + 12,
          Math.min(height - safeFrame.bottomInset - 12, Math.round(safeFrame.coreY + dyTiles * tilePx)),
        ),
      });
    }
  }
  const farBuildable = findOpenTerrainPoint(
    afterErasePng,
    width,
    height,
    farCandidates,
    isBuildableFloor,
  );
  assert(
    farBuildable !== null,
    `Expected buildable terrain outside Core power range [dpr=${dpr}]`,
  );
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: farBuildable.x,
    y: farBuildable.y,
    button: 'none',
    buttons: 0,
  });
  await waitFrames(cdp, 3);
  const unpoweredHoverHud = await readHud(cdp);
  check(
    unpoweredHoverHud.placementBadgeVisible &&
      unpoweredHoverHud.placementBadgeTone === 'warn' &&
      unpoweredHoverHud.placementBadgeText.includes('Out of Power Range'),
    `Expected amber unpowered warning badge when hovering Pulse outside Core range [dpr=${dpr}], got visible=${unpoweredHoverHud.placementBadgeVisible} tone="${unpoweredHoverHud.placementBadgeTone}" text="${unpoweredHoverHud.placementBadgeText}"`,
  );

  // Clear hover cursor & return to Wall tool cleanly for downstream checks
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: 16,
    y: 16,
    button: 'none',
    buttons: 0,
  });
  await clickButtonByPrefix(cdp, '1: Wall');
  await waitFrames(cdp, 2);

  // 4c. Keyboard canvas reticle: focusable canvas, Arrow steps without panning,
  //     WASD pan suppresses refreshHoverFromLastPointer, Enter places, Delete erases, aria-live="polite"
  // Keep Dev Drawer open during stepTicks so trusted menu clicks don't blur the focused canvas mid-check.
  await setDevDrawer(cdp, true);
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: 16,
    y: 16,
    button: 'none',
    buttons: 0,
  });
  await evalJs(
    cdp,
    `(() => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      const c = document.querySelector('.pf-stage canvas');
      if (c instanceof HTMLCanvasElement) c.focus();
    })()`,
  );
  await waitFrames(cdp, 3);
  const kbdFocusHud = await readHud(cdp);
  check(
    kbdFocusHud.tileLiveAttr === 'polite' && kbdFocusHud.tileLiveText.includes('Core HQ'),
    `Expected canvas focus to announce Core HQ via aria-live="polite", got live="${kbdFocusHud.tileLiveAttr}" text="${kbdFocusHud.tileLiveText}"`,
  );
  for (let step = 0; step < 4; step++) {
    await pressKey(cdp, 'ArrowRight', 'ArrowRight', 39);
  }
  await waitFrames(cdp, 3);
  const kbdStepHud = await readHud(cdp);
  const kbdStepPng = await capturePng(cdp);
  const coreAfterArrow = countPixelsNearCss(
    kbdStepPng,
    safeFrame.coreX,
    safeFrame.coreY,
    width,
    height,
    6,
    isCoreCyan,
  );
  check(
    kbdStepHud.tileLiveText.includes('tile 44, 40'),
    `Expected 4x ArrowRight to step keyboard reticle to tile 44, 40, got "${kbdStepHud.tileLiveText}"`,
  );
  check(
    coreAfterArrow.matches >= 4,
    `Expected ArrowRight on focused canvas NOT to pan camera (Core cyan px at center=${coreAfterArrow.matches})`,
  );
  // WASD pan while keyboard reticle is active must keep refreshHoverFromLastPointer suppressed
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    code: 'KeyD',
    key: 'd',
  });
  await new Promise((r) => setTimeout(r, 120));
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    code: 'KeyD',
    key: 'd',
  });
  await waitFrames(cdp, 3);
  const kbdAfterWasdHud = await readHud(cdp);
  check(
    kbdAfterWasdHud.tileLiveText.includes('tile 44, 40'),
    `Expected WASD pan to suppress refreshHoverFromLastPointer and keep reticle at tile 44, 40, got "${kbdAfterWasdHud.tileLiveText}"`,
  );
  await pressKey(cdp, 'c', 'KeyC', 67);
  await waitFrames(cdp, 3);
  await pressKey(cdp, 'Enter', 'Enter', 13);
  await stepTicks(cdp, 2);
  const kbdPlacedHud = await readHud(cdp);
  check(
    kbdPlacedHud.tileLiveText.includes('Wall') && kbdPlacedHud.tileLiveText.includes('tile 44, 40'),
    `Expected Enter at keyboard reticle to place Wall at tile 44, 40, got "${kbdPlacedHud.tileLiveText}"`,
  );
  await pressKey(cdp, 'Delete', 'Delete', 46);
  await stepTicks(cdp, 2);
  const kbdErasedHud = await readHud(cdp);
  check(
    !kbdErasedHud.tileLiveText.includes('Wall') && kbdErasedHud.tileLiveText.includes('tile 44, 40'),
    `Expected Delete at keyboard reticle to erase Wall at tile 44, 40, got "${kbdErasedHud.tileLiveText}"`,
  );
  await setDevDrawer(cdp, false);
  // Real pointermove restores pointer hover cleanly
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: safeFrame.coreX,
    y: safeFrame.coreY,
    button: 'none',
    buttons: 0,
  });
  await waitFrames(cdp, 3);
  const restoredPointerHud = await readHud(cdp);
  check(
    restoredPointerHud.inspectorTitleText === 'Core HQ',
    `Expected real pointermove over Core to restore pointer hover inspection, got "${restoredPointerHud.inspectorTitleText}"`,
  );
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: 16,
    y: 16,
    button: 'none',
    buttons: 0,
  });
  await waitFrames(cdp, 2);

  // 5. Relay Pylon power-link visual + Zoom-under-cursor anchor + Zoom-preserving Center + WASD pan + Timeline Rewind/Branch visual truth
  if (testZoomPanRewind) {
    const startCoreArea = countPixelsNearCss(
      pausedPng,
      safeFrame.coreX,
      safeFrame.coreY,
      width,
      height,
      20,
      isCoreCyan,
    );

    // Select Relay Pylon tool and place one inside Core power range (~4 tiles from HUD-safe Core)
    await clickButtonByPrefix(cdp, '2: Relay Pylon');
    const pylonTarget = findOpenTerrainPoint(afterErasePng, width, height, [
      { x: Math.round(safeFrame.coreX + 4 * tilePx), y: safeFrame.coreY },
      { x: Math.round(safeFrame.coreX - 4 * tilePx), y: safeFrame.coreY },
      { x: safeFrame.coreX, y: Math.round(safeFrame.coreY + 4 * tilePx) },
      { x: safeFrame.coreX, y: Math.round(safeFrame.coreY - 4 * tilePx) },
    ]);
    assert(pylonTarget !== null, 'Could not find open tile near Core for Relay Pylon check');
    await mouseClick(cdp, pylonTarget.x, pylonTarget.y, 'left');
    await stepTicks(cdp, 2);
    const pylonHud = await readHud(cdp);
    const pylonPng = await capturePng(cdp);
    const pylonPx = countPixelsNearCss(
      pylonPng,
      pylonTarget.x,
      pylonTarget.y,
      width,
      height,
      5,
      isPylonIndigo,
    );
    check(
      pylonHud.grid.startsWith('1/1'),
      `Expected GRID HUD "1/1" after placing Relay Pylon near Core, got "${pylonHud.grid}"`,
    );
    check(
      pylonPx.matches >= 4,
      `Expected Relay Pylon pixels at (${pylonTarget.x}, ${pylonTarget.y}), matched ${pylonPx.matches}`,
    );

    // Erase the Relay Pylon and return to Wall tool
    await mouseClick(cdp, pylonTarget.x, pylonTarget.y, 'right');
    await stepTicks(cdp, 2);
    const afterPylonEraseHud = await readHud(cdp);
    check(
      afterPylonEraseHud.grid === 'Ready',
      `Expected GRID HUD "Ready" after erasing Relay Pylon, got "${afterPylonEraseHud.grid}"`,
    );
    await clickButtonByPrefix(cdp, '1: Wall');

    // Place wall again at target
    await mouseClick(cdp, target.x, target.y, 'left');
    await stepTicks(cdp, 2);

    // Zoom IN directly at (target.x, target.y) — wall must remain under cursor
    await mouseWheelZoom(cdp, target.x, target.y, -240);
    await mouseWheelZoom(cdp, target.x, target.y, -240);
    const zoomedPng = await capturePng(cdp);
    const zoomedHere = countPixelsNearCss(
      zoomedPng,
      target.x,
      target.y,
      width,
      height,
      5,
      isWallBlue,
    );
    check(
      zoomedHere.matches >= 8,
      `After wheel-zoom at (${target.x}, ${target.y}), wall drifted away from cursor (matched ${zoomedHere.matches} wall-blue px)`,
    );

    // Pan right with KeyD, then click a fresh open spot and verify alignment
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      code: 'KeyD',
      key: 'd',
    });
    await new Promise((r) => setTimeout(r, 220));
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      code: 'KeyD',
      key: 'd',
    });
    await waitFrames(cdp, 4);

    const pannedPng = await capturePng(cdp);
    const panTarget = findOpenTerrainPoint(pannedPng, width, height, [
      { x: Math.round(width * 0.52), y: Math.round(height * 0.50) },
      { x: Math.round(width * 0.60), y: Math.round(height * 0.55) },
      { x: Math.round(width * 0.45), y: Math.round(height * 0.55) },
    ]);
    assert(panTarget !== null, 'Could not find open dark terrain point after WASD pan');
    await mouseClick(cdp, panTarget.x, panTarget.y, 'left');
    await stepTicks(cdp, 2);
    const afterPanPlacePng = await capturePng(cdp);
    const panPlaced = countPixelsNearCss(
      afterPanPlacePng,
      panTarget.x,
      panTarget.y,
      width,
      height,
      5,
      isWallBlue,
    );
    check(
      panPlaced.matches >= 8,
      `After WASD pan, wall pixel missing at (${panTarget.x}, ${panTarget.y}) (matched ${panPlaced.matches} wall-blue px)`,
    );

    // Verify manual Center (C) re-centers on Core while PRESERVING player zoom level
    await pressKey(cdp, 'c', 'KeyC', 67);
    await waitFrames(cdp, 4);
    const centeredZoomedPng = await capturePng(cdp);
    const centeredZoomedCore = countPixelsNearCss(
      centeredZoomedPng,
      safeFrame.coreX,
      safeFrame.coreY,
      width,
      height,
      6,
      isCoreCyan,
    );
    const centeredZoomedArea = countPixelsNearCss(
      centeredZoomedPng,
      safeFrame.coreX,
      safeFrame.coreY,
      width,
      height,
      20,
      isCoreCyan,
    );
    check(
      centeredZoomedCore.matches >= 4 &&
        centeredZoomedArea.matches > Math.round(startCoreArea.matches * 1.4),
      `Expected Center (C) to center Core while preserving zoomed-in scale (centerPx=${centeredZoomedCore.matches}, zoomedArea=${centeredZoomedArea.matches} vs fitArea=${startCoreArea.matches})`,
    );

    // Rewind to tick 0 via promoted player-facing Timeline pill & panel (outside Dev Drawer)
    // Move pointer off map so hover ghost does not sit on vacated cells
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: 16,
      y: 16,
      button: 'none',
      buttons: 0,
    });
    await setTimelinePanel(cdp, true);
    const timelineOpenHud = await readHud(cdp);
    check(
      timelineOpenHud.timelineOpen &&
        !timelineOpenHud.devDrawerOpen &&
        timelineOpenHud.timelinePillText.startsWith('Timeline ·'),
      `Expected player-facing Timeline panel open outside Dev Drawer (open=${timelineOpenHud.timelineOpen}, devOpen=${timelineOpenHud.devDrawerOpen}, pill="${timelineOpenHud.timelinePillText}")`,
    );
    await clickButtonByPrefix(cdp, '+ Bookmark', '#pf-timeline-panel');
    await waitFrames(cdp, 2);
    const bookmarkedHud = await readHud(cdp);
    check(
      bookmarkedHud.timelineBookmarkCount >= 1,
      `Expected + Bookmark to pin a local timeline bookmark, count=${bookmarkedHud.timelineBookmarkCount}`,
    );
    await evalJs(
      cdp,
      `(() => {
        const el = document.getElementById('pf-rewind-scrubber');
        el.value = '0';
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      })()`,
    );
    await waitFrames(cdp, 8);
    // Test Escape works even while <input type="range"> scrubber is focused (closes Timeline panel)
    await evalJs(cdp, `document.getElementById('pf-rewind-scrubber')?.focus();`);
    await pressKey(cdp, 'Escape', 'Escape', 27);
    await waitFrames(cdp, 2);
    const escFromRangeHud = await readHud(cdp);
    check(
      !escFromRangeHud.timelineOpen,
      'Expected Escape while <input type="range"> scrubber is focused to close Timeline panel',
    );
    await setDevDrawer(cdp, true);
    const rewoundHud = await readHud(cdp);
    await setDevDrawer(cdp, false);
    const rewoundPng = await capturePng(cdp);
    // Zoom back out to fit zoom & re-center before checking walls / running 5b
    await mouseWheelZoom(cdp, safeFrame.coreX, safeFrame.coreY, 240);
    await mouseWheelZoom(cdp, safeFrame.coreX, safeFrame.coreY, 240);
    await clickButtonByPrefix(cdp, 'Center');
    await waitFrames(cdp, 4);
    const rewoundFitPng = await capturePng(cdp);
    const rewoundWall = countPixelsNearCss(
      rewoundFitPng,
      target.x,
      target.y,
      width,
      height,
      4,
      isWallBlue,
    );
    check(
      rewoundHud.tick === 0 && rewoundHud.state.includes('REWIND'),
      `Expected tick 0 REWIND state after scrub, got tick=${rewoundHud.tick} state="${rewoundHud.state}"`,
    );
    check(
      rewoundWall.matches === 0 && rewoundPng.width > 0,
      `Expected placed wall to disappear after rewind to tick 0, found ${rewoundWall.matches} wall-blue px`,
    );

    // Branch Here via Timeline panel -> branchId increments to #1 AND lands PAUSED (pause-on-rewind)
    await setTimelinePanel(cdp, true);
    await clickButtonByPrefix(cdp, 'Branch Here', '#pf-timeline-panel');
    await waitFrames(cdp, 6);
    await setTimelinePanel(cdp, false);
    await setDevDrawer(cdp, true);
    const branchedHud = await readHud(cdp);
    await setDevDrawer(cdp, false);
    check(
      branchedHud.branch === '#1' && branchedHud.matchState === 'paused',
      `Expected BRANCH #1 and PAUSED state after Branch Here (pause-on-rewind), got branch="${branchedHud.branch}" matchState="${branchedHud.matchState}"`,
    );

    // 5b. Live multi-turret combat check: relay chain + Pulse & Laser turrets firing & killing swarmers
    await ensurePaused(cdp);
    await clickButtonByPrefix(cdp, 'Center');
    await waitFrames(cdp, 4);
    const combatFrame = await readHudSafeFrame(cdp, width, height);
    const combatTilePx = combatFrame.tileCssPx;
    const combatBasePng = await capturePng(cdp);

    // Build a 4-hop Relay Pylon chain east from HUD-safe Core into the eastern canyon outer bowl
    // (~11 tiles west of the East Spawn Portal so turrets engage approaching waves cleanly)
    await clickButtonByPrefix(cdp, '2: Relay Pylon');
    const centerX = combatFrame.coreX;
    const centerY = combatFrame.coreY;
    const hopOffsets = [5.3, 10.6, 15.9, 21.2].map((t) => Math.round(t * combatTilePx));
    const dyScanOffsets = [0, -1.2, 1.2, -2.4, 2.4, -3.8, 3.8, -5.2, 5.2, -6.6, 6.6, -8, 8].map(
      (t) => Math.round(t * combatTilePx),
    );
    const minPlayableY = combatFrame.topInset + 12;
    const maxPlayableY = height - combatFrame.bottomInset - 12;
    let chainY = centerY;
    let lastHop = { x: centerX, y: centerY };
    for (const dx of hopOffsets) {
      const hopCandidates = dyScanOffsets.map((dy) => ({
        x: centerX + dx,
        y: Math.max(minPlayableY, Math.min(maxPlayableY, chainY + dy)),
      }));
      const hopPt = findOpenTerrainPoint(
        combatBasePng,
        width,
        height,
        hopCandidates,
        isBuildableFloor,
      );
      assert(hopPt !== null, `Could not find buildable canyon tile for Relay Pylon hop dx=${dx}`);
      await mouseClick(cdp, hopPt.x, hopPt.y, 'left');
      chainY = hopPt.y;
      lastHop = hopPt;
    }

    // Place a Pulse turret & Mortar turret at the end of the Relay Pylon chain
    const pulseCandidates = [];
    for (const dxTiles of [2.5, 1.5, 3.2, -1.5]) {
      for (const dyTiles of [-1.5, -2.5, 1.5, 2.5, -3.5, 3.5, 0]) {
        pulseCandidates.push({
          x: Math.min(width - 40, Math.round(lastHop.x + dxTiles * combatTilePx)),
          y: Math.max(
            minPlayableY,
            Math.min(maxPlayableY, Math.round(lastHop.y + dyTiles * combatTilePx)),
          ),
        });
      }
    }
    const pulsePt = findOpenTerrainPoint(
      combatBasePng,
      width,
      height,
      pulseCandidates,
      isBuildableFloor,
    );
    assert(pulsePt !== null, 'Could not find buildable tile for Pulse turret');
    await clickButtonByPrefix(cdp, '4: Pulse');
    await mouseClick(cdp, pulsePt.x, pulsePt.y, 'left');

    const mortarCandidates = [];
    for (const dxTiles of [1.2, 2.2, -1.2, -2.2]) {
      for (const dyTiles of [1.5, -1.5, 2.6, -2.6, 3.8, -3.8]) {
        const cand = {
          x: Math.min(width - 40, Math.round(lastHop.x + dxTiles * combatTilePx)),
          y: Math.max(
            minPlayableY,
            Math.min(maxPlayableY, Math.round(lastHop.y + dyTiles * combatTilePx)),
          ),
        };
        if (
          Math.hypot(cand.x - pulsePt.x, cand.y - pulsePt.y) >=
          Math.max(10, Math.round(1.6 * combatTilePx))
        ) {
          mortarCandidates.push(cand);
        }
      }
    }
    const mortarPt = findOpenTerrainPoint(
      combatBasePng,
      width,
      height,
      mortarCandidates,
      isBuildableFloor,
    );
    assert(mortarPt !== null, 'Could not find buildable tile for Mortar turret');
    await clickButtonByPrefix(cdp, '6: Mortar');
    await mouseClick(cdp, mortarPt.x, mortarPt.y, 'left');

    await stepTicks(cdp, 2);
    const turretPlacedPng = await capturePng(cdp);
    const pulsePlaced = countPixelsNearCss(
      turretPlacedPng,
      pulsePt.x,
      pulsePt.y,
      width,
      height,
      6,
      isPulseEmerald,
    );
    check(
      pulsePlaced.matches >= 4,
      `Expected powered Pulse turret emerald pixels at (${pulsePt.x}, ${pulsePt.y}), matched ${pulsePlaced.matches}`,
    );

    // Spawn a dense mixed wave and unpause so powered turrets fire & kill approaching enemies
    await clickButtonByPrefix(cdp, '+5k');
    await clickButtonByPrefix(cdp, 'Play');
    const combatDeadline = Date.now() + 6000;
    let combatHud = await readHud(cdp);
    let maxPulseFxPx = 0;
    while (Date.now() < combatDeadline) {
      combatHud = await readHud(cdp);
      if (combatHud.kills >= 1 && maxPulseFxPx === 0) {
        const fxPng = await capturePng(cdp);
        maxPulseFxPx = countPixelsInBoxCss(
          fxPng,
          Math.max(20, pulsePt.x - 60),
          Math.max(100, pulsePt.y - 80),
          Math.min(width - 20, pulsePt.x + 60),
          Math.min(height - 100, pulsePt.y + 80),
          width,
          height,
          isPulseEmerald,
        );
      }
      if (combatHud.kills >= 5 && maxPulseFxPx >= 6) {
        break;
      }
      await new Promise((r) => setTimeout(r, 120));
    }
    check(
      combatHud.kills >= 5,
      `Expected live turret combat to record >=5 KILLS, got ${combatHud.kills}`,
    );
    check(
      maxPulseFxPx >= 6,
      `Expected visible turret/bolt emerald pixels near combat frontline, found ${maxPulseFxPx}`,
    );

    // 5c. Live Defeat overlay scorecard, native modal Tab focus-trap, Retry Same Seed, New Seed & JSHeapUsedSize check
    const heapBeforeDefeat = await readJsHeapUsedBytes(cdp);
    await mouseClick(cdp, pulsePt.x, pulsePt.y, 'right');
    await mouseClick(cdp, mortarPt.x, mortarPt.y, 'right');
    await clickButtonByPrefix(cdp, '+5k');
    const defeatDeadline = Date.now() + 20000;
    let defeatHud = await readHud(cdp);
    while (Date.now() < defeatDeadline) {
      defeatHud = await readHud(cdp);
      if (defeatHud.dialogOpen) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    check(
      defeatHud.dialogOpen &&
        defeatHud.dialogOutcome === 'defeat' &&
        defeatHud.dialogTitle === 'DEFEAT',
      `Expected Defeat modal dialog after Core breach (open=${defeatHud.dialogOpen}, outcome="${defeatHud.dialogOutcome}", title="${defeatHud.dialogTitle}", state="${defeatHud.state}")`,
    );
    if (defeatHud.dialogOpen) {
      const expectedStats = [
        'Time Survived',
        'Wave Reached',
        'Core HP Left',
        'Enemies Defeated',
        'Peak Income/s',
        'Buildings / Pylons Lost',
        'Map Seed',
      ];
      for (const statLabel of expectedStats) {
        const val = defeatHud.dialogStats[statLabel] ?? '';
        check(
          val.length > 0 && val !== '—',
          `Expected Defeat scorecard stat "${statLabel}" populated, got "${val}"`,
        );
      }
      const expectedButtons = [
        'Retry Same Seed',
        'New Seed',
        'Rewind 15s & Retry',
        'Continue Sandbox',
      ];
      check(
        expectedButtons.every((lbl) => defeatHud.dialogButtons.includes(lbl)),
        `Expected all 4 scorecard action buttons ${JSON.stringify(expectedButtons)}, got ${JSON.stringify(defeatHud.dialogButtons)}`,
      );
      check(
        defeatHud.activeInDialog && defeatHud.activeText === 'Retry Same Seed',
        `Expected Defeat modal autofocus on "Retry Same Seed", got inDialog=${defeatHud.activeInDialog} active="${defeatHud.activeText}"`,
      );

      // Verify native modal Tab focus-trap: page behind <dialog:modal> stays strictly inert
      // (focus never escapes to background HUD controls) and cycles across all 4 modal buttons
      const seenFocusedButtons = new Set([defeatHud.activeText]);
      let focusEscapedToPage = false;
      for (let tabStep = 0; tabStep < 8; tabStep++) {
        await pressKey(cdp, 'Tab', 'Tab', 9);
        await waitFrames(cdp, 1);
        const tabHud = await readHud(cdp);
        if (tabHud.activeEscapedToPage) {
          focusEscapedToPage = true;
          break;
        }
        if (tabHud.activeInDialog && tabHud.activeText) {
          seenFocusedButtons.add(tabHud.activeText);
        }
      }
      check(
        !focusEscapedToPage && seenFocusedButtons.size >= 4,
        `Expected modal Tab focus-trap to keep background inert and visit all 4 dialog buttons, escapedToPage=${focusEscapedToPage} visited=${JSON.stringify([...seenFocusedButtons])}`,
      );

      // Canvas keyboard hotkeys must stay blocked while Victory/Defeat <dialog> is open
      const toolBeforeDialogKey = (await readHud(cdp)).pressedHotbarLabel;
      await pressKey(cdp, '2', 'Digit2', 50);
      await pressKey(cdp, 'x', 'KeyX', 88);
      await waitFrames(cdp, 2);
      const afterDialogKeyHud = await readHud(cdp);
      check(
        afterDialogKeyHud.dialogOpen &&
          afterDialogKeyHud.pressedHotbarLabel === toolBeforeDialogKey,
        `Expected open Defeat <dialog> to block canvas hotkeys (before="${toolBeforeDialogKey}", after="${afterDialogKeyHud.pressedHotbarLabel}", open=${afterDialogKeyHud.dialogOpen})`,
      );

      const originalSeed = defeatHud.dialogStats['Map Seed'] ?? '';

      // Click Retry Same Seed inside <dialog> -> closes modal, restarts Wave 1 LIVE with the exact same seed
      await clickButtonByPrefix(cdp, 'Retry Same Seed', 'dialog.pf-match-dialog');
      await waitForSimReady(cdp, 2);
      await setDevDrawer(cdp, true);
      const restartedHud = await readHud(cdp);
      await setDevDrawer(cdp, false);
      check(
        !restartedHud.dialogOpen &&
          !restartedHud.readyCardVisible &&
          restartedHud.matchState === 'live' &&
          restartedHud.waveBadge.includes('WAVE 1/5'),
        `Expected Retry Same Seed to close Defeat dialog and restart Wave 1 LIVE without Ready Gate (open=${restartedHud.dialogOpen}, readyCard=${restartedHud.readyCardVisible}, matchState="${restartedHud.matchState}", wave="${restartedHud.waveBadge}")`,
      );
      check(
        originalSeed.length > 0 && restartedHud.devSeed === originalSeed,
        `Expected Retry Same Seed to preserve seed "${originalSeed}", got "${restartedHud.devSeed}"`,
      );

      // Verify New Seed action in Player Menu enters READY gate at tick 0 with a fresh seed
      await setMenuPopover(cdp, true);
      await clickButtonByPrefix(cdp, 'New Seed', '#pf-player-menu');
      await waitForSimReady(cdp, 0);
      await setDevDrawer(cdp, true);
      const newSeedHud = await readHud(cdp);
      await setDevDrawer(cdp, false);
      check(
        newSeedHud.matchState === 'ready' &&
          newSeedHud.state === 'READY' &&
          newSeedHud.readyCardVisible &&
          newSeedHud.tick === 0,
        `Expected Menu New Seed to enter READY gate at tick 0 (matchState="${newSeedHud.matchState}", state="${newSeedHud.state}", card=${newSeedHud.readyCardVisible}, tick=${newSeedHud.tick})`,
      );
      check(
        newSeedHud.devSeed.length > 0 && newSeedHud.devSeed !== originalSeed,
        `Expected Menu New Seed to generate a fresh seed differing from "${originalSeed}", got "${newSeedHud.devSeed}"`,
      );

      // Verify live ARIA affordability transition when spending credits below blueprint costs
      await setDevDrawer(cdp, true);
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: 16,
        y: 16,
        button: 'none',
        buttons: 0,
      });
      await clickButtonByPrefix(cdp, '7: Laser');
      await evalJs(
        cdp,
        `(() => {
          if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
          const c = document.querySelector('.pf-stage canvas');
          if (c instanceof HTMLCanvasElement) c.focus();
        })()`,
      );
      await waitFrames(cdp, 2);
      await pressKey(cdp, 'ArrowRight', 'ArrowRight', 39);
      for (let k = 0; k < 4; k++) {
        await pressKey(cdp, 'ArrowRight', 'ArrowRight', 39);
        await pressKey(cdp, 'Enter', 'Enter', 13);
      }
      await stepTicks(cdp, 3);
      await ensurePaused(cdp);
      await setDevDrawer(cdp, false);
      const lowCreditHud = await readHud(cdp);
      check(
        lowCreditHud.unaffordableButtonCount >= 1 && lowCreditHud.buildButtonAriaOk,
        `Expected unaffordable build buttons to expose aria-describedby="pf-unaffordable-hint" when credits=${lowCreditHud.credits}, got unaffordable=${lowCreditHud.unaffordableButtonCount} ariaOk=${lowCreditHud.buildButtonAriaOk}`,
      );
      await clickButtonByPrefix(cdp, '1: Wall');

      // Verify JSHeapUsedSize does not regress unboundedly across full match restart cycles
      const heapAfterRestart = await readJsHeapUsedBytes(cdp);
      const heapDeltaMb = (heapAfterRestart - heapBeforeDefeat) / (1024 * 1024);
      const heapTotalMb = heapAfterRestart / (1024 * 1024);
      check(
        heapAfterRestart > 0 && heapDeltaMb <= 40 && heapTotalMb <= 220,
        `Expected bounded JSHeapUsedSize across restarts (before=${(heapBeforeDefeat / (1024 * 1024)).toFixed(1)}MB, after=${heapTotalMb.toFixed(1)}MB, delta=${heapDeltaMb.toFixed(1)}MB)`,
      );
    }
  }

  // 6. Dynamic viewport resize without reload -> verify click-to-wall still aligns
  if (testResize) {
    const newW = 1280;
    const newH = 720;
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: newW,
      height: newH,
      deviceScaleFactor: dpr,
      mobile: false,
    });
    await evalJs(cdp, `window.dispatchEvent(new Event('resize'));`);
    await waitFrames(cdp, 8);

    const resizedFrame = await readHudSafeFrame(cdp, newW, newH);
    const resizedPng = await capturePng(cdp);
    const rTile = resizedFrame.tileCssPx;
    const resizeTarget = findOpenTerrainPoint(resizedPng, newW, newH, [
      { x: Math.round(resizedFrame.coreX + 5.5 * rTile), y: resizedFrame.coreY },
      { x: Math.round(resizedFrame.coreX - 5.5 * rTile), y: resizedFrame.coreY },
      { x: Math.round(resizedFrame.coreX + 4.5 * rTile), y: Math.round(resizedFrame.coreY + 3.5 * rTile) },
      { x: Math.round(resizedFrame.coreX - 4.5 * rTile), y: Math.round(resizedFrame.coreY - 3.5 * rTile) },
    ]);
    assert(resizeTarget !== null, 'Could not find open dark terrain point after dynamic resize');

    await mouseClick(cdp, resizeTarget.x, resizeTarget.y, 'left');
    await stepTicks(cdp, 2);
    const afterResizePng = await capturePng(cdp);
    const resizePlaced = countPixelsNearCss(
      afterResizePng,
      resizeTarget.x,
      resizeTarget.y,
      newW,
      newH,
      4,
      isWallBlue,
    );
    check(
      resizePlaced.matches >= 4,
      `After dynamic resize to ${newW}x${newH} [dpr=${dpr}], wall pixel missing at (${resizeTarget.x}, ${resizeTarget.y}) (matched ${resizePlaced.matches} wall-blue px)`,
    );
  }

  return {
    name,
    backend: initialHud.backend,
    corePx: coreCenter.matches,
    unitPx,
    breakerPx,
    runnerPx,
    placedPx: placedHere.matches,
    failures,
  };
}

async function runWave52bLargeAnd1440pScenario(cdp, url) {
  const width = 2560;
  const height = 1440;
  const dpr = 1;
  const failures = [];
  const check = (cond, msg) => {
    if (!cond) failures.push(msg);
  };

  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: dpr,
    mobile: false,
  });
  await cdp.send('Page.navigate', { url });
  const readyHud = await waitForSimReady(cdp, 0);

  // 1. 1440p fluid typography scale + centered Ready-Up card + controls ARIA
  check(
    readyHud.minVisibleFontPx >= 14.5,
    `Expected 1440p fluid typography to scale >=14.5px, got ${readyHud.minVisibleFontPx}px (${readyHud.minVisibleFontSample})`,
  );
  check(
    readyHud.controlsAriaControls === 'pf-controls-popover' &&
      readyHud.controlsAriaExpanded === 'false',
    `Expected ? Controls trigger aria-controls/aria-expanded, got controls="${readyHud.controlsAriaControls}" expanded="${readyHud.controlsAriaExpanded}"`,
  );
  check(
    readyHud.readyCardVisible &&
      readyHud.readyCardRect !== null &&
      Math.abs((readyHud.readyCardRect.left + readyHud.readyCardRect.right) * 0.5 - width * 0.5) <= 24,
    `Expected Ready-Up card horizontally centered on 2560x1440, got rect=${JSON.stringify(readyHud.readyCardRect)}`,
  );

  // 2. Inspector & Legend aligned inside centered 1680px HUD rail with zero overlap
  const safe80 = await readHudSafeFrame(cdp, width, height, 80);
  await clickSelectorTrusted(cdp, 'button.pf-legend-toggle');
  await waitFrames(cdp, 2);
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: safe80.coreX,
    y: safe80.coreY,
    button: 'none',
    buttons: 0,
  });
  await waitFrames(cdp, 3);
  const railHud = await readHud(cdp);
  check(
    railHud.topBarRect !== null &&
      railHud.legendRect !== null &&
      railHud.inspectorRect !== null &&
      Math.abs(railHud.legendRect.left - railHud.topBarRect.left) <= 6 &&
      Math.abs(railHud.inspectorRect.right - railHud.topBarRect.right) <= 6 &&
      !rectsOverlap(railHud.legendRect, railHud.inspectorRect),
    `Expected Legend & Inspector aligned to centered 1680px HUD rail at 2560x1440 (topBar=${JSON.stringify(railHud.topBarRect)}, legend=${JSON.stringify(railHud.legendRect)}, inspector=${JSON.stringify(railHud.inspectorRect)})`,
  );
  await clickSelectorTrusted(cdp, 'button.pf-legend-toggle');
  await waitFrames(cdp, 2);

  // 3. Hotbar hover spec card opens above button, swaps immediately on adjacent hover, and dismisses on Escape
  const pulseBtnRect = await evalJs(
    cdp,
    `(() => {
      const el = document.querySelector('.pf-hotbar-toolbar button[data-building-id="5"]');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width * 0.5, y: r.top + r.height * 0.5 };
    })()`,
  );
  const gatlingBtnRect = await evalJs(
    cdp,
    `(() => {
      const el = document.querySelector('.pf-hotbar-toolbar button[data-building-id="6"]');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width * 0.5, y: r.top + r.height * 0.5 };
    })()`,
  );
  assert(
    pulseBtnRect !== null && gatlingBtnRect !== null,
    'Expected Pulse and Gatling hotbar buttons to have bounding rects',
  );
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: pulseBtnRect.x,
    y: pulseBtnRect.y,
    button: 'none',
    buttons: 0,
  });
  await new Promise((r) => setTimeout(r, 180));
  await waitFrames(cdp, 2);
  const pulseCardHud = await readHud(cdp);
  check(
    pulseCardHud.hotbarCardVisible &&
      pulseCardHud.hotbarCardTitle.includes('Pulse') &&
      pulseCardHud.hotbarCardCategory === 'turrets',
    `Expected hotbar hover spec card for Pulse Turret, got vis=${pulseCardHud.hotbarCardVisible} title="${pulseCardHud.hotbarCardTitle}" cat="${pulseCardHud.hotbarCardCategory}"`,
  );
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: gatlingBtnRect.x,
    y: gatlingBtnRect.y,
    button: 'none',
    buttons: 0,
  });
  await waitFrames(cdp, 1);
  const gatlingCardHud = await readHud(cdp);
  check(
    gatlingCardHud.hotbarCardVisible && gatlingCardHud.hotbarCardTitle.includes('Gatling'),
    `Expected 0ms adjacent hotbar card swap to Gatling, got vis=${gatlingCardHud.hotbarCardVisible} title="${gatlingCardHud.hotbarCardTitle}"`,
  );
  await pressKey(cdp, 'Escape', 'Escape', 27);
  await waitFrames(cdp, 2);
  const escCardHud = await readHud(cdp);
  check(
    !escCardHud.hotbarCardVisible,
    'Expected Escape to dismiss hotbar hover spec card',
  );

  // 4. Ready-Up quick setup: Randomize seed + Open/Canyon layout + 128x128 Large & 192x192 Stress uncropped maps
  const seedBefore = readyHud.readySeedVal;
  await clickButtonByPrefix(cdp, 'Randomize', '.pf-ready-card');
  await waitFrames(cdp, 4);
  const afterRandomHud = await readHud(cdp);
  check(
    afterRandomHud.readyCardVisible &&
      afterRandomHud.matchState === 'ready' &&
      afterRandomHud.readySeedVal !== seedBefore,
    `Expected Ready-Up Randomize to change seed while staying in READY (before="${seedBefore}", after="${afterRandomHud.readySeedVal}", state="${afterRandomHud.matchState}")`,
  );

  // Switch to 128x128 Large -> Core at exact center & all 4 portals unobstructed (regression guard for 80x80 crop bug)
  await clickButtonByPrefix(cdp, '128×128', '.pf-ready-card');
  await waitFrames(cdp, 8);
  const frame128 = await readHudSafeFrame(cdp, width, height, 128);
  const png128 = await capturePng(cdp);
  const core128 = countPixelsNearCss(
    png128,
    frame128.coreX,
    frame128.coreY,
    width,
    height,
    8,
    isCoreCyan,
  );
  const southPortal128 = countPixelsInBoxCss(
    png128,
    Math.round(frame128.coreX - frame128.mapHalfPx),
    Math.round(frame128.coreY + frame128.mapHalfPx * 0.45),
    Math.round(frame128.coreX + frame128.mapHalfPx),
    height - frame128.bottomInset,
    width,
    height,
    isPortalViolet,
  );
  check(
    core128.matches >= 8 && southPortal128 >= 8,
    `Expected uncropped 128x128 Large map (Core cyan=${core128.matches}, South Portal violet=${southPortal128})`,
  );

  // Switch to 192x192 Stress -> Core at exact center (50% > 41.7% old crop cutoff!) + lower-right Wall placement check
  await clickButtonByPrefix(cdp, '192×192', '.pf-ready-card');
  await waitFrames(cdp, 8);
  const frame192 = await readHudSafeFrame(cdp, width, height, 192);
  const png192 = await capturePng(cdp);
  const core192 = countPixelsNearCss(
    png192,
    frame192.coreX,
    frame192.coreY,
    width,
    height,
    8,
    isCoreCyan,
  );
  const eastPortal192 = countPixelsInBoxCss(
    png192,
    Math.round(frame192.coreX + frame192.mapHalfPx * 0.45),
    frame192.topInset,
    Math.round(frame192.coreX + frame192.mapHalfPx),
    height - frame192.bottomInset,
    width,
    height,
    isPortalViolet,
  );
  check(
    core192.matches >= 6 && eastPortal192 >= 6,
    `Expected uncropped 192x192 Stress map (Core cyan=${core192.matches}, East Portal violet=${eastPortal192})`,
  );

  // Clicking to build while in READY gate must stage a paused blueprint (with 0%-burn cancel) and NOT silently start the wave timer
  const tile192 = frame192.tileCssPx;
  const readyBuildPt = findOpenTerrainPoint(png192, width, height, [
    { x: Math.round(frame192.coreX + 6 * tile192), y: Math.round(frame192.coreY + 4 * tile192) },
    { x: Math.round(frame192.coreX + 5 * tile192), y: Math.round(frame192.coreY + 5 * tile192) },
    { x: Math.round(frame192.coreX - 6 * tile192), y: Math.round(frame192.coreY + 4 * tile192) },
  ]);
  assert(
    readyBuildPt !== null,
    'Could not find open terrain point for READY gate blueprint check on 192x192 map',
  );
  await clickButtonByPrefix(cdp, '1: Wall');
  await mouseClick(cdp, readyBuildPt.x, readyBuildPt.y, 'left');
  await waitFrames(cdp, 4);
  const stillReadyHud = await readHud(cdp);
  check(
    stillReadyHud.matchState === 'ready' &&
      stillReadyHud.readyCardVisible &&
      stillReadyHud.creditsFull.includes('plan'),
    `Expected READY gate build click to stage paused blueprint & soft-reserve credits without auto-starting (matchState="${stillReadyHud.matchState}", card=${stillReadyHud.readyCardVisible}, credits="${stillReadyHud.creditsFull}")`,
  );
  // Right-click cancels solo paused blueprint with 0% credit burn
  await mouseClick(cdp, readyBuildPt.x, readyBuildPt.y, 'right');
  await waitFrames(cdp, 4);
  const afterCancelReadyHud = await readHud(cdp);
  check(
    afterCancelReadyHud.matchState === 'ready' &&
      !afterCancelReadyHud.creditsFull.includes('plan'),
    `Expected right-click during READY gate to cancel staged blueprint with 0% credit burn (credits="${afterCancelReadyHud.creditsFull}")`,
  );
  // Re-stage Wall blueprint, start explicitly, and confirm the lower-right Wall renders cleanly on 192x192 (uncropped buildingsTexture!)
  await mouseClick(cdp, readyBuildPt.x, readyBuildPt.y, 'left');
  await waitFrames(cdp, 3);
  await clickSelectorTrusted(cdp, 'button.pf-ready-start-btn');
  const wallExecDeadline = Date.now() + 4000;
  while (Date.now() < wallExecDeadline) {
    const poll = await readHud(cdp);
    if (poll.matchState === 'live' && poll.credits < 500) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  await waitFrames(cdp, 4);
  const live192Png = await capturePng(cdp);
  const wall192 = countPixelsNearCss(
    live192Png,
    readyBuildPt.x,
    readyBuildPt.y,
    width,
    height,
    6,
    isWallBlue,
  );
  check(
    wall192.matches >= 4,
    `Expected Wall placed in lower-right quadrant of 192x192 Stress map to render uncropped (matched ${wall192.matches} wall-blue px)`,
  );

  // Toggle Open layout on fresh Ready-Up session via Menu New Seed -> Ready-Up Open button
  await clickSelectorTrusted(cdp, 'button.pf-menu-toggle');
  await waitFrames(cdp, 2);
  await clickButtonByPrefix(cdp, 'New Seed', '#pf-player-menu');
  await waitForSimReady(cdp, 0);
  await clickButtonByPrefix(cdp, 'Open', '.pf-ready-card');
  await waitFrames(cdp, 6);
  const openPressed = await evalJs(
    cdp,
    `(() => {
      const btn = Array.from(document.querySelectorAll('.pf-ready-card button')).find(
        b => (b.textContent ?? '').trim() === 'Open'
      );
      return btn?.getAttribute('aria-pressed') === 'true';
    })()`,
  );
  check(openPressed === true, 'Expected Open layout button aria-pressed="true" after selection');

  return {
    name: '1440p (2560x1440) + Large 128x128 / Stress 192x192 + Ready-Up & Hotbar Card',
    backend: readyHud.backend,
    corePx: core192.matches,
    placedPx: core128.matches,
    failures,
  };
}

async function openExtraTab(debugPort, attachCdpMonitors) {
  const verRes = await waitForHttp(`http://127.0.0.1:${debugPort}/json/version`, 10000);
  const ver = await verRes.json();
  const browserCdp = new CdpSession(ver.webSocketDebuggerUrl);
  await browserCdp.connect();
  let targetId = '';
  try {
    const created = await browserCdp.send('Target.createTarget', {
      url: 'about:blank',
      newWindow: true,
      width: 1280,
      height: 720,
    });
    targetId = created.targetId;
  } finally {
    browserCdp.close();
  }

  const deadline = Date.now() + 10000;
  let targetWsUrl = null;
  while (Date.now() < deadline) {
    const listRes = await waitForHttp(`http://127.0.0.1:${debugPort}/json/list`, 5000);
    const list = await listRes.json();
    const found = list.find((t) => t.id === targetId && t.webSocketDebuggerUrl);
    if (found) {
      targetWsUrl = found.webSocketDebuggerUrl;
      break;
    }
    await new Promise((r) => setTimeout(r, 60));
  }
  if (!targetWsUrl) {
    throw new Error(`Timed out locating CDP WebSocket URL for targetId=${targetId}`);
  }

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

async function readCoopHud(cdp) {
  return await evalJs(
    cdp,
    `(() => {
      const parseFmtInt = (raw) => Number.parseInt(String(raw ?? '0').replace(/[^0-9-]/g, ''), 10) || 0;
      const metrics = {};
      for (const m of document.querySelectorAll('.pf-metric')) {
        const label = m.querySelector('.pf-metric-label')?.textContent?.trim() ?? '';
        const val = m.querySelector('.pf-metric-value')?.textContent?.trim() ?? '';
        metrics[label] = val;
      }
      const statePill = document.querySelector('.pf-state-pill');
      const stateText = statePill?.textContent?.trim() ?? '';
      const stateVisible = statePill instanceof HTMLElement ? !statePill.hidden : false;
      const matchState = document.querySelector('.pf-top-bar')?.getAttribute('data-match-state') ?? '';
      const pauseBtn = Array.from(document.querySelectorAll('.pf-top-actions button')).find((b) => {
        const txt = (b.textContent ?? '').trim();
        return (
          txt === 'Spectating' ||
          txt.startsWith('Pause') ||
          txt.startsWith('Play (') ||
          txt.startsWith('Start (')
        );
      });
      const buildBtns = Array.from(
        document.querySelectorAll('.pf-hotbar-toolbar button[data-building-id]'),
      );
      const eraseBtn = Array.from(document.querySelectorAll('.pf-hotbar-toolbar button')).find((b) =>
        (b.textContent ?? '').includes('Erase'),
      );
      const allBuildDisabled =
        buildBtns.length > 0 &&
        buildBtns.every((b) => b.disabled) &&
        (eraseBtn ? eraseBtn.disabled : true);

      const rosterEl = document.querySelector('.pf-coop-roster');
      const rosterVisible = rosterEl instanceof HTMLElement ? !rosterEl.hidden : false;
      const rosterText = rosterVisible ? (rosterEl?.textContent?.trim() ?? '') : '';
      const rosterChips = rosterVisible
        ? Array.from(rosterEl.querySelectorAll('.pf-roster-player-chip')).map((chip) => ({
            slot: chip.getAttribute('data-slot') ?? '',
            connected: chip.getAttribute('data-connected') ?? '',
            color: chip instanceof HTMLElement ? chip.style.getPropertyValue('--slot-color').trim() : '',
            text: (chip.textContent ?? '').trim(),
          }))
        : [];

      const rewindBar = document.querySelector('.pf-coop-rewind-bar');
      const rewindVisible = rewindBar instanceof HTMLElement ? !rewindBar.hidden : false;
      const rewindText = rewindVisible
        ? (rewindBar.querySelector('.pf-coop-alert-text')?.textContent?.trim() ?? '')
        : '';
      const rewindButtons = rewindVisible
        ? Array.from(rewindBar.querySelectorAll('button'))
            .filter((b) => !b.hidden)
            .map((b) => ({ text: (b.textContent ?? '').trim(), disabled: b.disabled }))
        : [];

      const alertBar = document.querySelector('.pf-coop-alert-bar');
      const alertVisible = alertBar instanceof HTMLElement ? !alertBar.hidden : false;
      const alertTone = alertBar?.getAttribute('data-tone') ?? '';
      const alertText = alertVisible
        ? (alertBar.querySelector('.pf-coop-alert-text')?.textContent?.trim() ?? '')
        : '';
      const alertButtons = alertVisible
        ? Array.from(alertBar.querySelectorAll('button'))
            .filter((b) => !b.hidden)
            .map((b) => (b.textContent ?? '').trim())
        : [];

      const coopStatusText = document.querySelector('.pf-coop-status')?.textContent?.trim() ?? '';
      const copyStatusEl = document.querySelector('.pf-copy-status');
      const copyStatusVisible = copyStatusEl?.getAttribute('data-visible') === 'true';
      const copyStatusText = copyStatusEl?.textContent?.trim() ?? '';
      const copyStatusRole = copyStatusEl?.getAttribute('role') ?? '';
      const lastCopiedUrl =
        document.getElementById('pf-coop-copy-invite-btn')?.getAttribute('data-last-copied-url') ?? '';

      const menuEl = document.getElementById('pf-player-menu');
      const retryBtn = menuEl
        ? Array.from(menuEl.querySelectorAll('button')).find((b) =>
            (b.textContent ?? '').trim().startsWith('Retry Seed'),
          )
        : null;
      const newSeedBtn = menuEl
        ? Array.from(menuEl.querySelectorAll('button')).find((b) =>
            (b.textContent ?? '').trim().startsWith('New Seed'),
          )
        : null;
      const menuResetDisabled = Boolean(retryBtn?.disabled && newSeedBtn?.disabled);

      const inspectorEl = document.querySelector('.pf-inspector');
      const inspectorVisible = inspectorEl?.getAttribute('data-visible') === 'true';
      const inspectorTitle =
        document.querySelector('.pf-inspector-title')?.textContent?.trim() ?? '';
      const inspectorBadge =
        document.querySelector('.pf-inspector-status')?.textContent?.trim() ?? '';
      const inspectorText = inspectorVisible ? (inspectorEl?.textContent?.trim() ?? '') : '';

      const timelinePillText =
        document.querySelector('button.pf-timeline-pill')?.textContent?.trim() ?? '';
      const errEl = document.querySelector('.pf-error-banner');
      const errText =
        errEl?.getAttribute('data-visible') === 'true' ? (errEl?.textContent?.trim() ?? '') : '';

      return {
        stateText,
        stateVisible,
        matchState,
        creditsFull: metrics['CREDITS'] ?? '',
        credits: parseFmtInt((metrics['CREDITS'] ?? '0').split(' ')[0]),
        pauseBtnText: pauseBtn ? (pauseBtn.textContent ?? '').trim() : '',
        pauseBtnDisabled: pauseBtn ? pauseBtn.disabled : false,
        allBuildDisabled,
        rosterVisible,
        rosterText,
        rosterChips,
        rewindVisible,
        rewindText,
        rewindButtons,
        alertVisible,
        alertTone,
        alertText,
        alertButtons,
        coopStatusText,
        copyStatusVisible,
        copyStatusText,
        copyStatusRole,
        lastCopiedUrl,
        menuResetDisabled,
        inspectorVisible,
        inspectorTitle,
        inspectorBadge,
        inspectorText,
        timelinePillText,
        errText,
      };
    })()`,
  );
}

async function pollCoopCondition(predicate, timeoutMs, description, describeFailure = null) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) {
      return val;
    }
    await new Promise((r) => setTimeout(r, 60));
  }
  const detail = describeFailure ? ` (${await describeFailure()})` : '';
  throw new Error(`Timed out waiting for ${description}${detail}`);
}

async function runWave52cCoopMultiTabScenario(hostCdp, chrome, url, attachCdpMonitors) {
  const width = 1280;
  const height = 720;
  const dpr = 1;
  const roomId = `wave52c-${Date.now().toString(36).slice(-6)}`;
  const failures = [];
  const check = (cond, msg) => {
    if (!cond) failures.push(msg);
  };

  let guestTab = null;
  let specTab = null;

  try {
    await hostCdp.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: dpr,
      mobile: false,
    });
    await hostCdp.send('Page.navigate', { url });
    await waitForSimReady(hostCdp, 0);

    // Select Open layout before creating room so JoinRoomRequest.mapLayoutId is exercised and Core surroundings are open
    await clickButtonByPrefix(hostCdp, 'Open', '.pf-ready-card');
    await waitFrames(hostCdp, 4);

    // 1. Host configures Callsign ("Atlas"), Team Size (4 Players), Room ID, tests Copy Invite Link, and joins as Host (Slot #1)
    await setMenuPopover(hostCdp, true);
    await evalJs(
      hostCdp,
      `(() => {
        const nameEl = document.getElementById('pf-coop-name-input');
        const sizeEl = document.getElementById('pf-coop-size-select');
        const roomEl = document.getElementById('pf-coop-room-input');
        if (nameEl) {
          nameEl.value = 'Atlas';
          nameEl.dispatchEvent(new Event('input', { bubbles: true }));
          nameEl.dispatchEvent(new Event('change', { bubbles: true }));
        }
        if (sizeEl) {
          sizeEl.value = '4';
          sizeEl.dispatchEvent(new Event('change', { bubbles: true }));
        }
        if (roomEl) {
          roomEl.value = ${JSON.stringify(roomId)};
          roomEl.dispatchEvent(new Event('input', { bubbles: true }));
          roomEl.dispatchEvent(new Event('change', { bubbles: true }));
        }
      })()`,
    );
    await clickButtonByPrefix(hostCdp, 'Copy Invite Link', '#pf-player-menu');
    await waitFrames(hostCdp, 2);
    const copyHud = await readCoopHud(hostCdp);
    check(
      copyHud.copyStatusVisible &&
        copyHud.copyStatusRole === 'status' &&
        copyHud.copyStatusText === 'Invite link copied' &&
        copyHud.lastCopiedUrl.includes(`room=${roomId}`) &&
        !copyHud.lastCopiedUrl.includes('spectator=1'),
      `Expected Copy Invite Link to surface role="status" feedback and ?room=${roomId}, got visible=${copyHud.copyStatusVisible} role="${copyHud.copyStatusRole}" text="${copyHud.copyStatusText}" url="${copyHud.lastCopiedUrl}"`,
    );

    await clickButtonByPrefix(hostCdp, 'Join Co-op', '#pf-player-menu');
    await pollCoopCondition(
      async () => {
        const h = await readCoopHud(hostCdp);
        return h.rosterVisible && h.coopStatusText.includes('#1 host') ? h : null;
      },
      8000,
      'Host Co-op Slot #1 connection',
    );
    await setMenuPopover(hostCdp, false);
    await ensurePaused(hostCdp);

    const hostPausedHud = await pollCoopCondition(
      async () => {
        const h = await readCoopHud(hostCdp);
        return h.matchState === 'paused' && h.stateText === 'Paused by Atlas' ? h : null;
      },
      4000,
      'Host "Paused by Atlas" state pill',
    );
    check(
      hostPausedHud.stateVisible && hostPausedHud.stateText === 'Paused by Atlas',
      `Expected state pill "Paused by Atlas", got "${hostPausedHud.stateText}"`,
    );

    // 2. Guest ("Lyra") joins Slot #2 and Spectator joins via ?room=<id>&spectator=1
    guestTab = await openExtraTab(chrome.debugPort, attachCdpMonitors);
    await guestTab.cdp.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: dpr,
      mobile: false,
    });
    await guestTab.cdp.send('Page.navigate', { url });
    await waitForSimReady(guestTab.cdp, 0);
    await setMenuPopover(guestTab.cdp, true);
    await evalJs(
      guestTab.cdp,
      `(() => {
        const nameEl = document.getElementById('pf-coop-name-input');
        const roomEl = document.getElementById('pf-coop-room-input');
        if (nameEl) {
          nameEl.value = 'Lyra';
          nameEl.dispatchEvent(new Event('input', { bubbles: true }));
          nameEl.dispatchEvent(new Event('change', { bubbles: true }));
        }
        if (roomEl) {
          roomEl.value = ${JSON.stringify(roomId)};
          roomEl.dispatchEvent(new Event('input', { bubbles: true }));
          roomEl.dispatchEvent(new Event('change', { bubbles: true }));
        }
      })()`,
    );
    await clickButtonByPrefix(guestTab.cdp, 'Join Co-op', '#pf-player-menu');

    specTab = await openExtraTab(chrome.debugPort, attachCdpMonitors);
    await specTab.cdp.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: dpr,
      mobile: false,
    });
    const sep = url.includes('?') ? '&' : '?';
    await specTab.cdp.send('Page.navigate', {
      url: `${url}${sep}room=${encodeURIComponent(roomId)}&spectator=1`,
    });

    const syncedTabs = await pollCoopCondition(
      async () => {
        const [h, g, s] = await Promise.all([
          readCoopHud(hostCdp),
          readCoopHud(guestTab.cdp),
          readCoopHud(specTab.cdp),
        ]);
        const ready =
          h.rosterChips.length === 2 &&
          h.rosterText.includes('1 watching') &&
          g.rosterChips.length === 2 &&
          g.stateText === 'Paused by Atlas' &&
          s.rosterChips.length === 2 &&
          s.pauseBtnText === 'Spectating';
        return ready ? { h, g, s } : null;
      },
      10000,
      'Host + Guest + Spectator roster & pausedBySlot hydration',
      async () => {
        const [h, g, s] = await Promise.all([
          readCoopHud(hostCdp),
          readCoopHud(guestTab.cdp),
          readCoopHud(specTab.cdp),
        ]);
        return JSON.stringify({
          h: { chips: h.rosterChips.length, roster: h.rosterText, status: h.coopStatusText, state: h.stateText, err: h.errText },
          g: { chips: g.rosterChips.length, roster: g.rosterText, status: g.coopStatusText, state: g.stateText, err: g.errText },
          s: { chips: s.rosterChips.length, roster: s.rosterText, status: s.coopStatusText, state: s.stateText, pause: s.pauseBtnText, err: s.errText },
        });
      },
    );
    await setMenuPopover(guestTab.cdp, false);

    check(
      syncedTabs.h.rosterText.includes('(2/4)') &&
        syncedTabs.h.rosterText.includes('Atlas') &&
        syncedTabs.h.rosterText.includes('Host') &&
        syncedTabs.h.rosterText.includes('Lyra') &&
        syncedTabs.h.rosterText.includes('+2 open') &&
        syncedTabs.h.rosterText.includes('1 watching') &&
        syncedTabs.h.rosterChips[0]?.color.startsWith('#') &&
        syncedTabs.h.rosterChips[1]?.color.startsWith('#') &&
        syncedTabs.h.rosterChips[0]?.color !== syncedTabs.h.rosterChips[1]?.color,
      `Expected 4-player roster with distinct slot colors, Atlas/Lyra, +2 open & 1 watching, got "${syncedTabs.h.rosterText}" chips=${JSON.stringify(syncedTabs.h.rosterChips)}`,
    );
    check(
      syncedTabs.s.pauseBtnText === 'Spectating' &&
        syncedTabs.s.pauseBtnDisabled &&
        syncedTabs.s.allBuildDisabled &&
        syncedTabs.s.stateText === 'Paused by Atlas',
      `Expected read-only Spectator HUD ("Spectating" disabled pause, disabled hotbar, "Paused by Atlas"), got pause="${syncedTabs.s.pauseBtnText}" disabled=${syncedTabs.s.pauseBtnDisabled} buildDisabled=${syncedTabs.s.allBuildDisabled} state="${syncedTabs.s.stateText}"`,
    );

    // Check role-aware reset gating on Guest & Spectator + >=12px font legibility on roster
    await setMenuPopover(guestTab.cdp, true);
    await setMenuPopover(specTab.cdp, true);
    const [hostFullHud, guestMenuHud, specMenuHud] = await Promise.all([
      readHud(hostCdp),
      readCoopHud(guestTab.cdp),
      readCoopHud(specTab.cdp),
    ]);
    check(
      hostFullHud.minVisibleFontPx >= 11.99,
      `Expected Co-op roster HUD min visible font >= 12px, got ${hostFullHud.minVisibleFontPx}px (${hostFullHud.minVisibleFontSample})`,
    );
    check(
      guestMenuHud.menuResetDisabled && specMenuHud.menuResetDisabled,
      `Expected Guest & Spectator Menu Retry/New Seed disabled (no silent kick to Solo), got guest=${guestMenuHud.menuResetDisabled} spec=${specMenuHud.menuResetDisabled}`,
    );
    await setMenuPopover(guestTab.cdp, false);
    await setMenuPopover(specTab.cdp, false);

    // Spectator canvas keyboard hotkeys (1-8 / X / Space) must remain blocked (no build ghost or rejection badge)
    await pressKey(specTab.cdp, '3', 'Digit3', 51);
    await pressKey(specTab.cdp, 'x', 'KeyX', 88);
    const specFrame = await readHudSafeFrame(specTab.cdp, width, height, 80);
    await mouseClick(specTab.cdp, specFrame.coreX, specFrame.coreY, 'left');
    await waitFrames(specTab.cdp, 3);
    const specAfterKeyHud = await readHud(specTab.cdp);
    check(
      specAfterKeyHud.pressedHotbarCount === 0 &&
        !specAfterKeyHud.placementBadgeVisible,
      `Expected Spectator canvas hotkeys to stay read-only without arming tools or pulsing badges (pressed=${specAfterKeyHud.pressedHotbarCount}, badgeVis=${specAfterKeyHud.placementBadgeVisible}, text="${specAfterKeyHud.placementBadgeText}")`,
    );

    // 3. Live paused blueprint sync, soft-reserved credits, Guest hover inspection ("Planned by Atlas"),
    //    teammate hover cursor relay, and 0%-burn right-click cancel-on-undo
    const safeFrame = await readHudSafeFrame(hostCdp, width, height, 80);
    const hostBasePng = await capturePng(hostCdp);
    const tilePx = safeFrame.tileCssPx;
    const bpPt = findOpenTerrainPoint(hostBasePng, width, height, [
      { x: Math.round(safeFrame.coreX + 4 * tilePx), y: safeFrame.coreY },
      { x: Math.round(safeFrame.coreX - 4 * tilePx), y: safeFrame.coreY },
      { x: safeFrame.coreX, y: Math.round(safeFrame.coreY + 4 * tilePx) },
      { x: safeFrame.coreX, y: Math.round(safeFrame.coreY - 4 * tilePx) },
    ]);
    assert(bpPt !== null, 'Could not locate open tile near Core for Co-op paused blueprint test');

    const guestBeforeBpPng = await capturePng(guestTab.cdp);
    const openBeforeOnGuest = countPixelsNearCss(
      guestBeforeBpPng,
      bpPt.x,
      bpPt.y,
      width,
      height,
      6,
      isOpenTerrain,
    );

    await clickButtonByPrefix(hostCdp, '2: Relay Pylon');
    await mouseClick(hostCdp, bpPt.x, bpPt.y, 'left');
    // Move Host cursor to an opposite tile to exercise ephemeral WS_C2S_CURSOR -> WS_S2C_PEER_CURSOR relay
    await hostCdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: Math.round(safeFrame.coreX - 5 * tilePx),
      y: Math.round(safeFrame.coreY - 3 * tilePx),
      button: 'none',
      buttons: 0,
    });

    const afterBpTabs = await pollCoopCondition(
      async () => {
        const [h, g, s] = await Promise.all([
          readCoopHud(hostCdp),
          readCoopHud(guestTab.cdp),
          readCoopHud(specTab.cdp),
        ]);
        return h.creditsFull.includes('plan') &&
          g.creditsFull.includes('plan') &&
          s.creditsFull.includes('plan')
          ? { h, g, s }
          : null;
      },
      4000,
      'Paused blueprint soft-reserved credit broadcast across Host, Guest, and Spectator',
    );
    await waitFrames(guestTab.cdp, 4);
    const guestWithBpPng = await capturePng(guestTab.cdp);
    const openDuringBpOnGuest = countPixelsNearCss(
      guestWithBpPng,
      bpPt.x,
      bpPt.y,
      width,
      height,
      6,
      isOpenTerrain,
    );
    check(
      afterBpTabs.g.creditsFull.includes('plan ·') &&
        afterBpTabs.g.creditsFull.includes('left)') &&
        openDuringBpOnGuest.matches < openBeforeOnGuest.matches - 8,
      `Expected Guest to render paused Relay Pylon blueprint silhouette & soft-reserved credits, credits="${afterBpTabs.g.creditsFull}" openPxBefore=${openBeforeOnGuest.matches} openPxDuring=${openDuringBpOnGuest.matches}`,
    );

    // Hover the paused blueprint on Guest -> Hover Inspector identifies "Relay Pylon" & "Planned by Atlas"
    await guestTab.cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: bpPt.x,
      y: bpPt.y,
      button: 'none',
      buttons: 0,
    });
    await waitFrames(guestTab.cdp, 4);
    const guestInspectBp = await readCoopHud(guestTab.cdp);
    check(
      guestInspectBp.inspectorVisible &&
        guestInspectBp.inspectorTitle === 'Relay Pylon' &&
        guestInspectBp.inspectorBadge === 'PLANNED · PAUSED' &&
        guestInspectBp.inspectorText.includes('Planned by Atlas'),
      `Expected Guest hover inspector on paused blueprint to show "Relay Pylon" / "PLANNED · PAUSED" / "Planned by Atlas", got vis=${guestInspectBp.inspectorVisible} title="${guestInspectBp.inspectorTitle}" badge="${guestInspectBp.inspectorBadge}" text="${guestInspectBp.inspectorText}"`,
    );

    // Host right-clicks the same paused tile -> cancels queued blueprint across all tabs with 0% credit burn
    await mouseClick(hostCdp, bpPt.x, bpPt.y, 'right');
    const afterUndoTabs = await pollCoopCondition(
      async () => {
        const [h, g, s] = await Promise.all([
          readCoopHud(hostCdp),
          readCoopHud(guestTab.cdp),
          readCoopHud(specTab.cdp),
        ]);
        return !h.creditsFull.includes('plan') &&
          !g.creditsFull.includes('plan') &&
          !s.creditsFull.includes('plan') &&
          g.credits === 500
          ? { h, g, s }
          : null;
      },
      4000,
      '0%-burn paused blueprint cancel-on-undo across all tabs',
    );
    check(
      afterUndoTabs.h.credits === 500 &&
        afterUndoTabs.g.credits === 500 &&
        afterUndoTabs.s.credits === 500,
      `Expected 0%-burn paused cancel-on-undo to keep team credits at 500, got h=${afterUndoTabs.h.credits} g=${afterUndoTabs.g.credits} s=${afterUndoTabs.s.credits}`,
    );

    // 4. Unpause briefly, propose rewind from Guest -> verify named banner + Cancel Rewind + Majority Approve landing PAUSED on Branch #1
    await clickButtonByPrefix(hostCdp, 'Play');
    await pollCoopCondition(
      async () => {
        const g = await readCoopHud(guestTab.cdp);
        return !g.timelinePillText.includes('0:00') ? g : null;
      },
      5000,
      'Co-op match clock advancing past 0:00s (tick >= 20)',
    );
    await clickButtonByPrefix(hostCdp, 'Pause');
    await pollCoopCondition(
      async () => ((await readCoopHud(guestTab.cdp)).matchState === 'paused' ? true : null),
      4000,
      'Paused state before rewind proposal',
    );

    await setTimelinePanel(guestTab.cdp, true);
    const scrubGuestToZeroAndPropose = async () => {
      await evalJs(
        guestTab.cdp,
        `(() => {
          const el = document.getElementById('pf-rewind-scrubber');
          if (el) {
            el.value = '0';
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
          }
        })()`,
      );
      await waitFrames(guestTab.cdp, 2);
      await clickButtonByPrefix(guestTab.cdp, 'Branch Here', '#pf-timeline-panel');
    };

    await scrubGuestToZeroAndPropose();
    const proposalTabs = await pollCoopCondition(
      async () => {
        const [h, g, s] = await Promise.all([
          readCoopHud(hostCdp),
          readCoopHud(guestTab.cdp),
          readCoopHud(specTab.cdp),
        ]);
        return h.rewindVisible && g.rewindVisible && s.rewindVisible ? { h, g, s } : null;
      },
      4000,
      'Rewind proposal banner across Host, Guest, and Spectator',
    );
    check(
      proposalTabs.h.rewindText.includes('Lyra requested rewind to 0:00') &&
        proposalTabs.h.rewindText.includes('1/2 votes') &&
        proposalTabs.h.rewindText.includes('lands paused') &&
        proposalTabs.h.rewindButtons.some((b) => b.text === 'Approve Rewind') &&
        proposalTabs.h.rewindButtons.some((b) => b.text === 'Decline') &&
        proposalTabs.g.rewindButtons.some((b) => b.text === 'Cancel Rewind') &&
        proposalTabs.s.rewindButtons.length === 0,
      `Expected named rewind banner (Host: Approve/Decline, Guest: Cancel Rewind, Spectator: 0 vote buttons), got text="${proposalTabs.h.rewindText}" hostBtns=${JSON.stringify(proposalTabs.h.rewindButtons)} guestBtns=${JSON.stringify(proposalTabs.g.rewindButtons)} specBtns=${JSON.stringify(proposalTabs.s.rewindButtons)}`,
    );

    // Guest cancels own proposal -> clears banner across all tabs
    await clickButtonByPrefix(guestTab.cdp, 'Cancel Rewind', '.pf-coop-rewind-bar');
    await pollCoopCondition(
      async () => {
        const [h, g, s] = await Promise.all([
          readCoopHud(hostCdp),
          readCoopHud(guestTab.cdp),
          readCoopHud(specTab.cdp),
        ]);
        return !h.rewindVisible && !g.rewindVisible && !s.rewindVisible ? true : null;
      },
      4000,
      'Cancelled rewind banner clearing across all tabs',
    );

    // Guest re-proposes rewind to 0:00 -> Host clicks Approve Rewind -> lands PAUSED on Branch #1 at 0:00
    await scrubGuestToZeroAndPropose();
    await pollCoopCondition(
      async () => ((await readCoopHud(hostCdp)).rewindVisible ? true : null),
      4000,
      'Re-proposed rewind banner on Host',
    );
    await clickButtonByPrefix(hostCdp, 'Approve Rewind', '.pf-coop-rewind-bar');
    const rewoundTabs = await pollCoopCondition(
      async () => {
        const [h, g, s] = await Promise.all([
          readCoopHud(hostCdp),
          readCoopHud(guestTab.cdp),
          readCoopHud(specTab.cdp),
        ]);
        return h.timelinePillText.includes('0:00 · Branch #1') &&
          g.timelinePillText.includes('0:00 · Branch #1') &&
          s.timelinePillText.includes('0:00 · Branch #1') &&
          h.matchState === 'paused'
          ? { h, g, s }
          : null;
      },
      5000,
      'Majority rewind commit to 0:00 · Branch #1 (paused)',
    );
    check(
      rewoundTabs.h.matchState === 'paused' &&
        rewoundTabs.g.matchState === 'paused' &&
        !rewoundTabs.h.rewindVisible,
      `Expected rewind commit to land paused on Branch #1 and clear rewind bar, got hState="${rewoundTabs.h.matchState}" gState="${rewoundTabs.g.matchState}"`,
    );
    await setTimelinePanel(guestTab.cdp, false);

    // 5. Guest tab closes -> named Safe-Spot disconnect banner + Offline roster chip -> Host clicks Dismiss -> Host Reset (New Seed) keeps Co-op Room & Spectator intact on Branch #2
    await guestTab.close();
    guestTab = null;

    const safeSpotHost = await pollCoopCondition(
      async () => {
        const h = await readCoopHud(hostCdp);
        return h.alertVisible && h.alertTone === 'warn' ? h : null;
      },
      5000,
      'Named disconnect Safe-Spot banner on Host',
    );
    const lyraChipAfterClose = safeSpotHost.rosterChips.find((c) => c.text.includes('Lyra'));
    check(
      safeSpotHost.alertText.includes('Lyra disconnected at') &&
        safeSpotHost.alertText.includes('Safe-Spot') &&
        safeSpotHost.alertButtons.includes('Dismiss') &&
        lyraChipAfterClose?.connected === 'false' &&
        lyraChipAfterClose?.text.includes('Offline'),
      `Expected named Safe-Spot banner with Dismiss & Offline roster chip for Lyra, got alert="${safeSpotHost.alertText}" btns=${JSON.stringify(safeSpotHost.alertButtons)} chip=${JSON.stringify(lyraChipAfterClose)}`,
    );

    await clickButtonByPrefix(hostCdp, 'Dismiss', '.pf-coop-alert-bar');
    await pollCoopCondition(
      async () => (!(await readCoopHud(hostCdp)).alertVisible ? true : null),
      4000,
      'Safe-Spot banner dismissal on Host',
    );

    // Host clicks New Seed inside Menu -> atomic WS_C2S_HOST_RESET / WS_S2C_ROOM_RESET (Branch #2, 0:00, paused, still in Co-op!)
    await setMenuPopover(hostCdp, true);
    await clickButtonByPrefix(hostCdp, 'New Seed', '#pf-player-menu');
    const resetTabs = await pollCoopCondition(
      async () => {
        const [h, s] = await Promise.all([
          readCoopHud(hostCdp),
          readCoopHud(specTab.cdp),
        ]);
        return h.timelinePillText.includes('0:00 · Branch #2') &&
          s.timelinePillText.includes('0:00 · Branch #2') &&
          h.rosterVisible &&
          s.rosterVisible
          ? { h, s }
          : null;
      },
      5000,
      'Atomic Host Reset to Branch #2 across Host and Spectator',
    );
    check(
      resetTabs.h.matchState === 'paused' &&
        resetTabs.h.errText === '' &&
        resetTabs.s.errText === '' &&
        resetTabs.s.pauseBtnText === 'Spectating',
      `Expected Host Reset to keep Host & Spectator connected in Co-op on Branch #2 paused without errors, got hState="${resetTabs.h.matchState}" hErr="${resetTabs.h.errText}" sErr="${resetTabs.s.errText}" sPause="${resetTabs.s.pauseBtnText}"`,
    );
  } catch (err) {
    failures.push(err instanceof Error ? err.message : String(err));
  } finally {
    await guestTab?.close();
    await specTab?.close();
  }

  return {
    name: 'Multi-Tab Co-op Room Sizing (4P), Spectator, Paused Blueprints, Rewind/Safe-Spot & Host Reset',
    failures,
  };
}

async function dispatchTouch(cdp, type, points) {
  await cdp.send('Input.dispatchTouchEvent', {
    type,
    touchPoints: points.map((p) => ({
      x: Math.round(p.x),
      y: Math.round(p.y),
      id: p.id,
      radiusX: 10,
      radiusY: 10,
      force: 1,
    })),
  });
}

async function runWave52mMobileLandscapeScenario(cdp, url) {
  const failures = [];
  const check = (cond, msg) => {
    if (!cond) failures.push(msg);
  };
  const width = 844;
  const height = 390;
  const dpr = 3;
  let backend = '';
  let corePx = 0;

  try {
    await cdp.send('Emulation.setTouchEmulationEnabled', {
      enabled: true,
      maxTouchPoints: 5,
    });
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: dpr,
      mobile: true,
      screenOrientation: { type: 'landscapePrimary', angle: 90 },
    });

    await cdp.send('Page.navigate', { url });
    await waitForSimReady(cdp, 0);
    await waitFrames(cdp, 6);

    const initialHud = await readHud(cdp);
    backend = initialHud.backend;

    // 1. Verify DPR-2 clamp at deviceScaleFactor=3, coarse/no-hover CSS, compact landscape HUD & unclipped Ready card
    const mobileMetrics = await evalJs(
      cdp,
      `(() => {
        const canvas = document.querySelector('.pf-stage canvas');
        const cRect = canvas ? canvas.getBoundingClientRect() : { width: 0, height: 0 };
        const cStyle = canvas ? getComputedStyle(canvas) : null;
        const toolbar = document.querySelector('.pf-hotbar-toolbar');
        const tbStyle = toolbar ? getComputedStyle(toolbar) : null;
        const firstBuildBtn = document.querySelector('.pf-hotbar-toolbar button[data-building-id]');
        const firstBuildRect = firstBuildBtn ? firstBuildBtn.getBoundingClientRect() : null;
        const kbdEl = document.querySelector('.pf-kbd');
        const kbdDisplay = kbdEl ? getComputedStyle(kbdEl).display : '';
        const roleEl = document.querySelector('.pf-blueprint-role');
        const roleText = roleEl ? (roleEl.textContent ?? '').trim() : '';
        const nudge = document.querySelector('.pf-portrait-nudge');
        const nudgeRect = nudge ? nudge.getBoundingClientRect() : null;
        const readyCard = document.querySelector('.pf-ready-card');
        const readyRect = readyCard ? readyCard.getBoundingClientRect() : null;
        const topBar = document.querySelector('.pf-top-bar');
        const topRect = topBar ? topBar.getBoundingClientRect() : null;
        return {
          dpr: window.devicePixelRatio,
          canvasPixelW: canvas instanceof HTMLCanvasElement ? canvas.width : 0,
          canvasPixelH: canvas instanceof HTMLCanvasElement ? canvas.height : 0,
          canvasCssW: Math.round(cRect.width),
          canvasCssH: Math.round(cRect.height),
          canvasTouchAction: cStyle?.touchAction ?? '',
          canvasUserSelect: cStyle?.userSelect ?? '',
          coarseMatch: window.matchMedia('(pointer: coarse) and (hover: none)').matches,
          shortLandscapeMatch: window.matchMedia('(max-height: 500px) and (orientation: landscape)').matches,
          toolbarTouchAction: tbStyle?.touchAction ?? '',
          toolbarOverflowX: tbStyle?.overflowX ?? '',
          buildBtnHeight: firstBuildRect ? Math.round(firstBuildRect.height) : 0,
          kbdDisplay,
          roleText,
          nudgeHeight: nudgeRect ? Math.round(nudgeRect.height) : 0,
          readyRect: readyRect
            ? {
                left: readyRect.left,
                top: readyRect.top,
                right: readyRect.right,
                bottom: readyRect.bottom,
                height: readyRect.height,
              }
            : null,
          topBarHeight: topRect ? Math.round(topRect.height) : 0,
        };
      })()`,
    );

    const safeFrame = await readHudSafeFrame(cdp, width, height, 80);
    check(
      mobileMetrics.dpr === 3 &&
        mobileMetrics.canvasCssW === width &&
        mobileMetrics.canvasCssH === height &&
        mobileMetrics.canvasPixelW === width * 2 &&
        mobileMetrics.canvasPixelH === height * 2,
      `Expected deviceScaleFactor=3 clamped to DPR-2 backing buffer (${width * 2}x${height * 2}), got dpr=${mobileMetrics.dpr} css=${mobileMetrics.canvasCssW}x${mobileMetrics.canvasCssH} px=${mobileMetrics.canvasPixelW}x${mobileMetrics.canvasPixelH}`,
    );
    check(
      mobileMetrics.coarseMatch && mobileMetrics.shortLandscapeMatch,
      `Expected coarse+no-hover & short-landscape media queries to match on 844x390 mobile, got coarse=${mobileMetrics.coarseMatch} shortLandscape=${mobileMetrics.shortLandscapeMatch}`,
    );
    check(
      mobileMetrics.kbdDisplay === 'none',
      `Expected .pf-kbd badges hidden on coarse/no-hover devices, got display="${mobileMetrics.kbdDisplay}"`,
    );
    check(
      mobileMetrics.canvasTouchAction === 'none' && mobileMetrics.canvasUserSelect === 'none',
      `Expected canvas touch-action:none and user-select:none, got touchAction="${mobileMetrics.canvasTouchAction}" userSelect="${mobileMetrics.canvasUserSelect}"`,
    );
    check(
      mobileMetrics.toolbarTouchAction.includes('pan-x') &&
        mobileMetrics.toolbarOverflowX === 'auto' &&
        mobileMetrics.buildBtnHeight >= 44,
      `Expected single-row pan-x Build Deck with >=44px touch targets, got touchAction="${mobileMetrics.toolbarTouchAction}" overflowX="${mobileMetrics.toolbarOverflowX}" btnH=${mobileMetrics.buildBtnHeight}`,
    );
    check(
      mobileMetrics.roleText.length > 0 && initialHud.blueprintSpecName === '1: Wall',
      `Expected compact touch spec cue showing selected building name & role, got name="${initialHud.blueprintSpecName}" role="${mobileMetrics.roleText}"`,
    );
    check(
      safeFrame.safeH >= 180 && mobileMetrics.topBarHeight <= 60,
      `Expected slim landscape HUD with >=180px safe arena height and <=60px top bar, got safeH=${safeFrame.safeH} topBarH=${mobileMetrics.topBarHeight}`,
    );
    check(
      mobileMetrics.readyRect !== null &&
        mobileMetrics.readyRect.top >= 0 &&
        mobileMetrics.readyRect.bottom <= height &&
        mobileMetrics.readyRect.left >= 0 &&
        mobileMetrics.readyRect.right <= width,
      `Expected Ready card unclipped inside 844x390 viewport, got ${JSON.stringify(mobileMetrics.readyRect)}`,
    );
    check(
      mobileMetrics.nudgeHeight === 0,
      `Expected portrait nudge hidden in landscape, got height=${mobileMetrics.nudgeHeight}`,
    );

    // 2. Rotate to portrait (390x844) -> verify dismissible portrait nudge -> dismiss -> rotate back to 844x390
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: height,
      height: width,
      deviceScaleFactor: dpr,
      mobile: true,
      screenOrientation: { type: 'portraitPrimary', angle: 0 },
    });
    await evalJs(cdp, `window.dispatchEvent(new Event('orientationchange'));`);
    await waitFrames(cdp, 6);

    const portraitCheck = await evalJs(
      cdp,
      `(() => {
        const nudge = document.querySelector('.pf-portrait-nudge');
        const r = nudge ? nudge.getBoundingClientRect() : null;
        return {
          visible: r !== null && r.height > 0,
          height: r ? Math.round(r.height) : 0,
          dismissed: nudge?.getAttribute('data-dismissed') ?? '',
        };
      })()`,
    );
    check(
      portraitCheck.visible && portraitCheck.dismissed === 'false',
      `Expected portrait-orientation nudge visible at 390x844, got ${JSON.stringify(portraitCheck)}`,
    );

    await clickButtonByPrefix(cdp, 'Dismiss', '.pf-portrait-nudge');
    await waitFrames(cdp, 3);
    const portraitDismissed = await evalJs(
      cdp,
      `(() => {
        const nudge = document.querySelector('.pf-portrait-nudge');
        const r = nudge ? nudge.getBoundingClientRect() : null;
        return {
          height: r ? Math.round(r.height) : 0,
          dismissed: nudge?.getAttribute('data-dismissed') ?? '',
        };
      })()`,
    );
    check(
      portraitDismissed.height === 0 && portraitDismissed.dismissed === 'true',
      `Expected portrait nudge to stay dismissed after clicking Dismiss, got ${JSON.stringify(portraitDismissed)}`,
    );

    // Rotate back to 844x390 landscape and confirm refit
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: dpr,
      mobile: true,
      screenOrientation: { type: 'landscapePrimary', angle: 90 },
    });
    await evalJs(cdp, `window.dispatchEvent(new Event('orientationchange'));`);
    await waitFrames(cdp, 8);

    // Start match and capture baseline Core pixels
    await clickButtonByPrefix(cdp, 'Start Wave Timer', '.pf-ready-card');
    await waitForSimReady(cdp, 1);
    await ensurePaused(cdp);
    await waitFrames(cdp, 4);

    const postRotateFrame = await readHudSafeFrame(cdp, width, height, 80);
    const prePinchPng = await capturePng(cdp);
    const prePinchCore = countPixelsNearCss(
      prePinchPng,
      postRotateFrame.coreX,
      postRotateFrame.coreY,
      width,
      height,
      14,
      isCoreCyan,
    );
    corePx = prePinchCore.matches;
    check(
      prePinchCore.matches >= 12,
      `Expected Core cyan pixels visible after landscape rotation refit at (${postRotateFrame.coreX}, ${postRotateFrame.coreY}), matched ${prePinchCore.matches}`,
    );

    // 3. Touch build deck selection -> compact touch spec cue active (and no sticky desktop hover card)
    const pulseBtnBox = await evalJs(
      cdp,
      `(() => {
        const btn = document.querySelector('.pf-hotbar-toolbar button[data-building-id="5"]');
        if (!btn) return null;
        btn.scrollIntoView({ inline: 'center', block: 'nearest' });
        const r = btn.getBoundingClientRect();
        return { x: r.left + r.width * 0.5, y: r.top + r.height * 0.5 };
      })()`,
    );
    check(pulseBtnBox !== null, 'Expected Pulse turret hotbar button on mobile build deck');
    if (pulseBtnBox !== null) {
      await dispatchTouch(cdp, 'touchStart', [{ id: 1, x: pulseBtnBox.x, y: pulseBtnBox.y }]);
      await dispatchTouch(cdp, 'touchEnd', []);
      await waitFrames(cdp, 4);
      const afterTouchSelect = await evalJs(
        cdp,
        `(() => ({
          specName: document.querySelector('.pf-blueprint-name')?.textContent?.trim() ?? '',
          specRole: document.querySelector('.pf-blueprint-role')?.textContent?.trim() ?? '',
          touchCue: document.querySelector('.pf-blueprint-strip')?.getAttribute('data-touch-cue') ?? '',
          hoverCardVisible: document.querySelector('.pf-hotbar-card')?.getAttribute('data-visible') ?? '',
        }))()`,
      );
      check(
        afterTouchSelect.specName.includes('Pulse') &&
          afterTouchSelect.specRole.length > 0 &&
          afterTouchSelect.touchCue === 'true' &&
          afterTouchSelect.hoverCardVisible === 'false',
        `Expected touch-selected build spec cue without sticky hover card, got ${JSON.stringify(afterTouchSelect)}`,
      );
    }

    // Re-select 1: Wall for pinch & tap tests
    await clickButtonByPrefix(cdp, '1: Wall');
    await waitFrames(cdp, 3);

    // 4. 2-finger pinch-zoom in 'place' mode -> 0 accidental placements (even when finger-1 lands first!)
    const beforePinchHud = await readHud(cdp);
    const f1StartX = postRotateFrame.coreX - 42;
    const f2StartX = postRotateFrame.coreX + 42;
    const pinchY = postRotateFrame.coreY;

    // Finger 1 lands first on an open tile near Core
    await dispatchTouch(cdp, 'touchStart', [{ id: 1, x: f1StartX, y: pinchY }]);
    await new Promise((r) => setTimeout(r, 30));
    // Finger 2 lands for pinch
    await dispatchTouch(cdp, 'touchStart', [
      { id: 1, x: f1StartX, y: pinchY },
      { id: 2, x: f2StartX, y: pinchY },
    ]);
    // Spread fingers outward to zoom in ~2x
    for (let step = 1; step <= 4; step++) {
      const spread = step * 18;
      await dispatchTouch(cdp, 'touchMove', [
        { id: 1, x: f1StartX - spread, y: pinchY },
        { id: 2, x: f2StartX + spread, y: pinchY },
      ]);
      await waitFrames(cdp, 2);
    }
    // Lift finger 2, wait briefly, then lift finger 1 (staggered lift must still emit 0 builds)
    await dispatchTouch(cdp, 'touchEnd', [{ id: 1, x: f1StartX - 72, y: pinchY }]);
    await new Promise((r) => setTimeout(r, 25));
    await dispatchTouch(cdp, 'touchEnd', []);
    await waitFrames(cdp, 4);

    await stepTicks(cdp, 2);
    const afterPinchHud = await readHud(cdp);
    const postPinchPng = await capturePng(cdp);
    const postPinchCore = countPixelsNearCss(
      postPinchPng,
      postRotateFrame.coreX,
      postRotateFrame.coreY,
      width,
      height,
      36,
      isCoreCyan,
    );
    check(
      afterPinchHud.walls === beforePinchHud.walls &&
        afterPinchHud.credits === beforePinchHud.credits &&
        !afterPinchHud.creditsFull.includes('plan'),
      `Expected 2-finger pinch in place mode to commit 0 accidental builds, got walls ${beforePinchHud.walls}->${afterPinchHud.walls}, credits ${beforePinchHud.credits}->${afterPinchHud.credits} ("${afterPinchHud.creditsFull}")`,
    );
    check(
      postPinchCore.matches > prePinchCore.matches * 1.35,
      `Expected 2-finger spread pinch to zoom in on Core (prePinchPx=${prePinchCore.matches}, postPinchPx=${postPinchCore.matches})`,
    );

    // 5. Tap-slop test: >10px swipe in place mode commits 0 builds; <10px tap commits 1 Wall
    const wallCandidates = [
      { x: postRotateFrame.coreX + 44, y: postRotateFrame.coreY },
      { x: postRotateFrame.coreX - 44, y: postRotateFrame.coreY },
      { x: postRotateFrame.coreX, y: postRotateFrame.coreY + 38 },
      { x: postRotateFrame.coreX + 44, y: postRotateFrame.coreY + 32 },
    ];
    const openPt = findOpenTerrainPoint(postPinchPng, width, height, wallCandidates, isBuildableFloor);
    check(openPt !== null, 'Expected open buildable terrain tile near zoomed Core on mobile');
    if (openPt !== null) {
      // Swipe 24px (>= 10px slop) -> 0 builds
      await dispatchTouch(cdp, 'touchStart', [{ id: 3, x: openPt.x, y: openPt.y }]);
      await dispatchTouch(cdp, 'touchMove', [{ id: 3, x: openPt.x + 24, y: openPt.y }]);
      await dispatchTouch(cdp, 'touchEnd', []);
      await waitFrames(cdp, 3);
      await stepTicks(cdp, 2);
      const afterSwipeHud = await readHud(cdp);
      check(
        afterSwipeHud.walls === afterPinchHud.walls &&
          !afterSwipeHud.creditsFull.includes('plan'),
        `Expected >=10px touch swipe in place mode to cancel build, got walls=${afterSwipeHud.walls} credits="${afterSwipeHud.creditsFull}"`,
      );

      // Single-finger tap with 3px jitter (< 10px slop) -> commits 1 Wall
      await dispatchTouch(cdp, 'touchStart', [{ id: 4, x: openPt.x, y: openPt.y }]);
      await dispatchTouch(cdp, 'touchMove', [{ id: 4, x: openPt.x + 3, y: openPt.y + 1 }]);
      await dispatchTouch(cdp, 'touchEnd', []);
      await waitFrames(cdp, 3);
      await stepTicks(cdp, 2);
      const afterTapHud = await readHud(cdp);
      check(
        afterTapHud.walls === afterPinchHud.walls + 1 &&
          afterTapHud.credits === afterPinchHud.credits - 10,
        `Expected <10px touch tap in place mode to place 1 Wall (-10 cr), got walls ${afterPinchHud.walls}->${afterTapHud.walls}, credits ${afterPinchHud.credits}->${afterTapHud.credits}`,
      );
    }

    // 6. 1-finger Inspect mode: tap Core to inspect, drag >=10px to pan camera
    await clickButtonByPrefix(cdp, 'Pan / Inspect', '.pf-blueprint-strip');
    await waitFrames(cdp, 3);
    const inspectModeHud = await readHud(cdp);
    check(
      inspectModeHud.blueprintSpecName === 'Inspect Mode',
      `Expected Pan / Inspect button to enter Inspect Mode, got "${inspectModeHud.blueprintSpecName}"`,
    );

    // Tap Core (<10px) -> opens Hover Inspector for Core HQ
    await dispatchTouch(cdp, 'touchStart', [
      { id: 5, x: postRotateFrame.coreX, y: postRotateFrame.coreY },
    ]);
    await dispatchTouch(cdp, 'touchEnd', []);
    await waitFrames(cdp, 4);
    const tappedInspectHud = await readHud(cdp);
    check(
      tappedInspectHud.inspectorVisible && tappedInspectHud.inspectorTitleText === 'Core HQ',
      `Expected 1-finger tap on Core in Inspect Mode to show Core HQ inspector, got vis=${tappedInspectHud.inspectorVisible} title="${tappedInspectHud.inspectorTitleText}"`,
    );

    // 1-finger drag +95px right -> pans Core right out of original center
    const coreBeforePan = countPixelsNearCss(
      await capturePng(cdp),
      postRotateFrame.coreX,
      postRotateFrame.coreY,
      width,
      height,
      14,
      isCoreCyan,
    );
    await dispatchTouch(cdp, 'touchStart', [
      { id: 6, x: postRotateFrame.coreX, y: postRotateFrame.coreY },
    ]);
    for (let step = 1; step <= 4; step++) {
      await dispatchTouch(cdp, 'touchMove', [
        { id: 6, x: postRotateFrame.coreX + step * 24, y: postRotateFrame.coreY },
      ]);
      await waitFrames(cdp, 2);
    }
    await dispatchTouch(cdp, 'touchEnd', []);
    await waitFrames(cdp, 4);

    const postPanPng = await capturePng(cdp);
    const coreAtOldCenter = countPixelsNearCss(
      postPanPng,
      postRotateFrame.coreX,
      postRotateFrame.coreY,
      width,
      height,
      14,
      isCoreCyan,
    );
    const coreAtShiftedCenter = countPixelsNearCss(
      postPanPng,
      postRotateFrame.coreX + 96,
      postRotateFrame.coreY,
      width,
      height,
      20,
      isCoreCyan,
    );
    check(
      coreBeforePan.matches >= 12 &&
        coreAtOldCenter.matches < coreBeforePan.matches * 0.5 &&
        coreAtShiftedCenter.matches >= 12,
      `Expected 1-finger Inspect drag (+96px) to pan Core cleanly (before=${coreBeforePan.matches}, oldCenter=${coreAtOldCenter.matches}, shifted=${coreAtShiftedCenter.matches})`,
    );

    // 7. Solo visibilitychange auto-pause (hidden -> pauses live solo match cleanly)
    await clickButtonByPrefix(cdp, 'Play');
    await waitFrames(cdp, 6);
    const liveBeforeHide = await readHud(cdp);
    check(
      liveBeforeHide.matchState === 'live' || liveBeforeHide.matchState === 'combat',
      `Expected solo match live before visibilitychange test, got matchState="${liveBeforeHide.matchState}"`,
    );
    await evalJs(
      cdp,
      `(() => {
        Object.defineProperty(document, 'visibilityState', {
          configurable: true,
          get: () => 'hidden',
        });
        document.dispatchEvent(new Event('visibilitychange'));
        delete document.visibilityState;
      })()`,
    );
    await waitFrames(cdp, 6);
    const pausedAfterHide = await readHud(cdp);
    check(
      pausedAfterHide.matchState === 'paused',
      `Expected solo match to auto-pause on document visibilityState=hidden, got matchState="${pausedAfterHide.matchState}"`,
    );

    // 8. Verify Match Dialog fits unclipped within 100dvh on 844x390 landscape phone
    await setDevDrawer(cdp, true);
    await clickButtonByPrefix(cdp, '+5k', '#pf-dev-drawer');
    await setDevDrawer(cdp, false);
    await clickButtonByPrefix(cdp, 'Play');
    const defeatDeadline = Date.now() + 20000;
    let defeatHud = await readHud(cdp);
    while (Date.now() < defeatDeadline) {
      defeatHud = await readHud(cdp);
      if (defeatHud.dialogOpen) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    const dialogBox = await evalJs(
      cdp,
      `(() => {
        const d = document.querySelector('dialog.pf-match-dialog');
        if (!(d instanceof HTMLDialogElement) || !d.open) return null;
        const r = d.getBoundingClientRect();
        const s = getComputedStyle(d);
        return {
          left: r.left,
          top: r.top,
          right: r.right,
          bottom: r.bottom,
          height: r.height,
          overflowY: s.overflowY,
        };
      })()`,
    );
    check(
      defeatHud.dialogOpen &&
        dialogBox !== null &&
        dialogBox.top >= 0 &&
        dialogBox.bottom <= height + 1 &&
        dialogBox.left >= 0 &&
        dialogBox.right <= width + 1 &&
        dialogBox.overflowY === 'auto',
      `Expected Defeat modal dialog unclipped and scrollable inside 844x390 (100dvh), got open=${defeatHud.dialogOpen} box=${JSON.stringify(dialogBox)}`,
    );
  } catch (err) {
    failures.push(err instanceof Error ? err.message : String(err));
  } finally {
    try {
      await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false });
      await cdp.send('Emulation.clearDeviceMetricsOverride');
    } catch {
      // Ignore cleanup errors if CDP closed
    }
  }

  return {
    name: 'Landscape Mobile (844x390 @3x DPR-2 clamp, compact HUD, portrait nudge, 0-build pinch, 1-finger pan & 100dvh dialog)',
    backend,
    corePx,
    failures,
  };
}

async function main() {
  const args = process.argv.slice(2);
  let externalUrl = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--url' && args[i + 1]) {
      externalUrl = args[i + 1];
      i++;
    }
  }

  const server = externalUrl ? null : await startViteServer();
  const url = externalUrl ?? server.url;
  let chrome = null;
  let cdp = null;

  const consoleErrors = [];
  const pageExceptions = [];
  const failedResponses = [];
  const auditIssues = [];

  try {
    const attachCdpMonitors = async (session) => {
      await session.send('Page.enable');
      await session.send('Runtime.enable');
      await session.send('Network.enable');
      await session.send('Performance.enable');
      await session.send('Audits.enable');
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

    chrome = await startHeadlessChrome();
    cdp = new CdpSession(chrome.wsUrl);
    await cdp.connect();
    await attachCdpMonitors(cdp);

    const scenarios = [
      {
        name: 'DPR 1.0 (1280x720)',
        width: 1280,
        height: 720,
        dpr: 1,
        testZoomPanRewind: false,
        testResize: false,
      },
      {
        name: 'HiDPI DPR 1.5 (1280x720 + zoom/pan/rewind)',
        width: 1280,
        height: 720,
        dpr: 1.5,
        testZoomPanRewind: true,
        testResize: false,
      },
      {
        name: 'HiDPI DPR 2.0 (1024x640 -> resize 1280x720)',
        width: 1024,
        height: 640,
        dpr: 2,
        testZoomPanRewind: false,
        testResize: true,
      },
    ];

    let totalFailures = 0;
    for (const sc of scenarios) {
      const result = await runScenario(cdp, url, sc);
      const status = result.failures.length === 0 ? 'PASS' : 'FAIL';
      console.log(
        `[${status}] ${result.name} | backend=${result.backend} | corePx=${result.corePx} | swarm=${result.unitPx} brk=${result.breakerPx} run=${result.runnerPx} | placedWallPx=${result.placedPx}`,
      );
      for (const f of result.failures) {
        console.error(`   - ${f}`);
        totalFailures++;
      }
    }

    const wave52bResult = await runWave52bLargeAnd1440pScenario(cdp, url);
    const wave52bStatus = wave52bResult.failures.length === 0 ? 'PASS' : 'FAIL';
    console.log(
      `[${wave52bStatus}] ${wave52bResult.name} | backend=${wave52bResult.backend} | core128Px=${wave52bResult.placedPx} | core192Px=${wave52bResult.corePx}`,
    );
    for (const f of wave52bResult.failures) {
      console.error(`   - ${f}`);
      totalFailures++;
    }

    const wave52cResult = await runWave52cCoopMultiTabScenario(
      cdp,
      chrome,
      url,
      attachCdpMonitors,
    );
    const wave52cStatus = wave52cResult.failures.length === 0 ? 'PASS' : 'FAIL';
    console.log(`[${wave52cStatus}] ${wave52cResult.name}`);
    for (const f of wave52cResult.failures) {
      console.error(`   - ${f}`);
      totalFailures++;
    }

    const wave52mResult = await runWave52mMobileLandscapeScenario(cdp, url);
    const wave52mStatus = wave52mResult.failures.length === 0 ? 'PASS' : 'FAIL';
    console.log(
      `[${wave52mStatus}] ${wave52mResult.name} | backend=${wave52mResult.backend} | corePx=${wave52mResult.corePx}`,
    );
    for (const f of wave52mResult.failures) {
      console.error(`   - ${f}`);
      totalFailures++;
    }

    if (consoleErrors.length > 0) {
      console.error(`[FAIL] Console errors (${consoleErrors.length}):`, consoleErrors);
      totalFailures += consoleErrors.length;
    }
    if (pageExceptions.length > 0) {
      console.error(`[FAIL] Uncaught exceptions (${pageExceptions.length}):`, pageExceptions);
      totalFailures += pageExceptions.length;
    }
    if (failedResponses.length > 0) {
      console.error(`[FAIL] Failed HTTP responses (${failedResponses.length}):`, failedResponses);
      totalFailures += failedResponses.length;
    }
    if (auditIssues.length > 0) {
      console.error(`[FAIL] Chrome Audits issues (${auditIssues.length}):`, auditIssues);
      totalFailures += auditIssues.length;
    }

    if (totalFailures > 0) {
      console.error(`\nBrowser verification FAILED with ${totalFailures} issue(s).`);
      process.exitCode = 1;
    } else {
      console.log(
        '\nBrowser verification PASSED (0 console errors, 0 failed requests, 0 Audits issues, audio/shake/modal Tab trap/JSHeapUsedSize verified across DPR 1.0/1.5/2.0).',
      );
    }
  } finally {
    cdp?.close();
    await chrome?.stop();
    server?.stop();
  }
}

await main();
