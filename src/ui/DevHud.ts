import type { WorkerTelemetry } from '../engine/runtime/workerRuntime.ts';
import type { PaintToolMode } from '../game/render/pixiRenderer.ts';
import {
  PRESET_STANDARD,
  PRESET_STRESS,
} from '../game/sim/config.ts';

export interface DevHudCallbacks {
  readonly onTogglePause: () => void;
  readonly onStepOnce: () => void;
  readonly onSelectPreset: (presetId: number) => void;
  readonly onResetMap: () => void;
  readonly onSpawnUnits: (count: number) => void;
  readonly onClearUnits: () => void;
  readonly onSelectTool: (tool: PaintToolMode) => void;
  readonly onCenterCamera: () => void;
  readonly onSeekTick: (targetTick: number) => void;
  readonly onBranchAtTick: (targetTick: number) => void;
  readonly onJumpLive: () => void;
}

export interface DevHudSnapshot {
  readonly fps: number;
  readonly backendName: string;
  readonly presetId: number;
  readonly maxUnits: number;
  readonly seed: number;
  readonly activeTool: PaintToolMode;
  readonly credits: number;
  readonly coreHp: number;
  readonly coreMaxHp: number;
  readonly wallsBuilt: number;
  readonly wallsDestroyed: number;
  readonly rootHash: number;
  readonly telemetry: WorkerTelemetry | null;
}

function createEl<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className !== undefined) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

function createMetric(label: string): { root: HTMLSpanElement; value: HTMLSpanElement } {
  const root = createEl('span', 'pf-metric');
  const labelEl = createEl('span', 'pf-metric-label', label);
  const value = createEl('span', 'pf-metric-value', '—');
  root.append(labelEl, value);
  return { root, value };
}

function createButton(
  label: string,
  extraClass?: string,
  title?: string,
): HTMLButtonElement {
  const btn = createEl(
    'button',
    extraClass !== undefined ? `pf-btn ${extraClass}` : 'pf-btn',
    label,
  );
  btn.type = 'button';
  if (title !== undefined) {
    btn.title = title;
  }
  return btn;
}

/**
 * Lightweight, accessible Developer HUD overlay for Wave 1.4:
 * telemetry readout (tick/FPS/sim-ms/units/credits/core/hash), preset switch,
 * 5k/10k swarm spawn, wall-paint tool toggle, and native-range Rewind + Branch scrubber.
 */
export class DevHud {
  private readonly hostElement: HTMLElement;
  private readonly callbacks: DevHudCallbacks;
  private readonly layer: HTMLDivElement;

  private readonly backendPill: HTMLSpanElement;
  private readonly statePill: HTMLSpanElement;
  private readonly errorBanner: HTMLDivElement;

  private readonly fpsVal: HTMLSpanElement;
  private readonly simMsVal: HTMLSpanElement;
  private readonly tickVal: HTMLSpanElement;
  private readonly branchVal: HTMLSpanElement;
  private readonly unitsVal: HTMLSpanElement;
  private readonly creditsVal: HTMLSpanElement;
  private readonly coreVal: HTMLSpanElement;
  private readonly wallsVal: HTMLSpanElement;
  private readonly hashVal: HTMLSpanElement;

  private readonly pauseBtn: HTMLButtonElement;
  private readonly stepBtn: HTMLButtonElement;
  private readonly stdPresetBtn: HTMLButtonElement;
  private readonly stressPresetBtn: HTMLButtonElement;
  private readonly resetBtn: HTMLButtonElement;
  private readonly spawn1kBtn: HTMLButtonElement;
  private readonly spawn5kBtn: HTMLButtonElement;
  private readonly spawn10kBtn: HTMLButtonElement;
  private readonly clearUnitsBtn: HTMLButtonElement;
  private readonly wallToolBtn: HTMLButtonElement;
  private readonly eraseToolBtn: HTMLButtonElement;
  private readonly centerBtn: HTMLButtonElement;

  private readonly scrubber: HTMLInputElement;
  private readonly timelineReadout: HTMLSpanElement;
  private readonly seekInfoReadout: HTMLSpanElement;
  private readonly branchHereBtn: HTMLButtonElement;
  private readonly jumpLiveBtn: HTMLButtonElement;

  private isScrubbing = false;
  private lastKnownTick = 0;
  private lastKnownMaxTick = 0;
  private disposed = false;

