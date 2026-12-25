import { summarizeNetTransport } from '@terribleturtles/ironstep/net';
import {
  countMaskBits,
  hasSlotInMask,
} from '@terribleturtles/ironstep/protocol';
import {
  PYLONFALL_P2P_MAX_PLAYERS,
  PYLONFALL_P2P_PRIVACY_NOTICE,
} from '../game/net/roomClient.ts';
import type {
  LockstepLobbyState,
  PeerLinkState,
  RoomClientState,
} from '../game/net/roomClient.ts';
import { getPlayerSlotTheme } from '../game/render/theme.ts';
import {
  MAP_LAYOUT_DEFS,
  MAP_LAYOUT_IDS,
  MATCH_CONFIG,
  MAX_PLAYER_COUNT,
  PRESET_DEFS,
  PRESET_LARGE,
  PRESET_STANDARD,
  PRESET_STRESS,
  WAVE_SPAWN_BURSTS,
} from '../game/sim/config.ts';
import type { MapLayoutId, PresetId } from '../game/sim/config.ts';
import {
  PRESET_DISPLAY_ORDER,
  formatMatchClock,
} from '../game/sim/hudFormat.ts';
import {
  createButton,
  createEl,
  formatBurstGroupsSummary,
  formatSpawnFrontDisplayName,
  setAttrIfChanged,
  setDataIfChanged,
  setDisabledIfChanged,
  setTextIfChanged,
} from './domUtils.ts';
import { buildCoopInviteUrl } from './PlayerMenuPopover.ts';

const MIN_COOP_SQUAD_SIZE = 2 as const;
const LOBBY_COPY_FEEDBACK_MS = 2000 as const;
const LOBBY_COUNTDOWN_TICK_MS = 250 as const;

export function parseUserSeedInput(raw: string): number | null {
  const digits = raw.replace(/[^0-9]/g, '');
  if (digits.length === 0) return null;
  const parsed = Number.parseInt(digits, 10);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  const u32 = parsed >>> 0;
  return u32 === 0 ? 1 : u32;
}

export function resolvePresetId(raw: number): PresetId {
  if (raw === PRESET_LARGE) return PRESET_LARGE;
  if (raw === PRESET_STRESS) return PRESET_STRESS;
  return PRESET_STANDARD;
}

export function computeLobbyCountdownRemainingMs(lobby: LockstepLobbyState): number {
  if (!lobby.inLobby || lobby.countdownMs <= 0) {
    return 0;
  }
  const elapsed =
    lobby.countdownSyncedAtMs > 0
      ? Math.max(0, Date.now() - lobby.countdownSyncedAtMs)
      : 0;
  return Math.max(0, lobby.countdownMs - elapsed);
}

export function formatReadyWaveBriefing(): string {
  const firstBurst = WAVE_SPAWN_BURSTS[0];
  if (firstBurst === undefined) {
    return `Hold the Core for ${formatMatchClock(MATCH_CONFIG.durationTicks)}. Tune map setup, then press Start (Space).`;
  }
  const frontName = formatSpawnFrontDisplayName(firstBurst.front);
  const clock = formatMatchClock(firstBurst.triggerTick);
  const summary = formatBurstGroupsSummary(firstBurst);
  return `Wave 1 strikes the ${frontName} lane in ${clock} (${summary}). Tune map setup, then press Start (Space).`;
}

export interface PreMatchStagingUpdateInput {
  readonly visible: boolean;
  readonly isCoopLobby: boolean;
  readonly seed: number;
  readonly presetId: number;
  readonly mapLayoutId: MapLayoutId;
  readonly coopState: RoomClientState | undefined;
  readonly p2pEnabled?: boolean;
  readonly peerLinks?: readonly PeerLinkState[];
}

export interface PreMatchStagingCardCallbacks {
  readonly onStartMatch: () => void;
  readonly onSelectPreset: (presetId: number) => void;
  readonly onSelectMapLayout?: (layoutId: MapLayoutId) => void;
  readonly onSetSeed?: (seed: number) => void;
  readonly onResetMap: () => void;
  readonly prepareInviteRoom: () => string;
  readonly getFallbackRoomId: () => string;
  readonly onInviteFriends: (roomId: string) => void;
  readonly onOpenRoomJoin: () => void;
  readonly onLeaveSquad: () => void;
  readonly onLobbyConfigChange?: (input: {
    readonly presetId: PresetId;
    readonly mapLayoutId: MapLayoutId;
    readonly playerCount: number;
    readonly seed: number;
  }) => void;
  readonly onLobbyReadyToggle?: (ready: boolean) => void;
  readonly onLobbyStart?: () => void;
  readonly onToggleP2p?: (enabled: boolean) => void;
  readonly onCountdownTick?: (remainingMs: number) => void;
}

