import { WorkerHost } from '@terribleturtles/ironstep/runtime';
import { InputDeltaTracker } from '@terribleturtles/ironstep/sim';
import { isValidRoomId } from './game/net/protocol.ts';
import { NullSwarmRoomClient } from './game/net/roomClient.ts';
import type {
  NullSwarmRoomState,
  TabBroadcastChannel,
} from './game/net/roomClient.ts';
import { PixiNullSwarmRenderer } from './game/render/pixiRenderer.ts';
import {
  ACTION_DASH,
  ACTION_DRAFT_MASK,
  ACTION_DRAFT_SHIFT,
  ACTION_SYSTEM_REBOOT,
  INPUT_DOWN,
  INPUT_EDGE_MASK,
  INPUT_LEFT,
  INPUT_MOVE_MASK,
  INPUT_RIGHT,
  INPUT_UP,
  MATCH_STATUS_ACTIVE,
  SIM_TICK_HZ,
  createDefaultNullSwarmConfig,
  createInputDeltaCmd,
} from './game/sim/config.ts';
import type {
  NullSwarmCommand,
  NullSwarmConfig,
  NullSwarmHudTelemetry,
  NullSwarmWorldDelta,
} from './game/sim/config.ts';
import { shouldAutoPauseForDraft } from './game/sim/draft.ts';
import { exportNswmReplayFromState } from './game/sim/replay.ts';
import { NullSwarmHud } from './ui/Hud.ts';

const ROOM_TOKEN_STORAGE_PREFIX = 'nullswarm.room.token.' as const;

function generateSeed(): number {
  if (
    typeof globalThis.crypto !== 'undefined' &&
    typeof globalThis.crypto.getRandomValues === 'function'
  ) {
    const buf = new Uint32Array(1);
    globalThis.crypto.getRandomValues(buf);
    const value = (buf[0] ?? 0) >>> 0;
    if (value !== 0) return value;
  }
  return ((Date.now() >>> 0) ^ 0x9e3779b9) >>> 0 || 1;
}

function readStoredToken(roomId: string): string | null {
  try {
    return window.sessionStorage.getItem(`${ROOM_TOKEN_STORAGE_PREFIX}${roomId}`);
  } catch {
    return null;
  }
}

function writeStoredToken(roomId: string, token: string): void {
  try {
    window.sessionStorage.setItem(`${ROOM_TOKEN_STORAGE_PREFIX}${roomId}`, token);
  } catch {
    // Ignore restricted storage cleanly
  }
}

function createTabChannel(channelName: string): TabBroadcastChannel | null {
  if (typeof BroadcastChannel === 'undefined') {
    return null;
  }
  try {
    return new BroadcastChannel(channelName);
  } catch {
    return null;
  }
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  const tag = target.tagName;
  return (
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    target.isContentEditable
  );
}

