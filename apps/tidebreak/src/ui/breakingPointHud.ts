import { NET_TUNING } from '@terribleturtles/ironstep/protocol';
import type { WorkerTelemetry } from '@terribleturtles/ironstep/runtime';
import {
  TIDEBREAK_NETWORK_PROFILE_LIST,
  parseTidebreakNetworkProfileId,
} from '../game/net/impairment.ts';
import type {
  CatchupTransferMetrics,
  TidebreakNetworkProfileId,
} from '../game/net/impairment.ts';
import type { TidebreakRoomState } from '../game/net/tidebreakRoomClient.ts';
import { MATCH_DEFEAT, MATCH_VICTORY, UNIT_CAP_PRESETS } from '../game/sim/config.ts';
import type { TidebreakHudState } from '../game/sim/config.ts';

export type TidebreakTool =
  | 'wall'
  | 'erase'
  | 'beacon'
  | 'spawner'
  | 'turret'
  | 'bomb'
  | 'lure';

interface ToolMeta {
  readonly id: TidebreakTool;
  readonly hotkey: string;
  readonly label: string;
  readonly cost: string;
  readonly hint: string;
  readonly accent: string;
}

const TIDEBREAK_TOOLS: readonly ToolMeta[] = [
  {
    id: 'wall',
    hotkey: '1',
    label: 'Wall',
    cost: '1/tile',
    hint: 'Drag to sculpt smooth seawalls that funnel enemy tides into choke points.',
    accent: '#38bdf8',
  },
  {
    id: 'erase',
    hotkey: '2',
    label: 'Erase',
    cost: '+1 refund',
    hint: 'Drag to carve openings through walls and redirect flow.',
    accent: '#fb7185',
  },
  {
    id: 'beacon',
    hotkey: '3',
    label: 'Rally',
    cost: 'Free · RMB',
    hint: 'Click (or right-click anywhere) to pull your blue swarm into a swirling fighting ring.',
    accent: '#22d3ee',
  },
  {
    id: 'spawner',
    hotkey: '4',
    label: 'Spawner',
    cost: '150 Flux',
    hint: 'Places a friendly bio-spawner that pulses out fresh waves of cyan swarmers.',
    accent: '#10b981',
  },
  {
    id: 'turret',
    hotkey: '5',
    label: 'Turret',
    cost: '220 Flux',
    hint: 'Places a 24-tile arc turret that zaps up to 32 nearby enemies per pulse.',
    accent: '#f59e0b',
  },
  {
    id: 'bomb',
    hotkey: '6',
    label: 'Shock Bomb',
    cost: '60 Flux',
    hint: 'Click inside a wave to blast enemies and ripple a 30-tile shockwave crater.',
    accent: '#f97316',
  },
  {
    id: 'lure',
    hotkey: '7',
    label: 'Food Lure',
    cost: '40 Flux',
    hint: 'Drops a bio-bait pod that pulls enemy waves within 56 tiles off course to feast.',
    accent: '#34d399',
  },
] as const;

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
  readonly onToggleMute: () => void;
  readonly onRestart: () => void;
  readonly onFitCamera: () => void;
  readonly onJoinCoop: (roomId: string) => void;
  readonly onLeaveCoop: () => void;
  readonly onSelectNetworkProfile: (profileId: TidebreakNetworkProfileId) => void;
}

const el = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls?: string,
  text?: string,
): HTMLElementTagNameMap[K] => {
  const n = document.createElement(tag);
  if (cls !== undefined) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};

const btn = (
  label: string,
  onClick: () => void,
  cls = 'tb-btn',
): HTMLButtonElement => {
  const b = el('button', cls, label);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
};