export class PreMatchStagingCard {
  public readonly root: HTMLElement;
  private readonly callbacks: PreMatchStagingCardCallbacks;
  private readonly titleEl: HTMLHeadingElement;
  private readonly lobbyHeaderActions: HTMLDivElement;
  private readonly copyStatus: HTMLSpanElement;
  private readonly copyInviteBtn: HTMLButtonElement;
  private readonly leaveBtn: HTMLButtonElement;
  private readonly seedInput: HTMLInputElement;
  private readonly randomizeBtn: HTMLButtonElement;
  private readonly presetButtons: ReadonlyArray<{
    readonly id: PresetId;
    readonly btn: HTMLButtonElement;
  }>;
  private readonly layoutButtons: ReadonlyArray<{
    readonly id: MapLayoutId;
    readonly btn: HTMLButtonElement;
  }>;
  private readonly squadSizeField: HTMLDivElement;
  private readonly squadSizeSelect: HTMLSelectElement;
  private readonly descEl: HTMLParagraphElement;
  private readonly startBtn: HTMLButtonElement;
  private readonly soloSquadRow: HTMLDivElement;
  private readonly inviteBtn: HTMLButtonElement;
  private readonly joinBtn: HTMLButtonElement;
  private readonly lobbyRoster: HTMLDivElement;
  private readonly lobbyP2pRow: HTMLDivElement;
  private readonly lobbyP2pToggle: HTMLInputElement;
  private readonly lobbyP2pBadge: HTMLSpanElement;
  private readonly lobbyP2pNote: HTMLSpanElement;
  private readonly lobbyCountdown: HTMLDivElement;
  private readonly lobbyActions: HTMLDivElement;
  private readonly toggleBtn: HTMLButtonElement;
  private readonly launchBtn: HTMLButtonElement;
  private readonly spectatorNote: HTMLSpanElement;

  private prevPresetId = -1;
  private prevLayoutId = -1;
  private prevSeed = -1;
  private prevLobbyRosterKey = '';
  private lobbyCountdownIntervalId: number | null = null;
  private copyStatusTimerId: number | null = null;
  private lastInput: PreMatchStagingUpdateInput | null = null;
  private disposed = false;