  public constructor(hostElement: HTMLElement, callbacks: DevHudCallbacks) {
    this.hostElement = hostElement;
    this.callbacks = callbacks;

    this.layer = createEl('div', 'pf-hud-layer');

    // --- Top telemetry + controls bar ---
    const topBar = createEl('section', 'pf-panel pf-top-bar');
    topBar.setAttribute('aria-label', 'Simulation telemetry and sandbox controls');

    const headerRow = createEl('div', 'pf-row');
    const brand = createEl('span', 'pf-brand', 'PYLON FALL');
    this.backendPill = createEl('span', 'pf-pill', 'INIT');
    this.statePill = createEl('span', 'pf-pill', 'LIVE');
    this.statePill.dataset['state'] = 'live';

    const metrics = createEl('div', 'pf-metrics');
    const fpsM = createMetric('FPS');
    const simM = createMetric('SIM');
    const tickM = createMetric('TICK');
    const branchM = createMetric('BRANCH');
    const unitsM = createMetric('UNITS');
    const creditsM = createMetric('CREDITS');
    const coreM = createMetric('CORE');
    const wallsM = createMetric('WALLS');
    const hashM = createMetric('HASH');

    this.fpsVal = fpsM.value;
    this.simMsVal = simM.value;
    this.tickVal = tickM.value;
    this.branchVal = branchM.value;
    this.unitsVal = unitsM.value;
    this.creditsVal = creditsM.value;
    this.coreVal = coreM.value;
    this.wallsVal = wallsM.value;
    this.hashVal = hashM.value;

    metrics.append(
      fpsM.root,
      simM.root,
      tickM.root,
      branchM.root,
      unitsM.root,
      creditsM.root,
      coreM.root,
      wallsM.root,
      hashM.root,
    );

    headerRow.append(brand, this.backendPill, this.statePill, metrics);

    const controlsRow = createEl('div', 'pf-row');

    const playbackGroup = createEl('div', 'pf-btn-group');
    this.pauseBtn = createButton('Pause', 'pf-btn-accent', 'Pause / Resume (Space)');
    this.stepBtn = createButton('Step +1', undefined, 'Advance 1 deterministic tick (50 ms)');
    playbackGroup.append(this.pauseBtn, this.stepBtn);

    const presetGroup = createEl('div', 'pf-btn-group');
    this.stdPresetBtn = createButton('128×128 (8k)', undefined, 'Standard preset: 128x128 map, 8,192 max units');
    this.stressPresetBtn = createButton('192×192 (16k)', undefined, 'Stress preset: 192x192 map, 16,384 max units');
    this.resetBtn = createButton('New Seed', undefined, 'Generate a fresh deterministic map seed');
    presetGroup.append(this.stdPresetBtn, this.stressPresetBtn, this.resetBtn);

    const spawnGroup = createEl('div', 'pf-btn-group');
    this.spawn1kBtn = createButton('+1k', undefined, 'Spawn 1,000 swarmers around perimeter');
    this.spawn5kBtn = createButton('+5k', 'pf-btn-warn', 'Spawn 5,000 swarmers around perimeter');
    this.spawn10kBtn = createButton('+10k', 'pf-btn-warn', 'Spawn 10,000 swarmers around perimeter');
    this.clearUnitsBtn = createButton('Clear', 'pf-btn-danger', 'Clear all active swarmers');
    spawnGroup.append(this.spawn1kBtn, this.spawn5kBtn, this.spawn10kBtn, this.clearUnitsBtn);

    const toolGroup = createEl('div', 'pf-btn-group');
    this.wallToolBtn = createButton('Paint Wall', undefined, 'Left-drag to paint walls');
    this.eraseToolBtn = createButton('Erase Wall', undefined, 'Left-drag or right-drag to remove walls');
    this.centerBtn = createButton('Center (C)', undefined, 'Center camera on Core');
    toolGroup.append(this.wallToolBtn, this.eraseToolBtn, this.centerBtn);

    controlsRow.append(
      playbackGroup,
      createEl('span', 'pf-divider'),
      presetGroup,
      createEl('span', 'pf-divider'),
      spawnGroup,
      createEl('span', 'pf-divider'),
      toolGroup,
    );

    this.errorBanner = createEl('div', 'pf-error-banner');
    this.errorBanner.setAttribute('role', 'alert');

    topBar.append(headerRow, controlsRow, this.errorBanner);

    // --- Bottom Rewind + Branch Scrubber Dock ---
    const dock = createEl('section', 'pf-panel pf-timeline-dock');
    dock.setAttribute('aria-label', 'Local deterministic rewind and branch timeline');

    const timelineHeader = createEl('div', 'pf-timeline-header');
    const titleWrap = createEl('div', 'pf-timeline-title');
    const scrubberLabel = createEl('label', undefined, 'Rewind Scrubber');
    scrubberLabel.htmlFor = 'pf-rewind-scrubber';
    this.timelineReadout = createEl('span', 'pf-metric-value', 'Tick 0 / 0 · Branch #0');
    this.seekInfoReadout = createEl('span', 'pf-hint', 'Snapshots: 1');
    titleWrap.append(scrubberLabel, this.timelineReadout);
    timelineHeader.append(titleWrap, this.seekInfoReadout);

    const scrubberRow = createEl('div', 'pf-scrubber-row');
    this.scrubber = createEl('input', 'pf-scrubber');
    this.scrubber.id = 'pf-rewind-scrubber';
    this.scrubber.type = 'range';
    this.scrubber.min = '0';
    this.scrubber.max = '0';
    this.scrubber.step = '1';
    this.scrubber.value = '0';
    this.scrubber.setAttribute('aria-valuetext', 'Tick 0 of 0, Branch 0');

    this.branchHereBtn = createButton(
      'Branch Here',
      'pf-btn-warn',
      'Fork timeline at current scrubbed tick (increments branchId & prunes future)',
    );
    this.jumpLiveBtn = createButton(
      'Jump Live',
      'pf-btn-accent',
      'Return to latest recorded tick on active branch',
    );
    this.jumpLiveBtn.disabled = true;

    scrubberRow.append(this.scrubber, this.branchHereBtn, this.jumpLiveBtn);

    const hint = createEl(
      'div',
      'pf-hint',
      'WASD / Arrows: Pan · Wheel / Pinch: Zoom · Shift+Drag / MMB: Pan · LMB Drag: Paint Wall · RMB Drag: Erase · Space: Pause',
    );

    dock.append(timelineHeader, scrubberRow, hint);

    this.layer.append(topBar, dock);
    this.hostElement.appendChild(this.layer);
    this.syncSliderCssVars();
    this.bindEvents();
  }

