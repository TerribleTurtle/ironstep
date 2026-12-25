import type { WorkerTelemetry } from '@terribleturtles/ironstep/runtime';
import {
  MAX_DISPLAY_NAME_LEN,
  MAX_ROOM_ID_LEN,
  sanitizeDisplayName,
} from '@terribleturtles/ironstep/protocol';
import { summarizeNetTransport } from '@terribleturtles/ironstep/net';
import {
  PYLONFALL_P2P_MAX_PLAYERS,
  PYLONFALL_P2P_PRIVACY_NOTICE,
} from '../game/net/roomClient.ts';
import type { PeerLinkState, RoomClientState } from '../game/net/roomClient.ts';
import {
  MAP_LAYOUT_DEFS,
  MAP_LAYOUT_IDS,
  MAX_PLAYER_COUNT,
  PRESET_DEFS,
} from '../game/sim/config.ts';
import type { MapLayoutId, PresetId } from '../game/sim/config.ts';
import { PRESET_DISPLAY_ORDER, formatMatchClock } from '../game/sim/hudFormat.ts';
import {
  applyReplayButtonState,
  computeReplayButtonState,
  createButton,
  createEl,
  hidePopoverSafe,
  isPopoverCurrentlyOpen,
  resolveActiveSafeSpot,
  resolveEffectiveTickBounds,
  resolveHudPlayerName,
  resolveRewindVoteState,
  setAttrIfChanged,
  setDataIfChanged,
  setDisabledIfChanged,
  setTextIfChanged,
  syncRewindVoteButtons,
} from './domUtils.ts';

const COPY_FEEDBACK_RESET_MS = 2000 as const;
const DISPLAY_NAME_STORAGE_KEY = 'pylonfall.player.displayName' as const;
const MIN_COOP_TEAM_SIZE = 2 as const;
const ROOM_ID_WORDS = [
  'canyon',
  'pylon',
  'basalt',
  'ridge',
  'mesa',
  'spire',
  'bastion',
  'relay',
  'ember',
  'quartz',
  'forge',
  'citadel',
  'crater',
  'basin',
  'gorge',
  'vector',
] as const;
const ROOM_ID_SUFFIX_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789' as const;
const ROOM_ID_SUFFIX_LEN = 4 as const;

function generateRandomRoomId(): string {
  const words = ROOM_ID_WORDS;
  const alphabet = ROOM_ID_SUFFIX_ALPHABET;
  const buf = new Uint32Array(ROOM_ID_SUFFIX_LEN + 1);
  if (
    typeof globalThis.crypto !== 'undefined' &&
    typeof globalThis.crypto.getRandomValues === 'function'
  ) {
    globalThis.crypto.getRandomValues(buf);
  } else {
    let state = (Date.now() ^ 0x9e3779b9) >>> 0;
    for (let i = 0; i < buf.length; i++) {
      state = (Math.imul(state ^ 0x85ebca6b, 0xc2b2ae35) + 0x27d4eb2d) >>> 0;
      buf[i] = state;
    }
  }
  const word = words[(buf[0] ?? 0) % words.length] ?? 'canyon';
  let suffix = '';
  for (let i = 0; i < ROOM_ID_SUFFIX_LEN; i++) {
    suffix += alphabet[(buf[i + 1] ?? 0) % alphabet.length] ?? 'a';
  }
  return `${word}-${suffix}`;
}

function readPersistedDisplayName(): string {
  try {
    const raw = window.localStorage.getItem(DISPLAY_NAME_STORAGE_KEY);
    if (raw === null) return '';
    return sanitizeDisplayName(raw) ?? '';
  } catch {
    return '';
  }
}

function writePersistedDisplayName(raw: string): void {
  try {
    const clean = sanitizeDisplayName(raw);
    if (clean === null) {
      window.localStorage.removeItem(DISPLAY_NAME_STORAGE_KEY);
    } else {
      window.localStorage.setItem(DISPLAY_NAME_STORAGE_KEY, clean);
    }
  } catch {
    // Ignore restricted storage cleanly
  }
}

export function buildCoopInviteUrl(roomId: string, spectator = false): string {
  const url = new URL(window.location.href);
  url.search = '';
  url.hash = '';
  url.searchParams.set('room', roomId.trim());
  if (spectator) {
    url.searchParams.set('spectator', '1');
  }
  return url.toString();
}

export interface PlayerMenuCoopIntent {
  readonly roomId: string;
  readonly playerCount: number;
  readonly spectator: boolean;
  readonly displayName?: string;
}

