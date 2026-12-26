import { NET_TUNING } from '@terribleturtles/ironstep/protocol';
import type { WorkerTelemetry } from '@terribleturtles/ironstep/runtime';
import { MATCH_DEFEAT, MATCH_VICTORY, UNIT_CAP_PRESETS } from '../game/sim/config.ts';
import type { TidebreakHudState } from '../game/sim/config.ts';

export type TidebreakTool = 'wall' | 'erase' | 'beacon' | 'spawner' | 'turret';

export interface SnapshotProbeStats {
  readonly rawBytes: number;
  readonly lz4Bytes: number;
  readonly lz4Ms: number;
}

export interface BreakingPointHudCallbacks {
  readonly onSelectTool: (tool: TidebreakTool) => void;
  readonly onChangeBrush: (radius: number) => void;
  readonly onSelectUnitCap: (cap: number) => void;
  readonly onSelectEngine: (engine: 'wasm' | 'js') => void;
  readonly onToggleLz4: (enabled: boolean) => void;
  readonly onProbeSnapshot: () => void;
  readonly onTogglePause: () => void;
  readonly onRestart: () => void;
  readonly onFitCamera: () => void;
}

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] => {
  const n = document.createElement(tag);
  if (cls !== undefined) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};

const btn = (label: string, onClick: () => void, cls = 'tb-btn'): HTMLButtonElement => {
  const b = el('button', cls, label);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
};

