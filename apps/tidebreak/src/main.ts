import { lz4CompressBlock } from '@terribleturtles/ironstep/protocol';
import { PresentationDriver, WorkerHost } from '@terribleturtles/ironstep/runtime';
import type { WorkerTelemetry } from '@terribleturtles/ironstep/runtime';
import { PixiTidebreakRenderer } from './game/render/tidebreakRenderer.ts';
import {
  CMD_ERASE_WALL,
  CMD_PAINT_WALL,
  CMD_PLACE_SPAWNER,
  CMD_PLACE_TURRET,
  CMD_SET_BEACON,
  DEFAULT_GRID_SIZE,
  DEFAULT_UNIT_CAP,
  TIDEBREAK_TICK_HZ,
  createDefaultTidebreakConfig,
} from './game/sim/config.ts';
import type {
  TidebreakCommand,
  TidebreakConfig,
  TidebreakHudState,
  TidebreakQueryReq,
  TidebreakQueryRes,
  TidebreakWorldDelta,
} from './game/sim/config.ts';
import { BreakingPointHud } from './ui/breakingPointHud.ts';
import type { TidebreakTool } from './ui/breakingPointHud.ts';

type TidebreakHost = WorkerHost<
  TidebreakConfig,
  TidebreakCommand,
  TidebreakWorldDelta,
  TidebreakHudState,
  TidebreakQueryReq,
  TidebreakQueryRes
>;