export interface PlayerMenuUpdateInput {
  readonly seed: number;
  readonly presetId: number;
  readonly mapLayoutId: MapLayoutId;
  readonly shakeEnabled: boolean;
  readonly devDrawerOpen: boolean;
  readonly telemetry: WorkerTelemetry | null;
  readonly coopState: RoomClientState | undefined;
  readonly p2pEnabled?: boolean;
  readonly peerLinks?: readonly PeerLinkState[];
}

export interface PlayerMenuPopoverCallbacks {
  readonly toggleBtn: HTMLButtonElement;
  readonly onSelectPreset: (presetId: number) => void;
  readonly onSelectMapLayout?: (layoutId: MapLayoutId) => void;
  readonly onRestartMatch: () => void;
  readonly onResetMap: () => void;
  readonly onJoinCoopRoom?: (intent: PlayerMenuCoopIntent) => void;
  readonly onLeaveCoopRoom?: () => void;
  readonly onToggleP2p?: (enabled: boolean) => void;
  readonly onApproveCoopRewind?: () => void;
  readonly onCancelOrDeclineCoopRewind?: () => void;
  readonly onTriggerSafeSpot: () => void;
  readonly onExportBugBundle?: () => void;
  readonly onExportReplay: () => void;
  readonly onImportReplay: () => void;
  readonly onToggleShake: () => void;
  readonly onToggleDevDrawer: () => boolean;
  readonly getLatestInput: () => PlayerMenuUpdateInput | null;
}

export class PlayerMenuPopover {
  public readonly root: HTMLDivElement;
  private readonly callbacks: PlayerMenuPopoverCallbacks;
  private readonly toggleBtn: HTMLButtonElement;
  private readonly seedVal: HTMLSpanElement;
  private readonly presetButtons: ReadonlyArray<{
    readonly id: PresetId;
    readonly btn: HTMLButtonElement;
    readonly defaultTitle: string;
  }>;
  private readonly layoutButtons: ReadonlyArray<{
    readonly id: MapLayoutId;
    readonly btn: HTMLButtonElement;
    readonly defaultTitle: string;
  }>;
  private readonly retrySeedBtn: HTMLButtonElement;
  private readonly resetBtn: HTMLButtonElement;
  private readonly coopNameInput: HTMLInputElement;
  private readonly coopSizeSelect: HTMLSelectElement;
  private readonly coopRoomInput: HTMLInputElement;
  private readonly coopSpectatorCheck: HTMLInputElement;
  private readonly coopP2pCheck: HTMLInputElement;
  private readonly coopP2pBadge: HTMLSpanElement;
  private readonly coopP2pNote: HTMLSpanElement;
  private readonly coopCopyStatus: HTMLSpanElement;
  private readonly coopCopyInviteBtn: HTMLButtonElement;
  private readonly coopConnectBtn: HTMLButtonElement;
  private readonly coopStatusReadout: HTMLSpanElement;
  private readonly coopApproveRewindBtn: HTMLButtonElement;
  private readonly coopCancelRewindBtn: HTMLButtonElement;
  private readonly coopSafeSpotBtn: HTMLButtonElement;
  private readonly coopBugBundleBtn: HTMLButtonElement;
  private readonly exportReplayBtn: HTMLButtonElement;
  private readonly importReplayBtn: HTMLButtonElement;
  private readonly replayHintEl: HTMLSpanElement;
  private readonly shakeBtn: HTMLButtonElement;
  private readonly devToggleBtn: HTMLButtonElement;

  private open = false;
  private prevShakeEnabled: boolean | null = null;
  private copyStatusTimerId: number | null = null;
  private disposed = false;