  public constructor(callbacks: PreMatchStagingCardCallbacks) {
    this.callbacks = callbacks;

    this.root = createEl('section', 'pf-panel pf-tactical-rail pf-ready-card');
    this.root.dataset['visible'] = 'false';
    this.root.dataset['mode'] = 'solo';
    this.root.setAttribute('aria-label', 'Sector pre-match setup');

    const readyHeader = createEl('div', 'pf-ready-header');
    this.titleEl = createEl('h2', 'pf-ready-title', 'Sector Ready');

    this.lobbyHeaderActions = createEl('div', 'pf-ready-lobby-header-actions');
    this.lobbyHeaderActions.hidden = true;
    this.copyStatus = createEl('span', 'pf-copy-status pf-ready-copy-status', 'Copied');
    this.copyStatus.setAttribute('role', 'status');
    this.copyStatus.setAttribute('aria-live', 'polite');
    this.copyStatus.setAttribute('aria-atomic', 'true');
    this.copyStatus.dataset['visible'] = 'false';
    this.copyInviteBtn = createButton(
      'Copy Invite',
      'pf-btn-sm pf-ready-copy-invite-btn',
      'Copy shareable Co-op room invite link',
    );
    this.leaveBtn = createButton(
      'Leave Squad',
      'pf-btn-sm pf-btn-danger pf-ready-leave-btn',
      'Leave this Co-op squad and return to Solo',
    );
    this.lobbyHeaderActions.append(
      this.copyStatus,
      this.copyInviteBtn,
      this.leaveBtn,
    );

    const readySeedRow = createEl('div', 'pf-ready-seed-row');
    const readySeedLabel = createEl('label', 'pf-ready-field-label', 'Seed');
    readySeedLabel.htmlFor = 'pf-ready-seed-input';
    this.seedInput = createEl('input', 'pf-ready-seed-input');
    this.seedInput.id = 'pf-ready-seed-input';
    this.seedInput.type = 'text';
    this.seedInput.inputMode = 'numeric';
    this.seedInput.maxLength = 12;
    this.seedInput.autocomplete = 'off';
    this.seedInput.spellcheck = false;
    this.seedInput.value = '1337';
    this.seedInput.setAttribute('translate', 'no');
    this.randomizeBtn = createButton(
      'Randomize',
      'pf-btn-sm',
      'Generate a fresh deterministic map seed',
    );
    readySeedRow.append(readySeedLabel, this.seedInput, this.randomizeBtn);
    readyHeader.append(this.titleEl, readySeedRow, this.lobbyHeaderActions);

    const readySetupRow = createEl('div', 'pf-ready-setup-row');
    const readySizeField = createEl('div', 'pf-ready-field');
    readySizeField.appendChild(createEl('span', 'pf-ready-field-label', 'Size'));
    const readyPresetGroup = createEl('div', 'pf-ready-seg-group');
    readyPresetGroup.setAttribute('role', 'group');
    readyPresetGroup.setAttribute('aria-label', 'Map size');
    const presetButtons: Array<{
      readonly id: PresetId;
      readonly btn: HTMLButtonElement;
    }> = [];
    for (let i = 0; i < PRESET_DISPLAY_ORDER.length; i++) {
      const presetId = PRESET_DISPLAY_ORDER[i];
      if (presetId === undefined) continue;
      const presetDef = PRESET_DEFS[presetId];
      const shortLabel = `${presetDef.config.width}×${presetDef.config.height}`;
      const btn = createButton(shortLabel, 'pf-btn-sm', presetDef.title);
      btn.dataset['presetId'] = String(presetId);
      btn.setAttribute('aria-pressed', 'false');
      readyPresetGroup.appendChild(btn);
      presetButtons.push({ id: presetId, btn });
    }
    this.presetButtons = presetButtons;
    readySizeField.appendChild(readyPresetGroup);

    const readyLayoutField = createEl('div', 'pf-ready-field');
    readyLayoutField.appendChild(createEl('span', 'pf-ready-field-label', 'Layout'));
    const readyLayoutGroup = createEl('div', 'pf-ready-seg-group');
    readyLayoutGroup.setAttribute('role', 'group');
    readyLayoutGroup.setAttribute('aria-label', 'Map layout');
    const layoutButtons: Array<{
      readonly id: MapLayoutId;
      readonly btn: HTMLButtonElement;
    }> = [];
    for (let i = 0; i < MAP_LAYOUT_IDS.length; i++) {
      const layoutId = MAP_LAYOUT_IDS[i];
      if (layoutId === undefined) continue;
      const def = MAP_LAYOUT_DEFS[layoutId];
      const btn = createButton(def.shortLabel, 'pf-btn-sm', def.title);
      btn.dataset['layoutId'] = String(layoutId);
      btn.setAttribute('aria-pressed', 'false');
      readyLayoutGroup.appendChild(btn);
      layoutButtons.push({ id: layoutId, btn });
    }
    this.layoutButtons = layoutButtons;
    readyLayoutField.appendChild(readyLayoutGroup);

    this.squadSizeField = createEl('div', 'pf-ready-field pf-ready-squad-size-field');
    this.squadSizeField.hidden = true;
    const squadSizeLabel = createEl('label', 'pf-ready-field-label', 'Squad');
    squadSizeLabel.htmlFor = 'pf-ready-squad-size';
    this.squadSizeSelect = createEl('select', 'pf-ready-select');
    this.squadSizeSelect.id = 'pf-ready-squad-size';
    this.squadSizeSelect.name = 'lobbySquadSize';
    this.squadSizeSelect.title = 'Squad player slot capacity (2..8 players)';
    for (let count = MIN_COOP_SQUAD_SIZE; count <= MAX_PLAYER_COUNT; count++) {
      const opt = createEl('option', undefined, `${count} Players`);
      opt.value = String(count);
      if (count === MIN_COOP_SQUAD_SIZE) {
        opt.selected = true;
      }
      this.squadSizeSelect.appendChild(opt);
    }
    this.squadSizeField.append(squadSizeLabel, this.squadSizeSelect);

    readySetupRow.append(readySizeField, readyLayoutField, this.squadSizeField);

    this.descEl = createEl('p', 'pf-ready-desc', formatReadyWaveBriefing());
    this.startBtn = createButton(
      'Start Wave Timer (Space)',
      'pf-btn-accent pf-ready-start-btn',
      `Unlock audio and start the ${formatMatchClock(MATCH_CONFIG.durationTicks)} wave clock (Space)`,
    );

    this.soloSquadRow = createEl('div', 'pf-ready-solo-squad-row');
    this.inviteBtn = createButton(
      'Invite Friends',
      'pf-btn-sm pf-ready-invite-btn',
      'Create a Co-op Waiting Room with current map setup and copy invite link',
    );
    this.joinBtn = createButton(
      'Join Room...',
      'pf-btn-sm pf-ready-join-btn',
      'Open Game Menu to enter an existing Co-op room code',
    );
    this.soloSquadRow.append(
      this.startBtn,
      this.inviteBtn,
      this.joinBtn,
    );

    this.lobbyRoster = createEl('div', 'pf-ready-roster');
    this.lobbyRoster.setAttribute('aria-label', 'Co-op lobby squad roster');
    this.lobbyRoster.hidden = true;

    this.lobbyP2pRow = createEl('div', 'pf-ready-p2p-row');
    this.lobbyP2pRow.hidden = true;
    const lobbyP2pHead = createEl('div', 'pf-p2p-head');
    const lobbyP2pLabel = createEl('label', 'pf-coop-check-label pf-p2p-check-label');
    this.lobbyP2pToggle = createEl('input', 'pf-coop-checkbox');
    this.lobbyP2pToggle.id = 'pf-ready-p2p-toggle';
    this.lobbyP2pToggle.type = 'checkbox';
    this.lobbyP2pToggle.checked = false;
    this.lobbyP2pToggle.setAttribute('aria-describedby', 'pf-ready-p2p-note');
    lobbyP2pLabel.append(
      this.lobbyP2pToggle,
      createEl('span', undefined, 'Direct P2P (Low Ping)'),
    );
    this.lobbyP2pBadge = createEl('span', 'pf-p2p-badge', 'RELAY');
    this.lobbyP2pBadge.dataset['transport'] = 'relay';
    lobbyP2pHead.append(lobbyP2pLabel, this.lobbyP2pBadge);
    this.lobbyP2pNote = createEl(
      'span',
      'pf-p2p-note',
      PYLONFALL_P2P_PRIVACY_NOTICE,
    );
    this.lobbyP2pNote.id = 'pf-ready-p2p-note';
    this.lobbyP2pRow.append(lobbyP2pHead, this.lobbyP2pNote);

    this.lobbyCountdown = createEl(
      'div',
      'pf-ready-countdown',
      'Click Ready to start countdown',
    );
    this.lobbyCountdown.setAttribute('role', 'status');
    this.lobbyCountdown.setAttribute('aria-live', 'polite');
    this.lobbyCountdown.dataset['state'] = 'idle';
    this.lobbyCountdown.hidden = true;

    this.lobbyActions = createEl('div', 'pf-ready-lobby-actions');
    this.lobbyActions.hidden = true;
    this.toggleBtn = createButton(
      'Ready',
      'pf-ready-toggle-btn',
      'Toggle your ready state in the waiting room',
    );
    this.toggleBtn.setAttribute('aria-pressed', 'false');
    this.launchBtn = createButton(
      'Launch Now',
      'pf-btn-accent pf-ready-launch-btn',
      'Start the match immediately (Host)',
    );
    this.spectatorNote = createEl(
      'span',
      'pf-ready-spectator-note',
      'Spectating · waiting for squad to launch',
    );
    this.spectatorNote.hidden = true;
    this.lobbyActions.append(
      this.toggleBtn,
      this.launchBtn,
      this.spectatorNote,
    );

    this.root.append(
      readyHeader,
      readySetupRow,
      this.descEl,
      this.soloSquadRow,
      this.lobbyRoster,
      this.lobbyP2pRow,
      this.lobbyCountdown,
      this.lobbyActions,
    );

    this.bindEvents();
  }