function mountTidebreak(): void {
  const appEl = document.getElementById('app');
  if (appEl === null) return;

  const canvasHost = document.createElement('div');
  canvasHost.className = 'tb-canvas-host';
  appEl.appendChild(canvasHost);
  const renderer = new PixiTidebreakRenderer(canvasHost);
  const listenersAc = new AbortController();
  const listenerOpts = { signal: listenersAc.signal };

  let selectedTool: TidebreakTool = 'wall';
  let brushRadius = 3;
  let activeUnitCap: number = DEFAULT_UNIT_CAP;
  let activeEngine: 'wasm' | 'js' = 'wasm';
  let paused = false;
  let matchSeed = 0x20261226;
  let seq = 0;
  let lastHud: TidebreakHudState | null = null;
  let lastTelemetry: WorkerTelemetry | null = null;
  let lastDigestRoot = 0;
  let lastFps = 60;
  let host: TidebreakHost | null = null;
  let driver: PresentationDriver<TidebreakWorldDelta, TidebreakHudState> | null = null;
  let lastVpSyncMs = 0;
  let lastProbeMs = 0;
  let probeInFlight = false;

  const keys = new Set<string>();
  let painting = false;
  let panning = false;
  let panX = 0;
  let panY = 0;
  let lastPaintKey = '';

  const toolColor = (t: TidebreakTool): number =>
    t === 'erase' ? 0xf43f5e : t === 'beacon' ? 0x22d3ee : t === 'turret' ? 0xf59e0b : 0x10b981;

  const enqueueAt = (tool: TidebreakTool, tileX: number, tileY: number): void => {
    if (host === null) return;
    const kind =
      tool === 'wall' ? CMD_PAINT_WALL
        : tool === 'erase' ? CMD_ERASE_WALL
          : tool === 'beacon' ? CMD_SET_BEACON
            : tool === 'spawner' ? CMD_PLACE_SPAWNER : CMD_PLACE_TURRET;
    seq = (seq + 1) >>> 0;
    host.enqueue({ tick: (lastHud?.tick ?? 0) + 1, seq, playerId: 1, kind, argA: tileX, argB: tileY, argC: brushRadius });
  };

  const syncViewport = (force = false): void => {
    if (host === null || host.isDisposed()) return;
    const now = performance.now();
    if (!force && now - lastVpSyncMs < 80) return;
    lastVpSyncMs = now;
    void host.query({ type: 'setViewport', viewport: renderer.getViewportRectQ10() }).catch(() => {});
  };

  const runProbe = (): void => {
    if (host === null || host.isDisposed() || probeInFlight) return;
    probeInFlight = true;
    lastProbeMs = performance.now();
    void host
      .exportState()
      .then((exp) => {
        const t0 = performance.now();
        const compressed = lz4CompressBlock(exp.snapshot);
        hud.setProbeStats({
          rawBytes: exp.snapshot.byteLength,
          lz4Bytes: compressed.byteLength,
          lz4Ms: Math.max(0, performance.now() - t0),
        });
      })
      .catch(() => {})
      .finally(() => {
        probeInFlight = false;
      });
  };

  const startSession = (engine: 'wasm' | 'js', unitCap: number, seed: number): void => {
    driver?.dispose();
    host?.dispose();
    activeEngine = engine;
    activeUnitCap = unitCap;
    matchSeed = seed >>> 0;
    paused = false;
    lastHud = null;
    lastTelemetry = null;
    hud.setPaused(false);
    hud.setProbeStats(null);

    const workerUrl = new URL('./game/worker.ts', import.meta.url);
    workerUrl.searchParams.set('engine', engine);
    const nextHost: TidebreakHost = new WorkerHost(new Worker(workerUrl, { type: 'module' }), {
      tickHz: TIDEBREAK_TICK_HZ,
      onFrame: (frame, telemetry) => {
        lastTelemetry = telemetry;
        lastDigestRoot = frame.meta.hashes.root;
        if (frame.meta.hud !== undefined) lastHud = frame.meta.hud;
      },
      onStatus: (t) => { lastTelemetry = t; },
    });
    nextHost.init(matchSeed, createDefaultTidebreakConfig(unitCap, DEFAULT_GRID_SIZE), { clockMode: 'local', paused: false });
    host = nextHost;

    const nextDriver = new PresentationDriver<TidebreakWorldDelta, TidebreakHudState>({
      source: nextHost,
      onRender: (frame, alpha) => renderer.render(frame, alpha),
      onAfterRender: (info) => {
        lastFps = info.fps;
        const speed = (info.dtMs / 16.67) * 14;
        let dx = 0;
        let dy = 0;
        if (keys.has('KeyA') || keys.has('ArrowLeft')) dx += speed;
        if (keys.has('KeyD') || keys.has('ArrowRight')) dx -= speed;
        if (keys.has('KeyW') || keys.has('ArrowUp')) dy += speed;
        if (keys.has('KeyS') || keys.has('ArrowDown')) dy -= speed;
        if (dx !== 0 || dy !== 0) {
          renderer.panByScreenDelta(dx, dy);
          syncViewport(false);
        }
        if (lastHud !== null) hud.update(lastHud, lastTelemetry, info.fps, lastDigestRoot);
        if (performance.now() - lastProbeMs > 4_000 && lastHud !== null && lastHud.tick >= 10) runProbe();
      },
    });
    driver = nextDriver;
    nextDriver.start();
    syncViewport(true);
  };

  const hud = new BreakingPointHud(appEl, {
    onSelectTool: (t) => { selectedTool = t; hud.setTool(t); },
    onChangeBrush: (r) => { brushRadius = r; },
    onSelectUnitCap: (cap) => startSession(activeEngine, cap, matchSeed),
    onSelectEngine: (eng) => startSession(eng, activeUnitCap, matchSeed),
    onToggleLz4: () => { if (lastHud !== null) hud.update(lastHud, lastTelemetry, lastFps, lastDigestRoot); },
    onProbeSnapshot: runProbe,
    onTogglePause: () => { paused = !paused; host?.setPaused(paused); hud.setPaused(paused); },
    onRestart: () => startSession(activeEngine, activeUnitCap, (matchSeed + 1) >>> 0),
    onFitCamera: () => { renderer.fitWholeArena(); syncViewport(true); },
  });

  canvasHost.addEventListener('contextmenu', (e) => e.preventDefault(), listenerOpts);
  canvasHost.addEventListener('pointerdown', (e) => {
    const rect = canvasHost.getBoundingClientRect();
    if (e.button === 1 || (e.button === 0 && e.shiftKey)) {
      panning = true;
      panX = e.clientX;
      panY = e.clientY;
      return;
    }
    const { tileX, tileY } = renderer.screenToTile(e.clientX - rect.left, e.clientY - rect.top);
    if (e.button === 2) {
      enqueueAt('beacon', tileX, tileY);
    } else if (e.button === 0) {
      painting = selectedTool === 'wall' || selectedTool === 'erase';
      lastPaintKey = `${tileX},${tileY}`;
      enqueueAt(selectedTool, tileX, tileY);
    }
  }, listenerOpts);
  window.addEventListener('pointermove', (e) => {
    const rect = canvasHost.getBoundingClientRect();
    if (panning) {
      renderer.panByScreenDelta(e.clientX - panX, e.clientY - panY);
      panX = e.clientX;
      panY = e.clientY;
      syncViewport(false);
      return;
    }
    const { tileX, tileY } = renderer.screenToTile(e.clientX - rect.left, e.clientY - rect.top);
    renderer.setBrushHover(tileX, tileY, selectedTool === 'wall' || selectedTool === 'erase' ? brushRadius : 2, toolColor(selectedTool));
    if (painting) {
      const k = `${tileX},${tileY}`;
      if (k !== lastPaintKey) {
        lastPaintKey = k;
        enqueueAt(selectedTool, tileX, tileY);
      }
    }
  }, listenerOpts);
  window.addEventListener('pointerup', () => { painting = false; panning = false; }, listenerOpts);
  canvasHost.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      const rect = canvasHost.getBoundingClientRect();
      renderer.zoomAtScreenPoint(e.deltaY < 0 ? 1.15 : 1 / 1.15, e.clientX - rect.left, e.clientY - rect.top);
      syncViewport(false);
    },
    { passive: false, signal: listenersAc.signal },
  );
  window.addEventListener('keydown', (e) => {
    keys.add(e.code);
    const toolMap: Record<string, TidebreakTool> = { Digit1: 'wall', Digit2: 'erase', Digit3: 'beacon', Digit4: 'spawner', Digit5: 'turret' };
    const mapped = toolMap[e.code];
    if (mapped !== undefined) { selectedTool = mapped; hud.setTool(mapped); }
    else if (e.code === 'Space') { e.preventDefault(); paused = !paused; host?.setPaused(paused); hud.setPaused(paused); }
    else if (e.code === 'KeyR') startSession(activeEngine, activeUnitCap, (matchSeed + 1) >>> 0);
    else if (e.code === 'KeyH') hud.toggleDrawer();
  }, listenerOpts);
  window.addEventListener('keyup', (e) => { keys.delete(e.code); }, listenerOpts);

  startSession('wasm', DEFAULT_UNIT_CAP, matchSeed);

  if (import.meta.hot !== undefined) {
    import.meta.hot.dispose(() => {
      listenersAc.abort();
      driver?.dispose();
      host?.dispose();
      hud.dispose();
      renderer.dispose();
      canvasHost.remove();
    });
  }
}

mountTidebreak();