  public constructor(callbacks: PlayerMenuPopoverCallbacks) {
    this.callbacks = callbacks;
    this.toggleBtn = callbacks.toggleBtn;

    this.root = createEl('div', 'pf-panel pf-menu-popover');
    this.root.id = 'pf-player-menu';
    this.root.setAttribute('popover', 'auto');
    this.root.setAttribute('aria-labelledby', 'pf-menu-title');

    const menuHeader = createEl('div', 'pf-menu-header');
    const menuTitleGroup = createEl('div', 'pf-menu-title-group');
    const menuTitle = createEl('h2', 'pf-menu-title', 'Game Menu');
    menuTitle.id = 'pf-menu-title';
    this.seedVal = createEl('span', 'pf-menu-seed', 'Seed —');
    this.seedVal.setAttribute('translate', 'no');
    menuTitleGroup.append(menuTitle, this.seedVal);
    const menuCloseBtn = createButton('Close', 'pf-btn-sm', 'Close game menu (Esc)');
    menuCloseBtn.setAttribute('popovertarget', 'pf-player-menu');
    menuCloseBtn.setAttribute('popovertargetaction', 'hide');
    menuHeader.append(menuTitleGroup, menuCloseBtn);

    // Menu Section 1: Match & Arena Presets
    const menuMatchSec = createEl('div', 'pf-menu-section');
    menuMatchSec.appendChild(createEl('h3', 'pf-menu-section-title', 'Match & Arena'));
    const presetGroup = createEl('div', 'pf-menu-presets');
    presetGroup.setAttribute('role', 'group');
    presetGroup.setAttribute('aria-label', 'Arena size presets');
    const presetButtons: Array<{
      readonly id: PresetId;
      readonly btn: HTMLButtonElement;
      readonly defaultTitle: string;
    }> = [];
    for (let i = 0; i < PRESET_DISPLAY_ORDER.length; i++) {
      const presetId = PRESET_DISPLAY_ORDER[i];
      if (presetId === undefined) continue;
      const presetDef = PRESET_DEFS[presetId];
      const btn = createButton(presetDef.label, undefined, presetDef.title);
      btn.setAttribute('aria-pressed', 'false');
      presetGroup.appendChild(btn);
      presetButtons.push({ id: presetId, btn, defaultTitle: presetDef.title });
    }
    this.presetButtons = presetButtons;

    const layoutGroup = createEl('div', 'pf-menu-btn-grid');
    layoutGroup.setAttribute('role', 'group');
    layoutGroup.setAttribute('aria-label', 'Arena layout');
    const layoutButtons: Array<{
      readonly id: MapLayoutId;
      readonly btn: HTMLButtonElement;
      readonly defaultTitle: string;
    }> = [];
    for (let i = 0; i < MAP_LAYOUT_IDS.length; i++) {
      const layoutId = MAP_LAYOUT_IDS[i];
      if (layoutId === undefined) continue;
      const def = MAP_LAYOUT_DEFS[layoutId];
      const btn = createButton(def.shortLabel, undefined, def.title);
      btn.setAttribute('aria-pressed', 'false');
      layoutGroup.appendChild(btn);
      layoutButtons.push({ id: layoutId, btn, defaultTitle: def.title });
    }
    this.layoutButtons = layoutButtons;

    const matchActionsRow = createEl('div', 'pf-menu-btn-grid');
    this.retrySeedBtn = createButton(
      'Retry Seed',
      'pf-btn-accent',
      'Restart the current canyon seed from 0:00',
    );
    this.resetBtn = createButton(
      'New Seed',
      undefined,
      'Generate a fresh deterministic canyon seed',
    );
    matchActionsRow.append(this.retrySeedBtn, this.resetBtn);
    menuMatchSec.append(presetGroup, layoutGroup, matchActionsRow);

    // Menu Section 2: Co-op Room
    const menuCoopSec = createEl('div', 'pf-menu-section');
    menuCoopSec.appendChild(createEl('h3', 'pf-menu-section-title', 'Co-op Room'));

    const coopProfileGrid = createEl('div', 'pf-coop-grid-row');
    const nameField = createEl('div', 'pf-coop-field');
    const coopNameLabel = createEl('label', 'pf-coop-label', 'Callsign');
    coopNameLabel.htmlFor = 'pf-coop-name-input';
    this.coopNameInput = createEl('input', 'pf-coop-input');
    this.coopNameInput.id = 'pf-coop-name-input';
    this.coopNameInput.name = 'coopDisplayName';
    this.coopNameInput.type = 'text';
    this.coopNameInput.maxLength = MAX_DISPLAY_NAME_LEN;
    this.coopNameInput.placeholder = 'Player 1..8';
    this.coopNameInput.autocomplete = 'off';
    this.coopNameInput.spellcheck = false;
    this.coopNameInput.value = readPersistedDisplayName();
    nameField.append(coopNameLabel, this.coopNameInput);

    const sizeField = createEl('div', 'pf-coop-field');
    const coopSizeLabel = createEl('label', 'pf-coop-label', 'Team Size');
    coopSizeLabel.htmlFor = 'pf-coop-size-select';
    this.coopSizeSelect = createEl('select', 'pf-coop-select');
    this.coopSizeSelect.id = 'pf-coop-size-select';
    this.coopSizeSelect.name = 'coopPlayerCount';
    this.coopSizeSelect.title =
      'Team slot capacity when creating a new Co-op room (2..8 players)';
    for (let count = MIN_COOP_TEAM_SIZE; count <= MAX_PLAYER_COUNT; count++) {
      const opt = createEl('option', undefined, `${count} Players`);
      opt.value = String(count);
      if (count === MIN_COOP_TEAM_SIZE) {
        opt.selected = true;
      }
      this.coopSizeSelect.appendChild(opt);
    }
    sizeField.append(coopSizeLabel, this.coopSizeSelect);
    coopProfileGrid.append(nameField, sizeField);

    const coopLabel = createEl('label', 'pf-coop-label', 'Room ID');
    coopLabel.htmlFor = 'pf-coop-room-input';
    const coopFormRow = createEl('div', 'pf-coop-form-row');
    this.coopRoomInput = createEl('input', 'pf-coop-input');
    this.coopRoomInput.id = 'pf-coop-room-input';
    this.coopRoomInput.name = 'coopRoom';
    this.coopRoomInput.type = 'text';
    this.coopRoomInput.value = generateRandomRoomId();
    this.coopRoomInput.maxLength = MAX_ROOM_ID_LEN;
    this.coopRoomInput.autocomplete = 'off';
    this.coopRoomInput.spellcheck = false;
    this.coopRoomInput.setAttribute('translate', 'no');

    this.coopConnectBtn = createButton(
      'Join Co-op',
      'pf-btn-accent',
      'Connect or disconnect from a Cloudflare Durable Object Co-op Relay Room',
    );
    coopFormRow.append(this.coopRoomInput, this.coopConnectBtn);

    const coopOptionsRow = createEl('div', 'pf-coop-options-row');
    const spectatorLabel = createEl('label', 'pf-coop-check-label');
    this.coopSpectatorCheck = createEl('input', 'pf-coop-checkbox');
    this.coopSpectatorCheck.id = 'pf-coop-spectator-check';
    this.coopSpectatorCheck.type = 'checkbox';
    spectatorLabel.append(
      this.coopSpectatorCheck,
      createEl('span', undefined, 'Join as Spectator'),
    );

    const inviteWrap = createEl('div', 'pf-coop-invite-wrap');
    this.coopCopyStatus = createEl('span', 'pf-copy-status', 'Copied');
    this.coopCopyStatus.setAttribute('role', 'status');
    this.coopCopyStatus.setAttribute('aria-live', 'polite');
    this.coopCopyStatus.setAttribute('aria-atomic', 'true');
    this.coopCopyStatus.dataset['visible'] = 'false';
    this.coopCopyInviteBtn = createButton(
      'Copy Invite Link',
      'pf-btn-sm',
      'Copy shareable room invite link to clipboard',
    );
    this.coopCopyInviteBtn.id = 'pf-coop-copy-invite-btn';
    inviteWrap.append(this.coopCopyStatus, this.coopCopyInviteBtn);
    coopOptionsRow.append(spectatorLabel, inviteWrap);

    const coopP2pBox = createEl('div', 'pf-coop-p2p-box');
    const coopP2pHead = createEl('div', 'pf-p2p-head');
    const coopP2pLabel = createEl('label', 'pf-coop-check-label pf-p2p-check-label');
    this.coopP2pCheck = createEl('input', 'pf-coop-checkbox');
    this.coopP2pCheck.id = 'pf-coop-p2p-check';
    this.coopP2pCheck.type = 'checkbox';
    this.coopP2pCheck.checked = false;
    this.coopP2pCheck.setAttribute('aria-describedby', 'pf-coop-p2p-note');
    coopP2pLabel.append(
      this.coopP2pCheck,
      createEl('span', undefined, 'Direct P2P (Low Ping)'),
    );
    this.coopP2pBadge = createEl('span', 'pf-p2p-badge', 'RELAY');
    this.coopP2pBadge.dataset['transport'] = 'relay';
    this.coopP2pBadge.hidden = true;
    coopP2pHead.append(coopP2pLabel, this.coopP2pBadge);
    this.coopP2pNote = createEl(
      'span',
      'pf-p2p-note',
      PYLONFALL_P2P_PRIVACY_NOTICE,
    );
    this.coopP2pNote.id = 'pf-coop-p2p-note';
    coopP2pBox.append(coopP2pHead, this.coopP2pNote);

    this.coopStatusReadout = createEl(
      'span',
      'pf-coop-status',
      'Offline · Solo 20Hz Clock',
    );

    const coopActionsRow = createEl('div', 'pf-btn-group');
    this.coopApproveRewindBtn = createButton(
      'Approve Rewind',
      'pf-btn-warn',
      'Vote to approve peer rewind proposal',
    );
    this.coopApproveRewindBtn.hidden = true;

    this.coopCancelRewindBtn = createButton(
      'Decline',
      'pf-btn-sm',
      'Cancel or decline active rewind proposal',
    );
    this.coopCancelRewindBtn.hidden = true;

    this.coopSafeSpotBtn = createButton(
      'Safe-Spot Rewind',
      'pf-btn-warn',
      'Propose rewind to latest teammate disconnect Safe-Spot tick',
    );
    this.coopSafeSpotBtn.hidden = true;

    this.coopBugBundleBtn = createButton(
      'Export Bug Bundle',
      'pf-btn-danger',
      'Download 0..T command stream + subsystem hashes diagnostic JSON',
    );
    this.coopBugBundleBtn.hidden = true;

    coopActionsRow.append(
      this.coopApproveRewindBtn,
      this.coopCancelRewindBtn,
      this.coopSafeSpotBtn,
      this.coopBugBundleBtn,
    );
    menuCoopSec.append(
      coopProfileGrid,
      coopLabel,
      coopFormRow,
      coopOptionsRow,
      coopP2pBox,
      this.coopStatusReadout,
      coopActionsRow,
    );

    // Menu Section 3: Replays
    const menuReplaySec = createEl('div', 'pf-menu-section');
    menuReplaySec.appendChild(createEl('h3', 'pf-menu-section-title', 'Replays (.swmr)'));
    const replayActionsRow = createEl('div', 'pf-menu-btn-grid');
    this.exportReplayBtn = createButton(
      'Export Replay',
      undefined,
      'Download compact SWMR binary replay (0..currentTick)',
    );
    this.importReplayBtn = createButton(
      'Import Replay',
      undefined,
      'Load a local same-version SWMR binary replay for timeline inspection',
    );
    replayActionsRow.append(this.exportReplayBtn, this.importReplayBtn);
    this.replayHintEl = createEl('span', 'pf-replay-hint', '');
    this.replayHintEl.hidden = true;
    menuReplaySec.append(replayActionsRow, this.replayHintEl);

    // Menu Section 4: Display & Developer Tools
    const menuToolsSec = createEl('div', 'pf-menu-section');
    menuToolsSec.appendChild(createEl('h3', 'pf-menu-section-title', 'Display & Tools'));
    const toolsRow = createEl('div', 'pf-menu-btn-grid');
    this.shakeBtn = createButton(
      'Shake',
      'pf-btn-shake',
      'Toggle combat camera shake (auto-disabled under reduced motion)',
    );
    this.shakeBtn.setAttribute('aria-pressed', 'true');
    this.devToggleBtn = createButton(
      'Dev Tools',
      'pf-dev-toggle',
      'Toggle developer telemetry & sandbox enemy spawners (`)',
    );
    this.devToggleBtn.setAttribute('aria-expanded', 'false');
    this.devToggleBtn.setAttribute('aria-controls', 'pf-dev-drawer');
    toolsRow.append(this.shakeBtn, this.devToggleBtn);
    menuToolsSec.appendChild(toolsRow);

    this.root.append(
      menuHeader,
      menuMatchSec,
      menuCoopSec,
      menuReplaySec,
      menuToolsSec,
    );

    this.bindEvents();
  }