function downloadNswm(filename: string, bytes: Uint8Array): void {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy], { type: 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function mapKeyToMoveBit(code: string): number {
  switch (code) {
    case 'KeyW':
    case 'ArrowUp':
      return INPUT_UP;
    case 'KeyS':
    case 'ArrowDown':
      return INPUT_DOWN;
    case 'KeyA':
    case 'ArrowLeft':
      return INPUT_LEFT;
    case 'KeyD':
    case 'ArrowRight':
      return INPUT_RIGHT;
    default:
      return 0;
  }
}

export function mountApp(mountEl: HTMLElement): () => void {
  let latestHud: NullSwarmHudTelemetry | undefined;
  let latestRoomState: NullSwarmRoomState | null = null;
  let paused = false;
  let autoPausedForDraft = false;
  let localSeq = 1;
  let rafId = 0;
  let disposed = false;

  const inputTracker = new InputDeltaTracker({
    heldMask: INPUT_MOVE_MASK,
    edgeMask: INPUT_EDGE_MASK,
  });

  const worker = new Worker(new URL('./game/worker.ts', import.meta.url), {
    type: 'module',
  });

  let roomClient: NullSwarmRoomClient | null = null;

  function submitDraftPick(choice: 1 | 2 | 3): void {
    inputTracker.setEdgeField(ACTION_DRAFT_MASK, choice << ACTION_DRAFT_SHIFT);
    flushInputDelta();
    if (autoPausedForDraft && (roomClient === null || !roomClient.isConnected())) {
      autoPausedForDraft = false;
      paused = false;
      host.setPaused(false);
    }
  }

  const hud = new NullSwarmHud(mountEl, {
    onReboot: () => {
      inputTracker.triggerEdge(ACTION_SYSTEM_REBOOT);
      flushInputDelta();
    },
    onTogglePause: () => {
      if (roomClient !== null && roomClient.isConnected()) {
        roomClient.sendPause(!paused);
      } else {
        autoPausedForDraft = false;
        paused = !paused;
        host.setPaused(paused);
        hud.update(latestHud, paused, 1, latestRoomState);
      }
    },
    onRestartSolo: () => {
      roomClient?.disconnect();
      latestRoomState = null;
      startSoloSession();
    },
    onExportReplay: () => {
      void (async () => {
        try {
          if (roomClient !== null && roomClient.isConnected()) {
            const exported = await roomClient.exportFullReplay();
            downloadNswm(`nullswarm-room-t${exported.tick}.nswm`, exported.bytes);
            hud.setStatusMessage(`Exported room .nswm (${exported.bytes.byteLength} B)`);
            return;
          }
          const exported = await host.exportState({ includeCommands: true });
          const bytes = exportNswmReplayFromState(exported);
          downloadNswm(`nullswarm-solo-t${exported.tick}.nswm`, bytes);
          hud.setStatusMessage(`Exported solo .nswm (${bytes.byteLength} B)`);
        } catch (err: unknown) {
          hud.setStatusMessage(
            `Export failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      })();
    },
    onJoinRoom: (roomId, playerCount) => {
      if (!isValidRoomId(roomId)) {
        hud.setStatusMessage('Invalid room ID (use 3-32 letters, numbers, - or _)');
        return;
      }
      if (roomClient === null) return;
      autoPausedForDraft = false;
      inputTracker.reset(0);
      hud.setStatusMessage(`Joining room ${roomId}...`);
      void roomClient
        .connect(roomId, { playerCount })
        .then((state) => {
          renderer.setFocusSlot(state.slot);
          hud.setStatusMessage(`Connected to ${roomId} as P${state.slot}`);
        })
        .catch((err: unknown) => {
          hud.setStatusMessage(
            `Room error: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
    },
    onLeaveRoom: () => {
      roomClient?.disconnect();
      latestRoomState = null;
      startSoloSession();
      hud.setStatusMessage('Returned to 1P solo');
    },
    onRewindSafeSpot: (tick) => {
      if (roomClient !== null && roomClient.isConnected()) {
        roomClient.requestRewind(tick, false, 'safe_spot');
        hud.setStatusMessage(`Proposed Safe-Spot rewind to tick ${tick}`);
      }
    },
    onPickDraft: (choice) => {
      submitDraftPick(choice);
    },
  });

  const renderer = new PixiNullSwarmRenderer(hud.stageEl);

  const host = new WorkerHost<
    NullSwarmConfig,
    NullSwarmCommand,
    NullSwarmWorldDelta,
    NullSwarmHudTelemetry
  >(worker, {
    tickHz: SIM_TICK_HZ,
    onFrame: (frame, telemetry) => {
      latestHud = frame.meta.hud;
      paused = telemetry.paused;
      const isConnected = roomClient !== null && roomClient.isConnected();
      const localSlot =
        latestRoomState !== null && latestRoomState.phase === 'connected'
          ? latestRoomState.slot
          : 1;

      // 1P solo: classic instant local pause on pending draft; 2-4P co-op: 0 combat freezes
      if (latestHud !== undefined) {
        const localRunner =
          latestHud.runners.find((r) => r.slot === localSlot) ??
          latestHud.runners[0];
        const wantsDraftPause = shouldAutoPauseForDraft(
          latestHud.runners.length,
          isConnected,
          localRunner?.pendingDrafts ?? 0,
        );
        if (wantsDraftPause && !paused) {
          autoPausedForDraft = true;
          paused = true;
          host.setPaused(true);
        }
      }

      hud.update(latestHud, paused, localSlot, latestRoomState);

      if (isConnected && roomClient !== null) {
        roomClient.notifySimFrame(
          telemetry.sessionId,
          frame.meta.tick,
          frame.meta.branchId,
          frame.meta.hashes,
          latestHud?.matchStatus ?? MATCH_STATUS_ACTIVE,
        );
      }
    },
    onStatus: (telemetry) => {
      paused = telemetry.paused;
    },
    onError: (msg) => {
      hud.setStatusMessage(`Sim error: ${msg}`);
    },
  });

  roomClient = new NullSwarmRoomClient(host, {
    tickHz: SIM_TICK_HZ,
    readStoredToken,
    writeStoredToken,
    createTabChannel,
    onStateChange: (state) => {
      latestRoomState = state;
      if (state.phase === 'connected') {
        autoPausedForDraft = false;
        renderer.setFocusSlot(state.slot);
      }
      hud.update(
        latestHud,
        state.phase === 'connected' ? state.paused : paused,
        state.phase === 'connected' ? state.slot : 1,
        state,
      );
    },
    onError: (message) => {
      hud.setStatusMessage(message);
    },
  });

  function flushInputDelta(): void {
    const byte = inputTracker.flush();
    if (byte === null) return;
    if (roomClient !== null && roomClient.isConnected()) {
      roomClient.sendInputByte(byte);
      return;
    }
    const telemetry = host.getTelemetry();
    const nextTick = ((telemetry?.tick ?? 0) + 1) >>> 0;
    host.enqueue(createInputDeltaCmd(nextTick, localSeq++, 1, byte));
  }

  function startSoloSession(): void {
    const cfg = createDefaultNullSwarmConfig({ playerCount: 1 });
    inputTracker.reset(0);
    localSeq = 1;
    paused = false;
    autoPausedForDraft = false;
    renderer.setFocusSlot(1);
    host.init(generateSeed(), cfg, { clockMode: 'local', paused: false });
    hud.setStatusMessage('Solo run active (30 Hz)');
  }

  const onKeyDown = (evt: KeyboardEvent): void => {
    if (evt.code === 'Escape') {
      if (hud.closeCoopPanelIfOpen()) {
        evt.stopImmediatePropagation();
      }
      return;
    }
    if (isEditableElement(evt.target)) {
      return;
    }

    const moveBit = mapKeyToMoveBit(evt.code);
    if (moveBit !== 0) {
      evt.preventDefault();
      inputTracker.setHeldBit(moveBit, true);
      flushInputDelta();
      return;
    }

    if (evt.repeat) return;

    if (evt.code === 'ShiftLeft' || evt.code === 'ShiftRight') {
      evt.preventDefault();
      inputTracker.triggerEdge(ACTION_DASH);
      flushInputDelta();
      return;
    }

    if (evt.code === 'KeyR') {
      evt.preventDefault();
      inputTracker.triggerEdge(ACTION_SYSTEM_REBOOT);
      flushInputDelta();
      return;
    }

    if (evt.code === 'Digit1' || evt.code === 'Digit2' || evt.code === 'Digit3') {
      evt.preventDefault();
      const choice: 1 | 2 | 3 =
        evt.code === 'Digit1' ? 1 : evt.code === 'Digit2' ? 2 : 3;
      submitDraftPick(choice);
      return;
    }

    if (evt.code === 'Space') {
      evt.preventDefault();
      if (roomClient !== null && roomClient.isConnected()) {
        roomClient.sendPause(!paused);
      } else {
        autoPausedForDraft = false;
        paused = !paused;
        host.setPaused(paused);
        hud.update(latestHud, paused, 1, latestRoomState);
      }
    }
  };

  const onKeyUp = (evt: KeyboardEvent): void => {
    const moveBit = mapKeyToMoveBit(evt.code);
    if (moveBit !== 0) {
      inputTracker.setHeldBit(moveBit, false);
      flushInputDelta();
    }
  };

  const onWindowBlur = (): void => {
    inputTracker.setHeld(0);
    flushInputDelta();
  };

  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('keyup', onKeyUp);
  window.addEventListener('blur', onWindowBlur);

  startSoloSession();

  const renderLoop = (nowMs: number): void => {
    if (disposed) return;
    const frame = host.getFrontFrame();
    if (frame !== null) {
      renderer.render(frame, host.getInterpolationAlpha(nowMs));
    }
    rafId = window.requestAnimationFrame(renderLoop);
  };
  rafId = window.requestAnimationFrame(renderLoop);

  const cleanup = (): void => {
    if (disposed) return;
    disposed = true;
    window.cancelAnimationFrame(rafId);
    window.removeEventListener('keydown', onKeyDown);
    window.removeEventListener('keyup', onKeyUp);
    window.removeEventListener('blur', onWindowBlur);
    roomClient?.dispose();
    host.dispose();
    worker.terminate();
    renderer.dispose();
  };

  host.bindHmrDispose(import.meta.hot);
  import.meta.hot?.dispose(cleanup);

  return cleanup;
}

const rootEl = document.getElementById('app');
if (rootEl !== null) {
  mountApp(rootEl);
}