  public hide(): void {
    setDataIfChanged(this.root, 'visible', 'false');
  }

  public update(input: PreMatchStagingUpdateInput): void {
    if (this.disposed) return;
    this.lastInput = input;
    const { visible, isCoopLobby, coopState } = input;

    if (!visible && this.root.contains(document.activeElement)) {
      const active = document.activeElement;
      if (active instanceof HTMLElement) {
        active.blur();
      }
    }
    setDataIfChanged(this.root, 'visible', visible ? 'true' : 'false');
    setDataIfChanged(this.root, 'mode', isCoopLobby ? 'coop-lobby' : 'solo');
    this.syncLobbyCountdownTimer(
      visible && isCoopLobby && (coopState?.lobby.countdownMs ?? 0) > 0,
    );
    if (!visible) {
      return;
    }

    const isCoopHost = isCoopLobby && coopState?.role === 'host';
    const disableSetupControls = isCoopLobby && !isCoopHost;

    setTextIfChanged(
      this.titleEl,
      isCoopLobby
        ? `Co-op Lobby · ${coopState?.roomId ?? ''}`
        : 'Sector Ready',
    );
    this.lobbyHeaderActions.hidden = !isCoopLobby;
    this.squadSizeField.hidden = !isCoopLobby;
    this.descEl.hidden = isCoopLobby;
    this.startBtn.hidden = isCoopLobby;
    this.soloSquadRow.hidden = isCoopLobby;
    this.lobbyRoster.hidden = !isCoopLobby;
    this.lobbyP2pRow.hidden = !isCoopLobby;
    this.lobbyCountdown.hidden = !isCoopLobby;
    this.lobbyActions.hidden = !isCoopLobby;

    setDisabledIfChanged(this.seedInput, disableSetupControls);
    setDisabledIfChanged(this.randomizeBtn, disableSetupControls);

    if (input.seed !== this.prevSeed) {
      this.prevSeed = input.seed;
      if (document.activeElement !== this.seedInput) {
        this.seedInput.value = String(input.seed);
      }
    }
    if (input.presetId !== this.prevPresetId) {
      this.prevPresetId = input.presetId;
      for (let i = 0; i < this.presetButtons.length; i++) {
        const entry = this.presetButtons[i];
        if (entry === undefined) continue;
        setAttrIfChanged(
          entry.btn,
          'aria-pressed',
          input.presetId === entry.id ? 'true' : 'false',
        );
      }
    }
    for (let i = 0; i < this.presetButtons.length; i++) {
      const entry = this.presetButtons[i];
      if (entry === undefined) continue;
      setDisabledIfChanged(entry.btn, disableSetupControls);
    }

    if (input.mapLayoutId !== this.prevLayoutId) {
      this.prevLayoutId = input.mapLayoutId;
      for (let i = 0; i < this.layoutButtons.length; i++) {
        const entry = this.layoutButtons[i];
        if (entry === undefined) continue;
        setAttrIfChanged(
          entry.btn,
          'aria-pressed',
          input.mapLayoutId === entry.id ? 'true' : 'false',
        );
      }
    }
    for (let i = 0; i < this.layoutButtons.length; i++) {
      const entry = this.layoutButtons[i];
      if (entry === undefined) continue;
      setDisabledIfChanged(entry.btn, disableSetupControls);
    }

    if (isCoopLobby && coopState !== undefined) {
      setDisabledIfChanged(this.squadSizeSelect, !isCoopHost);
      const clampedCount = Math.max(
        MIN_COOP_SQUAD_SIZE,
        Math.min(MAX_PLAYER_COUNT, coopState.config.playerCount),
      );
      if (
        document.activeElement !== this.squadSizeSelect &&
        this.squadSizeSelect.value !== String(clampedCount)
      ) {
        this.squadSizeSelect.value = String(clampedCount);
      }
      let maxClaimedSlot = 1;
      for (let i = 0; i < coopState.players.length; i++) {
        const p = coopState.players[i];
        if (p !== undefined && p.slot > maxClaimedSlot) {
          maxClaimedSlot = p.slot;
        }
      }
      for (let i = 0; i < this.squadSizeSelect.options.length; i++) {
        const opt = this.squadSizeSelect.options[i];
        if (opt === undefined) continue;
        const optVal = Number.parseInt(opt.value, 10);
        const tooSmall = Number.isFinite(optVal) && optVal < maxClaimedSlot;
        if (opt.disabled !== tooSmall) {
          opt.disabled = tooSmall;
        }
      }

      this.updateLobbyRoster(coopState);
      const p2pEnabled = input.p2pEnabled ?? false;
      const transport = summarizeNetTransport(
        coopState,
        input.peerLinks ?? [],
        {
          p2pEnabled,
          maxP2pPlayers: PYLONFALL_P2P_MAX_PLAYERS,
          playerCount: coopState.config.playerCount,
        },
      );
      const p2pClamped = transport.clampedReason !== null;
      setDisabledIfChanged(this.lobbyP2pToggle, p2pClamped);
      const targetChecked = !p2pClamped && p2pEnabled;
      if (this.lobbyP2pToggle.checked !== targetChecked) {
        this.lobbyP2pToggle.checked = targetChecked;
      }
      setDataIfChanged(this.lobbyP2pBadge, 'transport', transport.mode);
      setTextIfChanged(this.lobbyP2pBadge, transport.label);
      this.lobbyP2pBadge.title = transport.title;
      const p2pNoteText =
        transport.clampedReason === 'spectator'
          ? 'Spectators always use WS Relay.'
          : transport.clampedReason === 'team_size'
            ? 'Auto-Relay for 5–8P rooms (Direct P2P supports 2–4P).'
            : PYLONFALL_P2P_PRIVACY_NOTICE;
      setTextIfChanged(this.lobbyP2pNote, p2pNoteText);
      this.refreshLobbyCountdownDisplay(coopState);

      const isLobbySpectator = coopState.role === 'spectator';
      this.toggleBtn.hidden = isLobbySpectator;
      this.launchBtn.hidden = !isCoopHost;
      this.spectatorNote.hidden = !isLobbySpectator;

      if (!isLobbySpectator) {
        const localReady = hasSlotInMask(coopState.lobby.readyMask, coopState.slot);
        setTextIfChanged(
          this.toggleBtn,
          localReady ? 'Cancel Ready' : 'Ready',
        );
        setAttrIfChanged(
          this.toggleBtn,
          'aria-pressed',
          localReady ? 'true' : 'false',
        );
      }
    }
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.lobbyCountdownIntervalId !== null) {
      window.clearInterval(this.lobbyCountdownIntervalId);
      this.lobbyCountdownIntervalId = null;
    }
    if (this.copyStatusTimerId !== null) {
      window.clearTimeout(this.copyStatusTimerId);
      this.copyStatusTimerId = null;
    }
    this.lastInput = null;
  }

  private syncLobbyCountdownTimer(active: boolean): void {
    if (active && this.lobbyCountdownIntervalId === null) {
      this.lobbyCountdownIntervalId = window.setInterval(() => {
        if (this.disposed) return;
        const coop = this.lastInput?.coopState;
        if (coop?.phase === 'connected' && coop.lobby.inLobby) {
          this.refreshLobbyCountdownDisplay(coop);
          const remMs = computeLobbyCountdownRemainingMs(coop.lobby);
          this.callbacks.onCountdownTick?.(remMs);
        }
      }, LOBBY_COUNTDOWN_TICK_MS);
    } else if (!active && this.lobbyCountdownIntervalId !== null) {
      window.clearInterval(this.lobbyCountdownIntervalId);
      this.lobbyCountdownIntervalId = null;
    }
  }

  private refreshLobbyCountdownDisplay(coop: RoomClientState): void {
    const remMs = computeLobbyCountdownRemainingMs(coop.lobby);
    if (remMs <= 0) {
      setTextIfChanged(this.lobbyCountdown, 'Click Ready to start countdown');
      setDataIfChanged(this.lobbyCountdown, 'state', 'idle');
      return;
    }
    const secs = Math.max(1, Math.ceil(remMs / 1000));
    const connectedCount = countMaskBits(coop.connectedMask);
    const allConnectedReady =
      connectedCount > 0 &&
      (coop.lobby.readyMask & coop.connectedMask) === coop.connectedMask &&
      connectedCount >= Math.min(2, coop.config.playerCount);
    if (allConnectedReady) {
      setTextIfChanged(
        this.lobbyCountdown,
        `All ready — launching in ${secs}s`,
      );
      setDataIfChanged(this.lobbyCountdown, 'state', 'fast');
    } else {
      setTextIfChanged(
        this.lobbyCountdown,
        `Launching in ${secs}s — ready up to speed up`,
      );
      setDataIfChanged(this.lobbyCountdown, 'state', 'countdown');
    }
  }

  private updateLobbyRoster(coop: RoomClientState): void {
    const playersBySlot = new Map<number, (typeof coop.players)[number]>();
    for (let i = 0; i < coop.players.length; i++) {
      const p = coop.players[i];
      if (p !== undefined) {
        playersBySlot.set(p.slot, p);
      }
    }
    const keyParts: string[] = [
      String(coop.config.playerCount),
      String(coop.slot),
      coop.role ?? '',
      String(coop.lobby.readyMask),
      String(coop.spectatorCount),
    ];
    for (let slot = 1; slot <= coop.config.playerCount; slot++) {
      const p = playersBySlot.get(slot);
      if (p !== undefined) {
        keyParts.push(
          `${slot}:${p.role}:${p.connected ? 1 : 0}:${hasSlotInMask(coop.lobby.readyMask, slot) ? 1 : 0}:${p.displayName}`,
        );
      } else {
        keyParts.push(`${slot}:open`);
      }
    }
    const nextKey = keyParts.join('|');
    if (nextKey === this.prevLobbyRosterKey) {
      return;
    }
    this.prevLobbyRosterKey = nextKey;
    this.lobbyRoster.replaceChildren();

    for (let slot = 1; slot <= coop.config.playerCount; slot++) {
      const player = playersBySlot.get(slot);
      const seat = createEl('div', 'pf-ready-seat');
      seat.dataset['slot'] = String(slot);
      if (player !== undefined) {
        const slotTheme = getPlayerSlotTheme(slot);
        seat.style.setProperty('--slot-color', slotTheme.hex);
        const ready =
          player.connected && hasSlotInMask(coop.lobby.readyMask, slot);
        const statusKey = !player.connected
          ? 'offline'
          : ready
            ? 'ready'
            : 'waiting';
        seat.dataset['status'] = statusKey;

        const swatch = createEl('span', 'pf-roster-swatch');
        swatch.setAttribute('aria-hidden', 'true');
        const nameEl = createEl('span', 'pf-ready-seat-name', player.displayName);
        nameEl.setAttribute('translate', 'no');

        const tags: string[] = [];
        if (player.role === 'host') tags.push('Host');
        if (coop.slot === slot && coop.role !== 'spectator') tags.push('You');

        const badgeLabel =
          statusKey === 'offline'
            ? 'Offline'
            : statusKey === 'ready'
              ? 'Ready'
              : 'Waiting';
        const badge = createEl('span', 'pf-ready-seat-badge', badgeLabel);
        badge.dataset['status'] = statusKey;

        seat.append(swatch, nameEl);
        if (tags.length > 0) {
          seat.appendChild(createEl('span', 'pf-ready-seat-tag', tags.join(' · ')));
        }
        seat.appendChild(badge);
      } else {
        seat.dataset['status'] = 'open';
        const openLabel = createEl('span', 'pf-ready-seat-open', `Seat ${slot} · Open Seat`);
        seat.appendChild(openLabel);
      }
      this.lobbyRoster.appendChild(seat);
    }

    const liveWatchers = Math.max(
      coop.spectatorCount,
      coop.role === 'spectator' ? 1 : 0,
    );
    if (liveWatchers > 0) {
      this.lobbyRoster.appendChild(
        createEl(
          'span',
          'pf-ready-seat-watchers',
          liveWatchers === 1 ? '1 spectator' : `${liveWatchers} spectators`,
        ),
      );
    }
  }

  private showCopyFeedback(label: string): void {
    if (this.disposed) return;
    setTextIfChanged(this.copyStatus, label);
    setDataIfChanged(this.copyStatus, 'visible', 'true');
    if (this.copyStatusTimerId !== null) {
      window.clearTimeout(this.copyStatusTimerId);
    }
    this.copyStatusTimerId = window.setTimeout(() => {
      this.copyStatusTimerId = null;
      if (!this.disposed) {
        setDataIfChanged(this.copyStatus, 'visible', 'false');
      }
    }, LOBBY_COPY_FEEDBACK_MS);
  }

  private copyLobbyInviteUrl(roomId: string, recordOnButton: HTMLButtonElement): void {
    const cleanRoom = roomId.trim();
    if (cleanRoom.length === 0) return;
    const inviteUrl = buildCoopInviteUrl(cleanRoom, false);
    recordOnButton.dataset['lastCopiedUrl'] = inviteUrl;
    this.copyInviteBtn.dataset['lastCopiedUrl'] = inviteUrl;

    if (
      typeof navigator !== 'undefined' &&
      navigator.clipboard !== undefined &&
      typeof navigator.clipboard.writeText === 'function'
    ) {
      void navigator.clipboard
        .writeText(inviteUrl)
        .then(() => {
          this.showCopyFeedback('Invite link copied');
        })
        .catch(() => {
          this.showCopyFeedback(`Share ?room=${cleanRoom}`);
        });
    } else {
      this.showCopyFeedback(`Share ?room=${cleanRoom}`);
    }
  }

  private emitHostLobbyConfigChange(overrides: {
    readonly presetId?: PresetId;
    readonly mapLayoutId?: MapLayoutId;
    readonly playerCount?: number;
    readonly seed?: number;
  }): boolean {
    const input = this.lastInput;
    const coop = input?.coopState;
    if (
      input === null ||
      coop === undefined ||
      coop.phase !== 'connected' ||
      !coop.lobby.inLobby
    ) {
      return false;
    }
    if (coop.role !== 'host') {
      return true;
    }
    const presetId = overrides.presetId ?? resolvePresetId(input.presetId);
    const mapLayoutId = overrides.mapLayoutId ?? input.mapLayoutId;
    const playerCount = overrides.playerCount ?? coop.config.playerCount;
    const seed = overrides.seed ?? input.seed;
    this.callbacks.onLobbyConfigChange?.({
      presetId,
      mapLayoutId,
      playerCount,
      seed,
    });
    return true;
  }

  private bindEvents(): void {
    this.startBtn.addEventListener('click', () => this.callbacks.onStartMatch());
    this.inviteBtn.addEventListener('click', () => {
      const roomId = this.callbacks.prepareInviteRoom();
      this.copyLobbyInviteUrl(roomId, this.inviteBtn);
      this.callbacks.onInviteFriends(roomId);
    });
    this.joinBtn.addEventListener('click', () => {
      this.callbacks.onOpenRoomJoin();
    });
    this.copyInviteBtn.addEventListener('click', () => {
      const activeRoom =
        this.lastInput?.coopState?.roomId ?? this.callbacks.getFallbackRoomId();
      this.copyLobbyInviteUrl(activeRoom, this.copyInviteBtn);
    });
    this.leaveBtn.addEventListener('click', () => {
      this.callbacks.onLeaveSquad();
    });
    this.toggleBtn.addEventListener('click', () => {
      const coop = this.lastInput?.coopState;
      if (
        coop === undefined ||
        coop.phase !== 'connected' ||
        !coop.lobby.inLobby ||
        coop.role === 'spectator'
      ) {
        return;
      }
      const currentlyReady = hasSlotInMask(coop.lobby.readyMask, coop.slot);
      this.callbacks.onLobbyReadyToggle?.(!currentlyReady);
    });
    this.launchBtn.addEventListener('click', () => {
      this.callbacks.onLobbyStart?.();
    });
    this.lobbyP2pToggle.addEventListener('change', () => {
      this.callbacks.onToggleP2p?.(this.lobbyP2pToggle.checked);
    });
    this.squadSizeSelect.addEventListener('change', () => {
      const parsed = Number.parseInt(this.squadSizeSelect.value, 10);
      if (
        !Number.isInteger(parsed) ||
        parsed < MIN_COOP_SQUAD_SIZE ||
        parsed > MAX_PLAYER_COUNT
      ) {
        return;
      }
      this.emitHostLobbyConfigChange({ playerCount: parsed });
    });

    this.randomizeBtn.addEventListener('click', () => {
      this.callbacks.onResetMap();
    });
    const commitReadySeed = (): void => {
      const parsed = parseUserSeedInput(this.seedInput.value);
      if (parsed === null) {
        if (this.lastInput !== null) {
          this.seedInput.value = String(this.lastInput.seed);
        }
        return;
      }
      this.seedInput.value = String(parsed);
      if (this.lastInput === null || parsed !== this.lastInput.seed) {
        if (!this.emitHostLobbyConfigChange({ seed: parsed })) {
          this.callbacks.onSetSeed?.(parsed);
        }
      }
    };
    this.seedInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        commitReadySeed();
      }
    });
    this.seedInput.addEventListener('blur', () => {
      commitReadySeed();
    });
    for (let i = 0; i < this.presetButtons.length; i++) {
      const entry = this.presetButtons[i];
      if (entry === undefined) continue;
      entry.btn.addEventListener('click', () => {
        if (!this.emitHostLobbyConfigChange({ presetId: entry.id })) {
          this.callbacks.onSelectPreset(entry.id);
        }
      });
    }
    for (let i = 0; i < this.layoutButtons.length; i++) {
      const entry = this.layoutButtons[i];
      if (entry === undefined) continue;
      entry.btn.addEventListener('click', () => {
        if (!this.emitHostLobbyConfigChange({ mapLayoutId: entry.id })) {
          this.callbacks.onSelectMapLayout?.(entry.id);
        }
      });
    }
  }
}