  public isOpen(): boolean {
    return this.open || isPopoverCurrentlyOpen(this.root);
  }

  public hide(): void {
    hidePopoverSafe(this.root);
  }

  public setCoopRoomDraft(roomId: string): void {
    if (roomId.trim().length > 0) {
      this.coopRoomInput.value = roomId.trim();
    }
  }

  public getCoopRoomDraft(): string {
    return this.coopRoomInput.value.trim();
  }

  public ensureCoopRoomDraft(): string {
    const existing = this.coopRoomInput.value.trim();
    if (existing.length > 0) {
      return existing;
    }
    return this.rollCoopRoomDraft();
  }

  public rollCoopRoomDraft(): string {
    const generated = generateRandomRoomId();
    this.coopRoomInput.value = generated;
    return generated;
  }

  public openForRoomJoin(): void {
    if (!this.isOpen()) {
      try {
        this.root.showPopover?.();
      } catch {
        this.root.classList.add(':popover-open');
      }
      const latest = this.callbacks.getLatestInput();
      if (latest !== null) {
        this.render(latest);
      }
    }
    this.coopRoomInput.focus({ preventScroll: true });
    this.coopRoomInput.select();
  }

  public setCoopSpectatorDraft(spectator: boolean): void {
    this.coopSpectatorCheck.checked = spectator;
  }