  public showError(message: string | null): void {
    if (message === null || message.length === 0) {
      this.errorBanner.textContent = '';
      this.errorBanner.dataset['visible'] = 'false';
      return;
    }
    this.errorBanner.textContent = `Worker error: ${message}`;
    this.errorBanner.dataset['visible'] = 'true';
  }

  public update(snapshot: DevHudSnapshot): void {
    if (this.disposed) return;

    const tel = snapshot.telemetry;
    const tick = tel?.tick ?? 0;
    const maxTick = tel?.maxRecordedTick ?? 0;
    const branchId = tel?.branchId ?? 0;
    const paused = tel?.paused ?? false;
    const isRewound = tick < maxTick;

    this.lastKnownTick = tick;
    this.lastKnownMaxTick = maxTick;

    this.backendPill.textContent = snapshot.backendName;
    if (isRewound) {
      this.statePill.textContent = paused ? 'REWIND · PAUSED' : 'REPLAY';
      this.statePill.dataset['state'] = 'rewind';
    } else if (paused) {
      this.statePill.textContent = 'PAUSED';
      this.statePill.dataset['state'] = 'paused';
    } else {
      this.statePill.textContent = 'LIVE';
      this.statePill.dataset['state'] = 'live';
    }

    this.fpsVal.textContent = `${Math.round(snapshot.fps)}`;
    this.simMsVal.textContent =
      tel !== null ? `${tel.simEmaMs.toFixed(1)} ms` : '0.0 ms';
    this.tickVal.textContent = `${tick}`;
    this.branchVal.textContent = `#${branchId}`;
    this.unitsVal.textContent = `${tel?.activeUnits ?? 0} / ${snapshot.maxUnits}`;
    this.creditsVal.textContent = `${snapshot.credits}`;
    this.coreVal.textContent = `${snapshot.coreHp}/${snapshot.coreMaxHp}`;
    this.wallsVal.textContent = `${snapshot.wallsBuilt} (-${snapshot.wallsDestroyed})`;
    this.hashVal.textContent = `0x${(snapshot.rootHash >>> 0).toString(16).padStart(8, '0')}`;

    this.pauseBtn.textContent = paused ? 'Play (Space)' : 'Pause (Space)';
    this.pauseBtn.setAttribute('aria-pressed', paused ? 'true' : 'false');

    this.stdPresetBtn.setAttribute(
      'aria-pressed',
      snapshot.presetId === PRESET_STANDARD ? 'true' : 'false',
    );
    this.stressPresetBtn.setAttribute(
      'aria-pressed',
      snapshot.presetId === PRESET_STRESS ? 'true' : 'false',
    );
    this.wallToolBtn.setAttribute(
      'aria-pressed',
      snapshot.activeTool === 'place' ? 'true' : 'false',
    );
    this.eraseToolBtn.setAttribute(
      'aria-pressed',
      snapshot.activeTool === 'remove' ? 'true' : 'false',
    );

    const maxStr = String(maxTick);
    if (this.scrubber.max !== maxStr) {
      this.scrubber.max = maxStr;
    }
    if (!this.isScrubbing) {
      const tickStr = String(tick);
      if (this.scrubber.value !== tickStr) {
        this.scrubber.value = tickStr;
      }
    }
    this.scrubber.setAttribute(
      'aria-valuetext',
      `Tick ${tick} of ${maxTick}, Branch ${branchId}`,
    );
    this.syncSliderCssVars();

    this.timelineReadout.textContent = `Tick ${tick} / ${maxTick} · Branch #${branchId} · Seed ${snapshot.seed}`;
    if (tel !== null) {
      const seekSummary =
        tel.lastSeekTicks > 0
          ? ` · Last seek: ${tel.lastSeekTicks}t in ${tel.lastSeekMs.toFixed(1)} ms`
          : '';
      this.seekInfoReadout.textContent = `Snapshots: ${tel.snapshotCount} · Pool free: ${tel.freeBufferCount}/3${seekSummary}`;
    }

    this.branchHereBtn.disabled = maxTick === 0;
    this.jumpLiveBtn.disabled = !isRewound;
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.layer.remove();
  }

