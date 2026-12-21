import type { NullSwarmRoomState } from '../game/net/roomClient.ts';
import {
  MATCH_STATUS_DEFEAT,
  MATCH_STATUS_VICTORY,
  SIM_TICK_HZ,
} from '../game/sim/config.ts';
import type { NullSwarmHudTelemetry } from '../game/sim/config.ts';

export interface NullSwarmHudCallbacks {
  readonly onReboot: () => void;
  readonly onTogglePause: () => void;
  readonly onRestartSolo: () => void;
  readonly onExportReplay: () => void;
  readonly onJoinRoom: (roomId: string, playerCount: number) => void;
  readonly onLeaveRoom: () => void;
  readonly onRewindSafeSpot: (tick: number) => void;
}

function formatClock(ticks: number): string {
  const totalSec = Math.max(0, Math.floor(ticks / SIM_TICK_HZ));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export class NullSwarmHud {
  public readonly rootEl: HTMLDivElement;
  public readonly stageEl: HTMLDivElement;
  private readonly coopDetailsEl: HTMLDetailsElement;
  private readonly clockEl: HTMLSpanElement;
  private readonly surgeEl: HTMLSpanElement;
  private readonly hpEl: HTMLSpanElement;
  private readonly killsEl: HTMLSpanElement;
  private readonly levelEl: HTMLSpanElement;
  private readonly xpProgressEl: HTMLProgressElement;
  private readonly rebootBtn: HTMLButtonElement;
  private readonly pauseBtn: HTMLButtonElement;
  private readonly statusLiveEl: HTMLSpanElement;
  private readonly roomInfoEl: HTMLSpanElement;
  private readonly safeSpotBtn: HTMLButtonElement;
  private readonly bannerEl: HTMLDivElement;
  private readonly bannerTextEl: HTMLSpanElement;
  private readonly bannerActionBtn: HTMLButtonElement;

  private latestSafeSpotTick: number | null = null;

  public constructor(
    mountEl: HTMLElement,
    callbacks: NullSwarmHudCallbacks,
  ) {
    const shell = document.createElement('div');
    shell.className = 'ns-shell';

    const stage = document.createElement('div');
    stage.className = 'ns-stage';
    shell.appendChild(stage);

    const hud = document.createElement('div');
    hud.className = 'ns-hud';

    // Semantic header topbar
    const topbar = document.createElement('header');
    topbar.className = 'ns-topbar';

    const title = document.createElement('h1');
    title.className = 'ns-brand';
    title.textContent = 'Null Swarm';
    topbar.appendChild(title);

    const stats = document.createElement('div');
    stats.className = 'ns-stats';

    const makeStat = (label: string, initial: string): HTMLSpanElement => {
      const wrap = document.createElement('span');
      const lbl = document.createElement('span');
      lbl.className = 'ns-stat-label';
      lbl.textContent = label;
      const val = document.createElement('span');
      val.textContent = initial;
      wrap.append(lbl, val);
      stats.appendChild(wrap);
      return val;
    };

    this.clockEl = makeStat('TIME', '00:00');
    this.surgeEl = makeStat('SURGE', '0');
    this.hpEl = makeStat('HP', '100/100');
    this.killsEl = makeStat('KILLS', '0');
    this.levelEl = makeStat('LVL', '1');

    const xpWrap = document.createElement('span');
    xpWrap.className = 'ns-xp-wrap';
    const xpLabel = document.createElement('label');
    xpLabel.className = 'ns-stat-label';
    xpLabel.htmlFor = 'ns-xp-progress';
    xpLabel.textContent = 'XP';
    const xpProgress = document.createElement('progress');
    xpProgress.id = 'ns-xp-progress';
    xpProgress.className = 'ns-xp-bar';
    xpProgress.max = 40;
    xpProgress.value = 0;
    xpWrap.append(xpLabel, xpProgress);
    stats.appendChild(xpWrap);
    this.xpProgressEl = xpProgress;

    topbar.appendChild(stats);

    const actions = document.createElement('div');
    actions.className = 'ns-actions';

    const rebootBtn = document.createElement('button');
    rebootBtn.type = 'button';
    rebootBtn.className = 'ns-btn ns-btn-reboot';
    rebootBtn.textContent = 'System Reboot [R] (2)';
    rebootBtn.addEventListener('click', () => callbacks.onReboot());
    this.rebootBtn = rebootBtn;

    const pauseBtn = document.createElement('button');
    pauseBtn.type = 'button';
    pauseBtn.className = 'ns-btn';
    pauseBtn.textContent = 'Pause [Space]';
    pauseBtn.addEventListener('click', () => callbacks.onTogglePause());
    this.pauseBtn = pauseBtn;

    const restartBtn = document.createElement('button');
    restartBtn.type = 'button';
    restartBtn.className = 'ns-btn';
    restartBtn.textContent = 'New Solo Run';
    restartBtn.addEventListener('click', () => callbacks.onRestartSolo());

    const exportBtn = document.createElement('button');
    exportBtn.type = 'button';
    exportBtn.className = 'ns-btn';
    exportBtn.textContent = 'Export .nswm';
    exportBtn.addEventListener('click', () => callbacks.onExportReplay());

    actions.append(rebootBtn, pauseBtn, restartBtn, exportBtn);
    topbar.appendChild(actions);
    hud.appendChild(topbar);

    // Middle area: collapsible Co-op Room panel + end-of-match banner
    const mid = document.createElement('div');
    mid.className = 'ns-mid';

    const coopDetails = document.createElement('details');
    coopDetails.className = 'ns-coop-panel';
    const summary = document.createElement('summary');
    summary.textContent = 'Co-op Relay (2–4P Lockstep)';
    coopDetails.appendChild(summary);

    const form = document.createElement('form');
    form.className = 'ns-coop-form';

    const roomLabel = document.createElement('label');
    roomLabel.htmlFor = 'ns-room-id';
    roomLabel.textContent = 'Room';

    const roomInput = document.createElement('input');
    roomInput.id = 'ns-room-id';
    roomInput.className = 'ns-input';
    roomInput.type = 'text';
    roomInput.value = 'null-alpha-01';
    roomInput.maxLength = 32;
    roomInput.required = true;

    const playersLabel = document.createElement('label');
    playersLabel.htmlFor = 'ns-player-count';
    playersLabel.textContent = 'Squad';

    const playerSelect = document.createElement('select');
    playerSelect.id = 'ns-player-count';
    playerSelect.className = 'ns-select';
    for (const count of [2, 3, 4]) {
      const opt = document.createElement('option');
      opt.value = String(count);
      opt.textContent = `${count}P`;
      playerSelect.appendChild(opt);
    }

    const joinBtn = document.createElement('button');
    joinBtn.type = 'submit';
    joinBtn.className = 'ns-btn';
    joinBtn.textContent = 'Join / Create';

    const leaveBtn = document.createElement('button');
    leaveBtn.type = 'button';
    leaveBtn.className = 'ns-btn';
    leaveBtn.textContent = 'Leave';
    leaveBtn.addEventListener('click', () => callbacks.onLeaveRoom());

    const safeSpotBtn = document.createElement('button');
    safeSpotBtn.type = 'button';
    safeSpotBtn.className = 'ns-btn';
    safeSpotBtn.textContent = 'Safe-Spot Rewind';
    safeSpotBtn.hidden = true;
    safeSpotBtn.addEventListener('click', () => {
      if (this.latestSafeSpotTick !== null) {
        callbacks.onRewindSafeSpot(this.latestSafeSpotTick);
      }
    });
    this.safeSpotBtn = safeSpotBtn;

    form.addEventListener('submit', (evt) => {
      evt.preventDefault();
      const id = roomInput.value.trim();
      const count = Number.parseInt(playerSelect.value, 10) || 2;
      if (id.length > 0) {
        callbacks.onJoinRoom(id, count);
      }
    });

    form.append(
      roomLabel,
      roomInput,
      playersLabel,
      playerSelect,
      joinBtn,
      leaveBtn,
      safeSpotBtn,
    );
    coopDetails.appendChild(form);
    mid.appendChild(coopDetails);
    this.coopDetailsEl = coopDetails;

    const banner = document.createElement('div');
    banner.className = 'ns-banner';
    banner.hidden = true;
    banner.setAttribute('role', 'status');
    banner.setAttribute('aria-live', 'polite');

    const bannerText = document.createElement('span');
    this.bannerTextEl = bannerText;

    const bannerAction = document.createElement('button');
    bannerAction.type = 'button';
    bannerAction.className = 'ns-btn ns-btn-reboot';
    bannerAction.addEventListener('click', () => callbacks.onReboot());
    this.bannerActionBtn = bannerAction;

    const bannerRestart = document.createElement('button');
    bannerRestart.type = 'button';
    bannerRestart.className = 'ns-btn';
    bannerRestart.textContent = 'New Solo Run';
    bannerRestart.addEventListener('click', () => callbacks.onRestartSolo());

    banner.append(bannerText, bannerAction, bannerRestart);
    mid.appendChild(banner);
    this.bannerEl = banner;
    hud.appendChild(mid);

    // Semantic footer bottom bar
    const bottom = document.createElement('footer');
    bottom.className = 'ns-bottombar';

    const controlsHint = document.createElement('span');
    controlsHint.textContent =
      'WASD / Arrows: Move · Shift: Dash · R: Smart System Rollback (keeps XP/mods) · Space: Pause';

    const roomInfo = document.createElement('span');
    roomInfo.textContent = '1P Solo · 30 Hz';
    this.roomInfoEl = roomInfo;

    const statusLive = document.createElement('span');
    statusLive.className = 'ns-status-live';
    statusLive.setAttribute('aria-live', 'polite');
    this.statusLiveEl = statusLive;

    bottom.append(controlsHint, roomInfo, statusLive);
    hud.appendChild(bottom);

    shell.appendChild(hud);
    mountEl.replaceChildren(shell);

    this.rootEl = shell;
    this.stageEl = stage;
  }

  public closeCoopPanelIfOpen(): boolean {
    if (this.coopDetailsEl.open) {
      this.coopDetailsEl.open = false;
      return true;
    }
    return false;
  }

  public setStatusMessage(message: string): void {
    this.statusLiveEl.textContent = message;
  }

  public update(
    hud: NullSwarmHudTelemetry | undefined,
    paused: boolean,
    localSlot: number,
    roomState: NullSwarmRoomState | null,
  ): void {
    this.pauseBtn.textContent = paused ? 'Resume [Space]' : 'Pause [Space]';

    if (hud !== undefined) {
      this.clockEl.textContent = formatClock(hud.waveClockTicks);
      this.surgeEl.textContent = hud.endlessMode
        ? `${hud.surgeWave} (ENDLESS)`
        : String(hud.surgeWave);
      const localRunner =
        hud.runners.find((r) => r.slot === localSlot) ?? hud.runners[0];
      if (localRunner !== undefined) {
        this.hpEl.textContent = `${localRunner.hp}/${localRunner.maxHp}`;
      }
      this.killsEl.textContent = String(hud.totalKills);
      this.levelEl.textContent = String(hud.teamLevel);
      this.xpProgressEl.max = Math.max(1, hud.teamXpNext);
      this.xpProgressEl.value = Math.min(hud.teamXp, this.xpProgressEl.max);

      const isVictory = hud.matchStatus === MATCH_STATUS_VICTORY;
      const isDefeat = hud.matchStatus === MATCH_STATUS_DEFEAT;

      this.rebootBtn.textContent = isVictory
        ? 'Continue Endless [R]'
        : `System Reboot [R] (${hud.rebootCharges})`;
      this.rebootBtn.disabled = !isVictory && hud.rebootCharges <= 0;

      if (isDefeat) {
        this.bannerEl.hidden = false;
        this.bannerTextEl.textContent =
          hud.rebootCharges > 0
            ? `SQUAD DOWN · Trigger Smart System Rollback to restore arena while keeping Lvl ${hud.teamLevel} & upgrades!`
            : `RUN ENDED · ${hud.totalKills} kills · Lvl ${hud.teamLevel}`;
        this.bannerActionBtn.hidden = hud.rebootCharges <= 0;
        this.bannerActionBtn.textContent = `System Reboot [R] (${hud.rebootCharges})`;
      } else if (isVictory) {
        this.bannerEl.hidden = false;
        this.bannerTextEl.textContent = `5:00 SURVIVED · ${hud.totalKills} kills · Lvl ${hud.teamLevel}`;
        this.bannerActionBtn.hidden = false;
        this.bannerActionBtn.textContent = 'Continue Endless [R]';
      } else {
        this.bannerEl.hidden = true;
      }
    }

    if (roomState !== null && roomState.phase === 'connected' && roomState.roomId !== null) {
      this.roomInfoEl.textContent = `Room ${roomState.roomId} · P${roomState.slot} (${roomState.connectedPlayerCount}/${roomState.config.playerCount})`;
      const latestSafeSpot =
        roomState.latestSafeSpots[roomState.latestSafeSpots.length - 1];
      if (latestSafeSpot !== undefined) {
        this.latestSafeSpotTick = latestSafeSpot.tick;
        this.safeSpotBtn.hidden = false;
        this.safeSpotBtn.textContent = `Safe-Spot @t${latestSafeSpot.tick}`;
      } else {
        this.latestSafeSpotTick = null;
        this.safeSpotBtn.hidden = true;
      }
    } else if (roomState !== null && roomState.phase === 'connecting') {
      this.roomInfoEl.textContent = 'Connecting to Co-op Relay...';
      this.safeSpotBtn.hidden = true;
    } else {
      this.roomInfoEl.textContent = '1P Solo · 30 Hz';
      this.safeSpotBtn.hidden = true;
    }
  }
}