  public buildCoopJoinIntent(
    overrideRoomId?: string,
    overrideSpectator?: boolean,
  ): PlayerMenuCoopIntent {
    const roomId = (overrideRoomId ?? this.coopRoomInput.value).trim();
    const rawCount = Number.parseInt(this.coopSizeSelect.value || '2', 10);
    const playerCount = Number.isFinite(rawCount)
      ? Math.max(MIN_COOP_TEAM_SIZE, Math.min(MAX_PLAYER_COUNT, rawCount))
      : MIN_COOP_TEAM_SIZE;
    const spectator = overrideSpectator ?? this.coopSpectatorCheck.checked;
    const cleanName = sanitizeDisplayName(this.coopNameInput.value);
    writePersistedDisplayName(this.coopNameInput.value);
    return {
      roomId,
      playerCount,
      spectator,
      ...(cleanName !== null ? { displayName: cleanName } : {}),
    };
  }

  public syncShake(shakeEnabled: boolean): void {
    if (shakeEnabled !== this.prevShakeEnabled) {
      this.prevShakeEnabled = shakeEnabled;
      setAttrIfChanged(this.shakeBtn, 'aria-pressed', shakeEnabled ? 'true' : 'false');
      this.shakeBtn.title = shakeEnabled
        ? 'Disable combat camera shake'
        : 'Enable combat camera shake';
    }
  }