const fmtMb = (bytes: number): string => `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;

export class BreakingPointHud {
  private readonly root: HTMLElement;
  private readonly topStatus: HTMLElement;
  private readonly coreBarFill: HTMLElement;
  private readonly coreText: HTMLElement;
  private readonly hivesText: HTMLElement;
  private readonly fluxText: HTMLElement;
  private readonly unitsText: HTMLElement;
  private readonly pauseBtn: HTMLButtonElement;
  private readonly toolBtns = new Map<TidebreakTool, HTMLButtonElement>();
  private readonly drawer: HTMLElement;
  private readonly capBtns = new Map<number, HTMLButtonElement>();
  private readonly wasmBtn: HTMLButtonElement;
  private readonly jsBtn: HTMLButtonElement;
  private readonly lz4Btn: HTMLButtonElement;
  private readonly engineNote: HTMLElement;
  private readonly metricsGrid: HTMLElement;
  private readonly overlay: HTMLElement;
  private readonly overlayTitle: HTMLElement;
  private readonly overlaySub: HTMLElement;

  private collapsed = false;
  private lz4Enabled = true;
  private activeUnitCap = 50_000;
  private requestedEngine: 'wasm' | 'js' = 'wasm';
  private probeStats: SnapshotProbeStats | null = null;

  public constructor(parent: HTMLElement, cb: BreakingPointHudCallbacks) {
    this.root = el('div', 'tb-hud');
    const top = el('header', 'tb-top');
    const brand = el('div', 'tb-brand', 'TIDEBREAK');
    this.topStatus = el('span', 'tb-pill', 'WAVE 1');
    brand.appendChild(this.topStatus);

    const vitals = el('div', 'tb-vitals');
    const coreWrap = el('div', 'tb-core-wrap');
    this.coreText = el('span', 'tb-stat', 'Core 20,000');
    const bar = el('div', 'tb-bar');
    this.coreBarFill = el('div', 'tb-bar-fill');
    bar.appendChild(this.coreBarFill);
    coreWrap.append(this.coreText, bar);
    this.hivesText = el('span', 'tb-stat', 'Hives 6/6');
    this.fluxText = el('span', 'tb-stat tb-flux', 'Flux 600');
    this.unitsText = el('span', 'tb-stat', 'Units 50,000');
    vitals.append(coreWrap, this.hivesText, this.fluxText, this.unitsText);

    const actions = el('div', 'tb-actions');
    const tools: readonly [TidebreakTool, string][] = [
      ['wall', '1 Wall'], ['erase', '2 Erase'], ['beacon', '3 Beacon'],
      ['spawner', '4 Spawner (150)'], ['turret', '5 Turret (220)'],
    ];
    for (const [id, label] of tools) {
      const b = btn(label, () => cb.onSelectTool(id));
      this.toolBtns.set(id, b);
      actions.appendChild(b);
    }
    const brushLabel = el('span', 'tb-stat', 'Brush 3');
    const slider = el('input', 'tb-slider');
    slider.type = 'range';
    slider.min = '1';
    slider.max = '6';
    slider.value = '3';
    slider.addEventListener('input', () => {
      const r = Number.parseInt(slider.value, 10) || 3;
      brushLabel.textContent = `Brush ${r}`;
      cb.onChangeBrush(r);
    });
    this.pauseBtn = btn('Pause', cb.onTogglePause);
    actions.append(
      brushLabel,
      slider,
      this.pauseBtn,
      btn('Fit', cb.onFitCamera),
      btn('Restart', cb.onRestart, 'tb-btn tb-btn-warn'),
      btn('Breaking-Point HUD', () => this.toggleDrawer(), 'tb-btn tb-btn-accent'),
    );
    top.append(brand, vitals, actions);

    this.drawer = el('aside', 'tb-drawer');
    this.drawer.appendChild(el('div', 'tb-drawer-head', 'Breaking-Point Telemetry (512x512)'));
    const capRow = el('div', 'tb-row');
    capRow.appendChild(el('span', 'tb-lbl', 'Units:'));
    for (const cap of UNIT_CAP_PRESETS) {
      const b = btn(`${cap / 1000}k`, () => {
        this.activeUnitCap = cap;
        this.syncHighlights();
        cb.onSelectUnitCap(cap);
      });
      this.capBtns.set(cap, b);
      capRow.appendChild(b);
    }

    const rtRow = el('div', 'tb-row');
    rtRow.appendChild(el('span', 'tb-lbl', 'Core:'));
    this.wasmBtn = btn('Rust/WASM', () => {
      this.requestedEngine = 'wasm';
      this.syncHighlights();
      cb.onSelectEngine('wasm');
    });
    this.jsBtn = btn('Pure TS', () => {
      this.requestedEngine = 'js';
      this.syncHighlights();
      cb.onSelectEngine('js');
    });
    this.lz4Btn = btn('LZ4: ON', () => {
      this.lz4Enabled = !this.lz4Enabled;
      this.lz4Btn.textContent = this.lz4Enabled ? 'LZ4: ON' : 'LZ4: OFF';
      this.lz4Btn.classList.toggle('tb-btn-active', this.lz4Enabled);
      cb.onToggleLz4(this.lz4Enabled);
    }, 'tb-btn tb-btn-active');
    rtRow.append(this.wasmBtn, this.jsBtn, this.lz4Btn, btn('Measure Snap', cb.onProbeSnapshot));

    this.engineNote = el('div', 'tb-note', 'Booting worker...');
    this.metricsGrid = el('div', 'tb-metrics');
    this.drawer.append(
      capRow,
      rtRow,
      this.engineNote,
      this.metricsGrid,
      el('div', 'tb-help', 'LMB: paint/place · RMB: rally beacon · WASD/MMB: pan · Wheel: zoom · H: HUD'),
    );

    this.overlay = el('div', 'tb-overlay tb-hidden');
    const card = el('div', 'tb-overlay-card');
    this.overlayTitle = el('h2', 'tb-overlay-title', 'VICTORY');
    this.overlaySub = el('p', 'tb-overlay-sub', '');
    card.append(this.overlayTitle, this.overlaySub, btn('Restart Match [R]', cb.onRestart, 'tb-btn tb-btn-accent'));
    this.overlay.appendChild(card);

    this.root.append(top, this.drawer, this.overlay);
    parent.appendChild(this.root);
    this.setTool('wall');
    this.syncHighlights();
  }

  public setTool(tool: TidebreakTool): void {
    for (const [id, b] of this.toolBtns) b.classList.toggle('tb-btn-active', id === tool);
  }

  public setPaused(paused: boolean): void {
    this.pauseBtn.textContent = paused ? 'Resume' : 'Pause';
    this.pauseBtn.classList.toggle('tb-btn-active', paused);
  }

  public toggleDrawer(): void {
    this.collapsed = !this.collapsed;
    this.drawer.classList.toggle('tb-hidden', this.collapsed);
  }

  public setProbeStats(stats: SnapshotProbeStats | null): void {
    this.probeStats = stats;
  }

  private syncHighlights(): void {
    for (const [cap, b] of this.capBtns) b.classList.toggle('tb-btn-active', cap === this.activeUnitCap);
    this.wasmBtn.classList.toggle('tb-btn-active', this.requestedEngine === 'wasm');
    this.jsBtn.classList.toggle('tb-btn-active', this.requestedEngine === 'js');
  }

  public update(hud: TidebreakHudState, telemetry: WorkerTelemetry | null, fps: number, digestRoot: number): void {
    const engine = hud.runtimeEngine ?? 'js';
    this.engineNote.textContent =
      this.requestedEngine === 'wasm' && engine === 'js'
        ? 'Pure TS fallback (.wasm absent — run build:wasm)'
        : engine === 'wasm'
          ? 'Active: Rust/WASM linear-memory core'
          : 'Active: Pure TypeScript core';

    this.topStatus.textContent = `WAVE ${hud.wave} · ${engine.toUpperCase()}`;
    const corePct = hud.coreMaxHp > 0 ? Math.max(0, Math.min(100, (hud.coreHp / hud.coreMaxHp) * 100)) : 0;
    this.coreBarFill.style.width = `${corePct.toFixed(1)}%`;
    this.coreText.textContent = `Core ${hud.coreHp.toLocaleString()}/${hud.coreMaxHp.toLocaleString()}`;
    this.hivesText.textContent = `Hives ${hud.hivesAlive}/${hud.hivesTotal}`;
    this.fluxText.textContent = `Flux ${hud.resources.toLocaleString()}`;
    this.unitsText.textContent = `Units ${hud.totalUnits.toLocaleString()} (${hud.friendlyUnits.toLocaleString()}F/${hud.enemyUnits.toLocaleString()}E)`;

    const rawBytes = this.probeStats?.rawBytes ?? hud.snapshotBytesEstimate;
    const lz4Bytes = this.probeStats?.lz4Bytes ?? Math.round(rawBytes * 0.55);
    const wireBytes = this.lz4Enabled ? lz4Bytes : rawBytes;
    const join4gSec = (wireBytes * 8) / 10_000_000;
    const culledPct = hud.totalUnits > 0 ? Math.round(((hud.totalUnits - hud.visibleUnits) / hud.totalUnits) * 100) : 0;
    const overCap = rawBytes > NET_TUNING.maxSnapshotBytes;
    const stepMs = hud.stepMs ?? telemetry?.simEmaMs ?? 0;
    const flowMs = hud.flowRebuildMs ?? 0;
    const ringBytes = telemetry?.snapshotTotalBytes ?? 0;
    const ringCap = telemetry?.maxTotalSnapshotBytes ?? 16 * 1024 * 1024;

    const rows: readonly [string, string, boolean?][] = [
      ['Step ms (20 Hz = 50 ms)', `${stepMs.toFixed(2)} ms`, stepMs > 40],
      ['FlowField rebuild', `${flowMs.toFixed(1)} ms`, flowMs > 50],
      ['PixiJS FPS', `${fps.toFixed(0)} fps`, fps < 30],
      ['Visible / Total', `${hud.visibleUnits.toLocaleString()} / ${hud.totalUnits.toLocaleString()} (${culledPct}% culled)`],
      ['Raw Snapshot', `${fmtMb(rawBytes)}${overCap ? ' (>4 MiB!)' : ''}`, overCap],
      [
        this.lz4Enabled ? 'LZ4 Snapshot' : 'Wire (LZ4 off)',
        this.probeStats !== null
          ? `${fmtMb(wireBytes)} (${Math.round((wireBytes / Math.max(1, rawBytes)) * 100)}%, ${this.probeStats.lz4Ms.toFixed(1)} ms)`
          : `${fmtMb(wireBytes)} (est.)`,
      ],
      ['4G (10 Mbps) Join', `${join4gSec.toFixed(2)} s`, join4gSec > 3],
      ['Snapshot Ring', `${fmtMb(ringBytes)} / ${fmtMb(ringCap)} (evict ${telemetry?.snapshotByteEvictions ?? 0})`],
      ['Kills / Walls', `${hud.kills.toLocaleString()} kills · ${hud.wallCount.toLocaleString()} walls`],
      ['Digest Root', `0x${(digestRoot >>> 0).toString(16).padStart(8, '0')}`],
    ];

    this.metricsGrid.textContent = '';
    for (const [k, v, warn] of rows) {
      const row = el('div', 'tb-metric-row');
      row.append(el('span', 'tb-metric-k', k), el('span', warn ? 'tb-metric-v tb-warn' : 'tb-metric-v', v));
      this.metricsGrid.appendChild(row);
    }

    const ended = hud.matchStatus === MATCH_VICTORY || hud.matchStatus === MATCH_DEFEAT;
    this.overlay.classList.toggle('tb-hidden', !ended);
    if (ended) {
      this.overlayTitle.textContent = hud.matchStatus === MATCH_VICTORY ? 'VICTORY — ALL HIVES DESTROYED' : 'DEFEAT — CORE BREACHED';
      this.overlaySub.textContent = `Wave ${hud.wave} · ${hud.kills.toLocaleString()} kills · ${hud.totalUnits.toLocaleString()} units · ${engine.toUpperCase()}`;
    }
  }

  public dispose(): void {
    this.root.remove();
  }
}