  private syncSliderCssVars(): void {
    const min = Number.parseInt(this.scrubber.min || '0', 10) || 0;
    const rawMax = Number.parseInt(this.scrubber.max || '0', 10) || 0;
    const max = rawMax > min ? rawMax : min + 1;
    const val = Number.parseInt(this.scrubber.value || '0', 10) || 0;
    this.scrubber.style.setProperty('--attr-min', String(min));
    this.scrubber.style.setProperty('--attr-max', String(max));
    this.scrubber.style.setProperty('--control-value', String(val));
  }

  private bindEvents(): void {
    this.pauseBtn.addEventListener('click', () => this.callbacks.onTogglePause());
    this.stepBtn.addEventListener('click', () => this.callbacks.onStepOnce());
    this.stdPresetBtn.addEventListener('click', () =>
      this.callbacks.onSelectPreset(PRESET_STANDARD),
    );
    this.stressPresetBtn.addEventListener('click', () =>
      this.callbacks.onSelectPreset(PRESET_STRESS),
    );
    this.resetBtn.addEventListener('click', () => this.callbacks.onResetMap());
    this.spawn1kBtn.addEventListener('click', () => this.callbacks.onSpawnUnits(1000));
    this.spawn5kBtn.addEventListener('click', () => this.callbacks.onSpawnUnits(5000));
    this.spawn10kBtn.addEventListener('click', () => this.callbacks.onSpawnUnits(10000));
    this.clearUnitsBtn.addEventListener('click', () => this.callbacks.onClearUnits());
    this.wallToolBtn.addEventListener('click', () => this.callbacks.onSelectTool('place'));
    this.eraseToolBtn.addEventListener('click', () => this.callbacks.onSelectTool('remove'));
    this.centerBtn.addEventListener('click', () => this.callbacks.onCenterCamera());

    this.scrubber.addEventListener('pointerdown', () => {
      this.isScrubbing = true;
    });
    this.scrubber.addEventListener('pointerup', () => {
      this.isScrubbing = false;
    });
    this.scrubber.addEventListener('pointercancel', () => {
      this.isScrubbing = false;
    });
    this.scrubber.addEventListener('change', () => {
      this.isScrubbing = false;
      this.syncSliderCssVars();
      const target = Number.parseInt(this.scrubber.value, 10);
      if (Number.isFinite(target)) {
        this.callbacks.onSeekTick(target);
      }
    });
    this.scrubber.addEventListener('input', () => {
      this.syncSliderCssVars();
      const target = Number.parseInt(this.scrubber.value, 10);
      if (Number.isFinite(target)) {
        this.callbacks.onSeekTick(target);
      }
    });

    this.branchHereBtn.addEventListener('click', () => {
      const target = Number.parseInt(this.scrubber.value, 10);
      const tick = Number.isFinite(target) ? target : this.lastKnownTick;
      this.callbacks.onBranchAtTick(tick);
    });

    this.jumpLiveBtn.addEventListener('click', () => {
      this.isScrubbing = false;
      if (this.lastKnownTick < this.lastKnownMaxTick) {
        this.callbacks.onJumpLive();
      }
    });
  }
}