  public setDevDrawerExpanded(open: boolean): void {
    setAttrIfChanged(this.devToggleBtn, 'aria-expanded', open ? 'true' : 'false');
  }

  public updateIfOpen(input: PlayerMenuUpdateInput): void {
    if (this.open) {
      this.render(input);
    }
  }

  public dispose(): void {
    this.disposed = true;
    if (this.copyStatusTimerId !== null) {
      window.clearTimeout(this.copyStatusTimerId);
      this.copyStatusTimerId = null;
    }
    hidePopoverSafe(this.root);
  }

  private render(input: PlayerMenuUpdateInput): void {
    const { effectiveMax } = resolveEffectiveTickBounds(input.telemetry);
    setTextIfChanged(this.seedVal, `Seed ${input.seed}`);

    const coop = input.coopState;
    const isCoopConnected = coop?.phase === 'connected';
    const isCoopNonHost = isCoopConnected && coop?.role !== 'host';
    const hostOnlyHint =
      'Host-only in Co-op (use Leave Co-op below to start a local Solo session)';

    for (let i = 0; i < this.presetButtons.length; i++) {
      const entry = this.presetButtons[i];
      if (entry === undefined) continue;
      setAttrIfChanged(
        entry.btn,
        'aria-pressed',
        input.presetId === entry.id ? 'true' : 'false',
      );
      setDisabledIfChanged(entry.btn, isCoopNonHost);
      entry.btn.title = isCoopNonHost ? hostOnlyHint : entry.defaultTitle;
    }

    for (let i = 0; i < this.layoutButtons.length; i++) {
      const entry = this.layoutButtons[i];
      if (entry === undefined) continue;
      setAttrIfChanged(
        entry.btn,
        'aria-pressed',
        input.mapLayoutId === entry.id ? 'true' : 'false',
      );
      setDisabledIfChanged(entry.btn, isCoopNonHost);
      entry.btn.title = isCoopNonHost ? hostOnlyHint : entry.defaultTitle;
    }

    setDisabledIfChanged(this.retrySeedBtn, isCoopNonHost);
    this.retrySeedBtn.title = isCoopNonHost
      ? hostOnlyHint
      : isCoopConnected
        ? 'Reset Co-op room to 0:00 on the current seed (Host)'
        : 'Restart the current canyon seed from 0:00';

    setDisabledIfChanged(this.resetBtn, isCoopNonHost);
    this.resetBtn.title = isCoopNonHost
      ? hostOnlyHint
      : isCoopConnected
        ? 'Reset Co-op room onto a fresh deterministic seed (Host)'
        : 'Generate a fresh deterministic canyon seed';

    applyReplayButtonState(
      this.exportReplayBtn,
      this.importReplayBtn,
      this.replayHintEl,
      computeReplayButtonState(input.telemetry, coop),
    );

    setAttrIfChanged(
      this.shakeBtn,
      'aria-pressed',
      input.shakeEnabled ? 'true' : 'false',
    );
    setAttrIfChanged(
      this.devToggleBtn,
      'aria-expanded',
      input.devDrawerOpen ? 'true' : 'false',
    );

    if (coop !== undefined) {
      const activeOrConnecting = coop.phase === 'connecting' || isCoopConnected;
      setTextIfChanged(
        this.coopConnectBtn,
        activeOrConnecting
          ? 'Leave Co-op'
          : this.coopSpectatorCheck.checked
            ? 'Watch Co-op'
            : 'Join Co-op',
      );
      setDisabledIfChanged(this.coopRoomInput, activeOrConnecting);
      setDisabledIfChanged(this.coopNameInput, activeOrConnecting);
      setDisabledIfChanged(this.coopSizeSelect, activeOrConnecting);
      setDisabledIfChanged(this.coopSpectatorCheck, activeOrConnecting);

      if (
        isCoopConnected &&
        String(coop.config.playerCount) !== this.coopSizeSelect.value &&
        coop.config.playerCount >= MIN_COOP_TEAM_SIZE
      ) {
        this.coopSizeSelect.value = String(coop.config.playerCount);
      }
      if (coop.roomId !== null && document.activeElement !== this.coopRoomInput) {
        if (this.coopRoomInput.value !== coop.roomId) {
          this.coopRoomInput.value = coop.roomId;
        }
      }

      let statusText = 'Offline · Solo 20Hz Clock';
      if (coop.phase === 'connecting') {
        statusText = `Connecting to “${coop.roomId ?? ''}”…`;
      } else if (isCoopConnected) {
        const localName =
          coop.role === 'spectator'
            ? 'Spectator (Read-Only)'
            : `${resolveHudPlayerName(coop, coop.slot)} (#${coop.slot} ${coop.role ?? 'player'})`;
        const watcherSuffix =
          coop.spectatorCount > 0 ? ` · +${coop.spectatorCount} watching` : '';
        statusText = `Room “${coop.roomId ?? ''}” · ${localName} · ${coop.connectedPlayerCount}/${coop.config.playerCount} online${watcherSuffix}`;
      } else if (coop.phase === 'error' || coop.lastError !== null) {
        statusText = coop.lastError ?? 'Co-op connection error';
      }
      setTextIfChanged(this.coopStatusReadout, statusText);

      const proposal = coop.rewindProposal;
      if (proposal !== null && isCoopConnected && coop.role !== 'spectator') {
        const voteState = resolveRewindVoteState(coop, proposal);
        syncRewindVoteButtons(
          this.coopApproveRewindBtn,
          this.coopCancelRewindBtn,
          voteState,
          formatMatchClock(proposal.targetTick),
        );
      } else {
        this.coopApproveRewindBtn.hidden = true;
        this.coopCancelRewindBtn.hidden = true;
      }

      const safeSpot = resolveActiveSafeSpot(coop, effectiveMax);
      if (safeSpot !== null) {
        this.coopSafeSpotBtn.hidden = false;
        setTextIfChanged(
          this.coopSafeSpotBtn,
          `Safe-Spot (${formatMatchClock(safeSpot.tick)})`,
        );
      } else {
        this.coopSafeSpotBtn.hidden = true;
      }

      this.coopBugBundleBtn.hidden = !isCoopConnected && coop.desyncAlert === null;
    }

    const p2pEnabled = input.p2pEnabled ?? false;
    const isSpectatorTarget =
      isCoopConnected && coop !== undefined
        ? coop.role === 'spectator'
        : this.coopSpectatorCheck.checked;
    const rawDraftSize = Number.parseInt(this.coopSizeSelect.value || '2', 10);
    const effectiveTeamSize =
      isCoopConnected && coop !== undefined
        ? coop.config.playerCount
        : Number.isFinite(rawDraftSize)
          ? rawDraftSize
          : MIN_COOP_TEAM_SIZE;
    const p2pClampedBySize =
      !isSpectatorTarget && effectiveTeamSize > PYLONFALL_P2P_MAX_PLAYERS;
    const p2pClamped = isSpectatorTarget || p2pClampedBySize;
    setDisabledIfChanged(this.coopP2pCheck, p2pClamped);
    const targetP2pChecked = !p2pClamped && p2pEnabled;
    if (this.coopP2pCheck.checked !== targetP2pChecked) {
      this.coopP2pCheck.checked = targetP2pChecked;
    }
    setTextIfChanged(
      this.coopP2pNote,
      isSpectatorTarget
        ? 'Spectators always use WS Relay.'
        : p2pClampedBySize
          ? 'Auto-Relay for 5–8P rooms (Direct P2P supports 2–4P).'
          : PYLONFALL_P2P_PRIVACY_NOTICE,
    );
    this.coopP2pBadge.hidden = !isCoopConnected;
    if (isCoopConnected) {
      const transport = summarizeNetTransport(coop, input.peerLinks ?? [], {
        p2pEnabled,
        maxP2pPlayers: PYLONFALL_P2P_MAX_PLAYERS,
        playerCount: coop.config.playerCount,
      });
      setDataIfChanged(this.coopP2pBadge, 'transport', transport.mode);
      setTextIfChanged(this.coopP2pBadge, transport.label);
      this.coopP2pBadge.title = transport.title;
    }
  }