const fmtMb = (bytes: number): string =>
  `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;

export class BreakingPointHud {
  private readonly root: HTMLElement;
  private readonly topStatus: HTMLElement;
  private readonly coopPill: HTMLElement;
  private readonly coreWrap: HTMLElement;
  private readonly coreBarFill: HTMLElement;
  private readonly coreText: HTMLElement;
  private readonly hivesText: HTMLElement;
  private readonly fluxText: HTMLElement;
  private readonly unitsText: HTMLElement;
  private readonly pauseBtn: HTMLButtonElement;
  private readonly muteBtn: HTMLButtonElement;
  private readonly toolBtns = new Map<TidebreakTool, HTMLButtonElement>();
  private readonly toyHint: HTMLElement;
  private readonly brushGroup: HTMLElement;
  private readonly drawer: HTMLElement;
  private readonly capBtns = new Map<number, HTMLButtonElement>();
  private readonly wasmBtn: HTMLButtonElement;
  private readonly jsBtn: HTMLButtonElement;
  private readonly lz4Btn: HTMLButtonElement;
  private readonly roomInput: HTMLInputElement;
  private readonly coopBtn: HTMLButtonElement;
  private readonly netSelect: HTMLSelectElement;
  private readonly engineNote: HTMLElement;
  private readonly metricsGrid: HTMLElement;
  private readonly overlay: HTMLElement;
  private readonly overlayTitle: HTMLElement;
  private readonly overlaySub: HTMLElement;

  private collapsed = false;
  private lz4Enabled = true;
  private activeUnitCap = 50_000;
  private requestedEngine: 'wasm' | 'js' = 'wasm';
  private coopActive = false;
  private probeStats: SnapshotProbeStats | null = null;
  private roomState: TidebreakRoomState | null = null;
  private catchupMetrics: CatchupTransferMetrics | null = null;
  private coopErrorNote: string | null = null;
  private coreFlashTimer: ReturnType<typeof setTimeout> | null = null;

  public constructor(parent: HTMLElement, cb: BreakingPointHudCallbacks) {
    this.root = el('div', 'tb-hud');
    const top = el('header', 'tb-top');
    const brand = el('div', 'tb-brand', 'TIDEBREAK');
    this.topStatus = el('span', 'tb-pill', 'WAVE 1');
    this.coopPill = el('span', 'tb-pill tb-pill-solo', 'SOLO');
    brand.append(this.topStatus, this.coopPill);

    const vitals = el('div', 'tb-vitals');
    this.coreWrap = el('div', 'tb-core-wrap');
    this.coreText = el('span', 'tb-stat', 'Core 20,000');
    const bar = el('div', 'tb-bar');
    this.coreBarFill = el('div', 'tb-bar-fill');
    bar.appendChild(this.coreBarFill);
    this.coreWrap.append(this.coreText, bar);
    this.hivesText = el('span', 'tb-stat', 'Hives 6/6');
    this.fluxText = el('span', 'tb-stat tb-flux', 'Flux 600');
    this.unitsText = el('span', 'tb-stat', 'Units 50,000');
    vitals.append(this.coreWrap, this.hivesText, this.fluxText, this.unitsText);

    const actions = el('div', 'tb-actions');
    this.pauseBtn = btn('Pause', cb.onTogglePause);
    this.muteBtn = btn('SFX: ON [M]', cb.onToggleMute);
    this.muteBtn.setAttribute('aria-pressed', 'false');
    actions.append(
      this.pauseBtn,
      this.muteBtn,
      btn('Fit', cb.onFitCamera),
      btn('Restart', cb.onRestart, 'tb-btn tb-btn-warn'),
      btn('Telemetry [H]', () => this.toggleDrawer(), 'tb-btn tb-btn-accent'),
    );
    top.append(brand, vitals, actions);

    const dockWrap = el('div', 'tb-dock-wrap');
    this.toyHint = el('div', 'tb-toy-hint', '');
    const dock = el('nav', 'tb-dock');
    dock.setAttribute('aria-label', 'Sandbox toys');
    for (const meta of TIDEBREAK_TOOLS) {
      const b = el('button', 'tb-toy-btn');
      b.type = 'button';
      b.title = `${meta.label} (${meta.cost}) — ${meta.hint}`;
      b.style.setProperty('--toy-accent', meta.accent);
      const topLine = el('span', 'tb-toy-top');
      topLine.append(
        el('kbd', 'tb-toy-key', meta.hotkey),
        el('span', 'tb-toy-name', meta.label),
      );
      b.append(topLine, el('span', 'tb-toy-cost', meta.cost));
      b.addEventListener('click', () => cb.onSelectTool(meta.id));
      this.toolBtns.set(meta.id, b);
      dock.appendChild(b);
    }
    this.brushGroup = el('div', 'tb-brush-group');
    const brushLabel = el('span', 'tb-brush-lbl', 'Brush 3');
    const slider = el('input', 'tb-slider');
    slider.type = 'range';
    slider.min = '1';
    slider.max = '6';
    slider.value = '3';
    slider.setAttribute('aria-label', 'Wall brush radius');
    slider.addEventListener('input', () => {
      const r = Number.parseInt(slider.value, 10) || 3;
      brushLabel.textContent = `Brush ${r}`;
      cb.onChangeBrush(r);
    });
    this.brushGroup.append(brushLabel, slider);
    dock.appendChild(this.brushGroup);
    dockWrap.append(this.toyHint, dock);

    this.drawer = el('aside', 'tb-drawer');
    this.drawer.appendChild(
      el('div', 'tb-drawer-head', 'Breaking-Point & Co-op Telemetry (512x512)'),
    );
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
    this.lz4Btn = btn(
      'LZ4: ON',
      () => {
        this.lz4Enabled = !this.lz4Enabled;
        this.syncLz4Button();
        cb.onToggleLz4(this.lz4Enabled);
      },
      'tb-btn tb-btn-active',
    );
    rtRow.append(
      this.wasmBtn,
      this.jsBtn,
      this.lz4Btn,
      btn('Measure Snap', cb.onProbeSnapshot),
    );

    const coopSection = el('div', 'tb-coop-box');
    const coopRow = el('div', 'tb-row');
    coopRow.appendChild(el('span', 'tb-lbl', '/node Room:'));
    this.roomInput = el('input', 'tb-input');
    this.roomInput.type = 'text';
    this.roomInput.value = 'tide-coop-1';
    this.roomInput.maxLength = 32;
    this.roomInput.setAttribute('aria-label', 'Co-op Room ID');
    this.coopBtn = btn(
      'Join Co-op',
      () => {
        if (this.coopActive) {
          cb.onLeaveCoop();
        } else {
          const id = this.roomInput.value.trim() || 'tide-coop-1';
          this.roomInput.value = id;
          cb.onJoinCoop(id);
        }
      },
      'tb-btn tb-btn-accent',
    );
    coopRow.append(this.roomInput, this.coopBtn);

    const netRow = el('div', 'tb-row');
    netRow.appendChild(el('span', 'tb-lbl', 'Link:'));
    this.netSelect = el('select', 'tb-select');
    this.netSelect.setAttribute('aria-label', 'Network Impairment Profile');
    for (const prof of TIDEBREAK_NETWORK_PROFILE_LIST) {
      const opt = el('option', undefined, prof.label);
      opt.value = prof.id;
      this.netSelect.appendChild(opt);
    }
    this.netSelect.addEventListener('change', () => {
      cb.onSelectNetworkProfile(
        parseTidebreakNetworkProfileId(this.netSelect.value),
      );
    });
    netRow.appendChild(this.netSelect);
    coopSection.append(coopRow, netRow);

    this.engineNote = el('div', 'tb-note', 'Booting worker...');
    this.metricsGrid = el('div', 'tb-metrics');
    this.drawer.append(
      capRow,
      rtRow,
      coopSection,
      this.engineNote,
      this.metricsGrid,
      el(
        'div',
        'tb-help',
        'LMB: paint/place · RMB: rally beacon · WASD/MMB: pan · Wheel: zoom · M: mute · H: HUD',
      ),
    );

    this.overlay = el('div', 'tb-overlay tb-hidden');
    const card = el('div', 'tb-overlay-card');
    this.overlayTitle = el('h2', 'tb-overlay-title', 'VICTORY');
    this.overlaySub = el('p', 'tb-overlay-sub', '');
    card.append(
      this.overlayTitle,
      this.overlaySub,
      btn('Restart Match [R]', cb.onRestart, 'tb-btn tb-btn-accent'),
    );
    this.overlay.appendChild(card);

    this.root.append(top, this.drawer, dockWrap, this.overlay);
    parent.appendChild(this.root);
    this.setTool('wall');
    this.syncHighlights();
  }

  public setTool(tool: TidebreakTool): void {
    for (const [id, b] of this.toolBtns) {
      b.classList.toggle('tb-toy-active', id === tool);
    }
    const meta = TIDEBREAK_TOOLS.find((t) => t.id === tool);
    if (meta !== undefined) {
      this.toyHint.textContent = `${meta.label} (${meta.cost}) — ${meta.hint}`;
    }
    this.brushGroup.classList.toggle(
      'tb-brush-dim',
      tool !== 'wall' && tool !== 'erase',
    );
  }

  public setPaused(paused: boolean): void {
    this.pauseBtn.textContent = paused ? 'Resume' : 'Pause';
    this.pauseBtn.classList.toggle('tb-btn-active', paused);
  }

  public setMuted(muted: boolean): void {
    this.muteBtn.textContent = muted ? 'SFX: OFF [M]' : 'SFX: ON [M]';
    this.muteBtn.setAttribute('aria-pressed', muted ? 'true' : 'false');
    this.muteBtn.classList.toggle('tb-btn-warn', muted);
  }

  public setConfigControls(opts: {
    readonly unitCap?: number;
    readonly engine?: 'wasm' | 'js';
    readonly lz4Enabled?: boolean;
    readonly roomId?: string;
    readonly networkProfile?: TidebreakNetworkProfileId;
  }): void {
    if (opts.unitCap !== undefined) this.activeUnitCap = opts.unitCap;
    if (opts.engine !== undefined) this.requestedEngine = opts.engine;
    if (opts.lz4Enabled !== undefined) {
      this.lz4Enabled = opts.lz4Enabled;
      this.syncLz4Button();
    }
    if (opts.roomId !== undefined) this.roomInput.value = opts.roomId;
    if (opts.networkProfile !== undefined) {
      this.netSelect.value = opts.networkProfile;
    }
    this.syncHighlights();
  }

  public setCoopError(message: string | null): void {
    this.coopErrorNote = message;
    if (message !== null) {
      this.engineNote.textContent = `Co-op error: ${message}`;
      this.coopPill.textContent = 'CO-OP ERR';
      this.coopPill.className = 'tb-pill tb-pill-err';
    }
  }

  public setCoopState(
    roomState: TidebreakRoomState | null,
    catchup: CatchupTransferMetrics | null,
  ): void {
    this.roomState = roomState;
    this.catchupMetrics = catchup;
    this.coopActive =
      roomState !== null &&
      (roomState.phase === 'connecting' || roomState.phase === 'connected');
    if (this.coopActive && roomState?.lastError === null) {
      this.coopErrorNote = null;
    }
    this.coopBtn.textContent = this.coopActive ? 'Leave Co-op' : 'Join Co-op';
    this.coopBtn.className = this.coopActive
      ? 'tb-btn tb-btn-warn'
      : 'tb-btn tb-btn-accent';
    this.roomInput.disabled = this.coopActive;

    const visibleErr = roomState?.lastError ?? this.coopErrorNote;
    if (visibleErr !== null && visibleErr !== undefined) {
      this.engineNote.textContent = `Co-op error: ${visibleErr}`;
    }

    if (!this.coopActive || roomState === null) {
      if (visibleErr !== null && visibleErr !== undefined) {
        this.coopPill.textContent = 'CO-OP ERR';
        this.coopPill.className = 'tb-pill tb-pill-err';
      } else {
        this.coopPill.textContent = 'SOLO';
        this.coopPill.className = 'tb-pill tb-pill-solo';
      }
    } else if (roomState.phase === 'connecting') {
      this.coopPill.textContent = `JOINING ${roomState.roomId ?? ''}`;
      this.coopPill.className = 'tb-pill tb-pill-coop';
    } else if (roomState.desyncAlert !== null) {
      this.coopPill.textContent = `DESYNC (${roomState.desyncAlert.subsystem})`;
      this.coopPill.className = 'tb-pill tb-pill-err';
    } else {
      const cap = roomState.config.playerCount ?? 4;
      this.coopPill.textContent = `CO-OP P${roomState.slot} · ${roomState.connectedPlayerCount}/${cap} · SYNCED`;
      this.coopPill.className = 'tb-pill tb-pill-coop';
    }
  }

  public flashCoreBreach(): void {
    this.coreWrap.classList.add('tb-core-breach');
    if (this.coreFlashTimer !== null) {
      globalThis.clearTimeout(this.coreFlashTimer);
    }
    this.coreFlashTimer = globalThis.setTimeout(() => {
      this.coreFlashTimer = null;
      this.coreWrap.classList.remove('tb-core-breach');
    }, 260);
  }

  public toggleDrawer(): void {
    this.collapsed = !this.collapsed;
    this.drawer.classList.toggle('tb-hidden', this.collapsed);
  }

  public setProbeStats(stats: SnapshotProbeStats | null): void {
    this.probeStats = stats;
  }

  private syncLz4Button(): void {
    this.lz4Btn.textContent = this.lz4Enabled ? 'LZ4: ON' : 'LZ4: OFF';
    this.lz4Btn.classList.toggle('tb-btn-active', this.lz4Enabled);
  }

  private syncHighlights(): void {
    for (const [cap, b] of this.capBtns) {
      b.classList.toggle('tb-btn-active', cap === this.activeUnitCap);
    }
    this.wasmBtn.classList.toggle('tb-btn-active', this.requestedEngine === 'wasm');
    this.jsBtn.classList.toggle('tb-btn-active', this.requestedEngine === 'js');
  }

  public update(
    hud: TidebreakHudState,
    telemetry: WorkerTelemetry | null,
    fps: number,
    digestRoot: number,
  ): void {
    const engine = hud.runtimeEngine ?? 'js';
    const roomErr = this.roomState?.lastError ?? this.coopErrorNote;
    if (roomErr !== null && roomErr !== undefined) {
      this.engineNote.textContent = `Co-op error: ${roomErr}`;
    } else {
      this.engineNote.textContent =
        this.requestedEngine === 'wasm' && engine === 'js'
          ? 'Pure TS fallback (.wasm absent — run build:wasm)'
          : engine === 'wasm'
            ? 'Active: Rust/WASM linear-memory core'
            : 'Active: Pure TypeScript core';
    }

    this.topStatus.textContent = `WAVE ${hud.wave} · ${engine.toUpperCase()}`;
    const corePct =
      hud.coreMaxHp > 0
        ? Math.max(0, Math.min(100, (hud.coreHp / hud.coreMaxHp) * 100))
        : 0;
    this.coreBarFill.style.width = `${corePct.toFixed(1)}%`;
    this.coreText.textContent = `Core ${hud.coreHp.toLocaleString()}/${hud.coreMaxHp.toLocaleString()}`;
    this.hivesText.textContent = `Hives ${hud.hivesAlive}/${hud.hivesTotal}`;
    this.fluxText.textContent = `Flux ${hud.resources.toLocaleString()}`;
    this.unitsText.textContent = `Units ${hud.totalUnits.toLocaleString()} (${hud.friendlyUnits.toLocaleString()}F/${hud.enemyUnits.toLocaleString()}E)`;

    const rawBytes =
      this.probeStats?.rawBytes ??
      (this.catchupMetrics !== null && this.catchupMetrics.snapshotRawBytes > 0
        ? this.catchupMetrics.snapshotRawBytes
        : hud.snapshotBytesEstimate);
    const lz4Bytes =
      this.probeStats?.lz4Bytes ??
      (this.catchupMetrics?.compression === 'lz4'
        ? this.catchupMetrics.snapshotWireBytes
        : Math.round(rawBytes * 0.55));
    const wireBytes = this.lz4Enabled ? lz4Bytes : rawBytes;
    const join4gSec = (wireBytes * 8) / 10_000_000;
    const culledPct =
      hud.totalUnits > 0
        ? Math.round(((hud.totalUnits - hud.visibleUnits) / hud.totalUnits) * 100)
        : 0;
    const overSingleFrame = rawBytes > NET_TUNING.maxSnapshotBytes;
    const overChunkedCap = rawBytes > 16 * 1024 * 1024;
    const rawSuffix = overSingleFrame
      ? this.lz4Enabled
        ? ' (LZ4/chunked OK)'
        : ' (chunked <=16 MiB)'
      : '';
    const stepMs = hud.stepMs ?? telemetry?.simEmaMs ?? 0;
    const flowMs = hud.flowRebuildMs ?? 0;
    const ringBytes = telemetry?.snapshotTotalBytes ?? 0;
    const ringCap = telemetry?.maxTotalSnapshotBytes ?? 16 * 1024 * 1024;

    const rows: [string, string, boolean?][] = [
      ['Step ms (20 Hz = 50 ms)', `${stepMs.toFixed(2)} ms`, stepMs > 40],
      ['FlowField rebuild', `${flowMs.toFixed(1)} ms`, flowMs > 50],
      ['PixiJS FPS', `${fps.toFixed(0)} fps`, fps < 30],
      [
        'Visible / Total',
        `${hud.visibleUnits.toLocaleString()} / ${hud.totalUnits.toLocaleString()} (${culledPct}% culled)`,
      ],
      ['Raw Snapshot', `${fmtMb(rawBytes)}${rawSuffix}`, overChunkedCap],
      [
        this.lz4Enabled ? 'LZ4 Snapshot' : 'Wire (LZ4 off)',
        this.probeStats !== null
          ? `${fmtMb(wireBytes)} (${Math.round((wireBytes / Math.max(1, rawBytes)) * 100)}%, ${this.probeStats.lz4Ms.toFixed(1)} ms)`
          : `${fmtMb(wireBytes)} (est.)`,
      ],
      ['4G (10 Mbps) Join', `${join4gSec.toFixed(2)} s`, join4gSec > 3],
      [
        'Snapshot Ring',
        `${fmtMb(ringBytes)} (${fmtMb(ringCap)} ring + floor, evict ${telemetry?.snapshotByteEvictions ?? 0})`,
      ],
      [
        'Kills / Walls',
        `${hud.kills.toLocaleString()} kills · ${hud.wallCount.toLocaleString()} walls`,
      ],
      ['Digest Root', `0x${(digestRoot >>> 0).toString(16).padStart(8, '0')}`],
    ];

    if (this.roomState !== null && this.coopActive) {
      const rs = this.roomState;
      rows.push([
        'Co-op Sync',
        rs.desyncAlert !== null
          ? `DESYNC @t${rs.desyncAlert.tick} (${rs.desyncAlert.subsystem})`
          : `Room ${rs.roomId ?? '?'} · P${rs.slot} · t${rs.appliedTick}/${rs.serverTick}`,
        rs.desyncAlert !== null,
      ]);
      if (this.catchupMetrics !== null) {
        const cm = this.catchupMetrics;
        rows.push([
          'Measured Join',
          cm.snapshotRawBytes > 0
            ? `${cm.compression.toUpperCase()} ${fmtMb(cm.wireBytes)} in ${(cm.transferMs / 1000).toFixed(2)} s`
            : `Tick 0 (${cm.transferMs.toFixed(0)} ms)`,
        ]);
      }
    }

    this.metricsGrid.textContent = '';
    for (const [k, v, warn] of rows) {
      const row = el('div', 'tb-metric-row');
      row.append(
        el('span', 'tb-metric-k', k),
        el('span', warn ? 'tb-metric-v tb-warn' : 'tb-metric-v', v),
      );
      this.metricsGrid.appendChild(row);
    }

    const ended =
      hud.matchStatus === MATCH_VICTORY || hud.matchStatus === MATCH_DEFEAT;
    this.overlay.classList.toggle('tb-hidden', !ended);
    if (ended) {
      this.overlayTitle.textContent =
        hud.matchStatus === MATCH_VICTORY
          ? 'VICTORY — ALL HIVES DESTROYED'
          : 'DEFEAT — CORE BREACHED';
      this.overlaySub.textContent = `Wave ${hud.wave} · ${hud.kills.toLocaleString()} kills · ${hud.totalUnits.toLocaleString()} units · ${engine.toUpperCase()}`;
    }
  }

  public dispose(): void {
    if (this.coreFlashTimer !== null) {
      globalThis.clearTimeout(this.coreFlashTimer);
      this.coreFlashTimer = null;
    }
    this.root.remove();
  }
}
