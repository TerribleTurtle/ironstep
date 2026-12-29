import { summarizeNetTransport } from '@terribleturtles/ironstep/net';
import { NULLSWARM_P2P_PRIVACY_NOTICE } from '../game/net/roomClient.ts';
import type {
  NullSwarmRoomState,
  PeerLinkState,
} from '../game/net/roomClient.ts';

export interface P2pTransportControlOptions {
  readonly idPrefix: string;
  readonly rowClassName: string;
  readonly hidePillWhenDisconnected: boolean;
  readonly onToggle: (enabled: boolean) => void;
}

export interface P2pTransportControl {
  readonly rootEl: HTMLDivElement;
  readonly setEnabled: (enabled: boolean) => void;
  readonly sync: (
    roomState: NullSwarmRoomState | null,
    p2pEnabled: boolean,
    peerLinks: readonly PeerLinkState[],
  ) => void;
}

/**
 * Shared Direct P2P opt-in toggle, transport status pill (`RELAY` / `P2P`), and
 * IP-privacy notice used by both `StageLobbyDialog` and `PauseSettingsDialog`.
 */
export function createP2pTransportControl(
  options: P2pTransportControlOptions,
): P2pTransportControl {
  const rowEl = document.createElement('div');
  rowEl.className = `ns-p2p-row ${options.rowClassName}`;

  const headEl = document.createElement('div');
  headEl.className = 'ns-p2p-head';

  const labelEl = document.createElement('label');
  labelEl.className = 'ns-p2p-toggle-label';

  const toggleEl = document.createElement('input');
  toggleEl.id = `${options.idPrefix}-toggle`;
  toggleEl.className = 'ns-p2p-checkbox';
  toggleEl.type = 'checkbox';
  toggleEl.checked = false;
  toggleEl.setAttribute('aria-describedby', `${options.idPrefix}-note`);
  toggleEl.addEventListener('change', () => {
    options.onToggle(toggleEl.checked);
  });

  const textEl = document.createElement('span');
  textEl.textContent = 'Direct P2P (Low Ping)';
  labelEl.append(toggleEl, textEl);

  const pillEl = document.createElement('span');
  pillEl.className = 'ns-p2p-pill';
  pillEl.setAttribute('data-transport', 'relay');
  pillEl.textContent = 'RELAY';
  pillEl.hidden = options.hidePillWhenDisconnected;
  headEl.append(labelEl, pillEl);

  const noteEl = document.createElement('span');
  noteEl.id = `${options.idPrefix}-note`;
  noteEl.className = 'ns-p2p-note';
  noteEl.textContent = NULLSWARM_P2P_PRIVACY_NOTICE;

  rowEl.append(headEl, noteEl);

  return {
    rootEl: rowEl,
    setEnabled(enabled: boolean): void {
      toggleEl.checked = enabled;
    },
    sync(
      roomState: NullSwarmRoomState | null,
      p2pEnabled: boolean,
      peerLinks: readonly PeerLinkState[],
    ): void {
      const isConnected =
        roomState !== null && roomState.phase === 'connected';
      const isSpectator = isConnected && roomState.role === 'spectator';

      toggleEl.disabled = isSpectator;
      toggleEl.checked = !isSpectator && p2pEnabled;
      noteEl.textContent = isSpectator
        ? 'Spectators always use WS Relay.'
        : NULLSWARM_P2P_PRIVACY_NOTICE;

      if (options.hidePillWhenDisconnected) {
        pillEl.hidden = !isConnected;
      }
      if (isConnected) {
        const transport = summarizeNetTransport(roomState, peerLinks, {
          p2pEnabled,
        });
        pillEl.setAttribute('data-transport', transport.mode);
        pillEl.textContent = transport.label;
        pillEl.title = transport.title;
      }
    },
  };
}