  private bindEvents(): void {
    this.root.addEventListener('toggle', (event) => {
      const open =
        'newState' in event && typeof event.newState === 'string'
          ? event.newState === 'open'
          : isPopoverCurrentlyOpen(this.root);
      this.open = open;
      setAttrIfChanged(this.toggleBtn, 'aria-expanded', open ? 'true' : 'false');
      if (open) {
        const latest = this.callbacks.getLatestInput();
        if (latest !== null) {
          this.render(latest);
        }
      }
    });

    this.shakeBtn.addEventListener('click', () => this.callbacks.onToggleShake());
    this.devToggleBtn.addEventListener('click', () => {
      const nextOpen = this.callbacks.onToggleDevDrawer();
      if (nextOpen) {
        hidePopoverSafe(this.root);
      }
    });

    for (let i = 0; i < this.presetButtons.length; i++) {
      const entry = this.presetButtons[i];
      if (entry === undefined) continue;
      entry.btn.addEventListener('click', () => {
        this.callbacks.onSelectPreset(entry.id);
        hidePopoverSafe(this.root);
      });
    }
    for (let i = 0; i < this.layoutButtons.length; i++) {
      const entry = this.layoutButtons[i];
      if (entry === undefined) continue;
      entry.btn.addEventListener('click', () => {
        this.callbacks.onSelectMapLayout?.(entry.id);
        hidePopoverSafe(this.root);
      });
    }
    this.retrySeedBtn.addEventListener('click', () => {
      this.callbacks.onRestartMatch();
      hidePopoverSafe(this.root);
    });
    this.resetBtn.addEventListener('click', () => {
      this.callbacks.onResetMap();
      hidePopoverSafe(this.root);
    });

    this.exportReplayBtn.addEventListener('click', () => this.callbacks.onExportReplay());
    this.importReplayBtn.addEventListener('click', () => this.callbacks.onImportReplay());

    this.coopNameInput.addEventListener('change', () => {
      writePersistedDisplayName(this.coopNameInput.value);
    });
    this.coopSpectatorCheck.addEventListener('change', () => {
      const latest = this.callbacks.getLatestInput();
      if (latest !== null) {
        this.render(latest);
      }
    });
    this.coopSizeSelect.addEventListener('change', () => {
      const latest = this.callbacks.getLatestInput();
      if (latest !== null) {
        this.render(latest);
      }
    });
    this.coopP2pCheck.addEventListener('change', () => {
      this.callbacks.onToggleP2p?.(this.coopP2pCheck.checked);
    });

    const showCopyFeedback = (label: string): void => {
      setTextIfChanged(this.coopCopyStatus, label);
      setDataIfChanged(this.coopCopyStatus, 'visible', 'true');
      if (this.copyStatusTimerId !== null) {
        window.clearTimeout(this.copyStatusTimerId);
      }
      this.copyStatusTimerId = window.setTimeout(() => {
        this.copyStatusTimerId = null;
        if (!this.disposed) {
          setDataIfChanged(this.coopCopyStatus, 'visible', 'false');
        }
      }, COPY_FEEDBACK_RESET_MS);
    };

    this.coopCopyInviteBtn.addEventListener('click', () => {
      const coop = this.callbacks.getLatestInput()?.coopState;
      const activeRoom =
        coop?.phase === 'connected' || coop?.phase === 'connecting' ? coop.roomId : null;
      const targetRoom = (activeRoom ?? this.coopRoomInput.value).trim();
      if (targetRoom.length === 0) {
        return;
      }
      const isSpectatorLink = activeRoom === null && this.coopSpectatorCheck.checked;
      const inviteUrl = buildCoopInviteUrl(targetRoom, isSpectatorLink);
      this.coopCopyInviteBtn.dataset['lastCopiedUrl'] = inviteUrl;
      const feedbackText = isSpectatorLink
        ? 'Spectator link copied'
        : 'Invite link copied';

      if (
        typeof navigator !== 'undefined' &&
        navigator.clipboard !== undefined &&
        typeof navigator.clipboard.writeText === 'function'
      ) {
        void navigator.clipboard
          .writeText(inviteUrl)
          .then(() => {
            showCopyFeedback(feedbackText);
          })
          .catch(() => {
            showCopyFeedback(feedbackText);
          });
      } else {
        showCopyFeedback(feedbackText);
      }
    });

    const submitCoopConnect = (): void => {
      const coop = this.callbacks.getLatestInput()?.coopState;
      if (coop?.phase === 'connected' || coop?.phase === 'connecting') {
        this.callbacks.onLeaveCoopRoom?.();
      } else {
        const intent = this.buildCoopJoinIntent();
        if (intent.roomId.length > 0) {
          this.callbacks.onJoinCoopRoom?.(intent);
        }
      }
    };
    this.coopConnectBtn.addEventListener('click', submitCoopConnect);
    this.coopRoomInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        submitCoopConnect();
      }
    });
    this.coopNameInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        submitCoopConnect();
      }
    });

    this.coopApproveRewindBtn.addEventListener('click', () => {
      this.callbacks.onApproveCoopRewind?.();
    });
    this.coopCancelRewindBtn.addEventListener('click', () => {
      this.callbacks.onCancelOrDeclineCoopRewind?.();
    });
    this.coopSafeSpotBtn.addEventListener('click', () => {
      this.callbacks.onTriggerSafeSpot();
    });
    this.coopBugBundleBtn.addEventListener('click', () => {
      this.callbacks.onExportBugBundle?.();
    });
  }
}
