import { WorkerHost } from '@terribleturtles/ironstep/runtime';
import { InputDeltaTracker } from '@terribleturtles/ironstep/sim';
import { NullSwarmSoundEngine } from './game/audio/soundEngine.ts';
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
import {
  exportNswmReplayFromState,
  verifyNswmReplay,
} from './game/sim/replay.ts';
import { NullSwarmHud } from './ui/Hud.ts';

interface NullSwarmAudioProbe {
  readonly getState: () => 'uninitialized' | 'suspended' | 'running' | 'closed';
  readonly triggerProbeCue: () => boolean;
  readonly samplePeak: () => number;
}

declare global {
  interface Window {
    __nsAudioProbe?: NullSwarmAudioProbe;
  }
}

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

function parseQuerySeed(): number | null {
  try {
    const raw = new URLSearchParams(window.location.search).get('seed');
    if (raw === null || raw.trim() === '') return null;
    const parsed = Number.parseInt(raw.trim(), 10);
    if (!Number.isFinite(parsed) || parsed <= 0) return null;
    return parsed >>> 0;
  } catch {
    return null;
  }
}

function parseQueryRoom(): string | null {
  try {
    const raw = new URLSearchParams(window.location.search).get('room');
    if (raw === null) return null;
    const trimmed = raw.trim();
    return isValidRoomId(trimmed) ? trimmed : null;
  } catch {
    return null;
  }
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
  let currentSeed = parseQuerySeed() ?? generateSeed();
  let paused = false;
  let autoPausedForDraft = false;
  let autoPausedForScorecard = false;
  let localSeq = 1;
  let rafId = 0;
  let disposed = false;

  const sound = new NullSwarmSoundEngine();
  const inputTracker = new InputDeltaTracker({
    heldMask: INPUT_MOVE_MASK,
    edgeMask: INPUT_EDGE_MASK,
  });

  const worker = new Worker(new URL('./game/worker.ts', import.meta.url), {
    type: 'module',
  });

  let roomClient: NullSwarmRoomClient | null = null;

  function getLocalSlot(): number {
    return latestRoomState !== null && latestRoomState.phase === 'connected'
      ? latestRoomState.slot
      : 1;
  }

  function submitDraftPick(choice: 1 | 2 | 3): void {
    sound.unlock();
    sound.play('draft_pick');
    inputTracker.setEdgeField(ACTION_DRAFT_MASK, choice << ACTION_DRAFT_SHIFT);
    flushInputDelta();
    if (
      autoPausedForDraft &&
      (roomClient === null || !roomClient.isActiveOrConnecting())
    ) {
      autoPausedForDraft = false;
      paused = false;
      host.setPaused(false);
    }
  }

  function exportCurrentReplay(): void {
    void (async () => {
      try {
        if (roomClient !== null && roomClient.isConnected()) {
          const exported = await roomClient.exportFullReplay();
          downloadNswm(`nullswarm-room-t${exported.tick}.nswm`, exported.bytes);
          const msg = `Exported room .nswm (${exported.bytes.byteLength} B · t=${exported.tick})`;
          hud.setStatusMessage(msg);
          hud.scorecardDialog.setReplayStatus(msg, true);
          return;
        }
        const exported = await host.exportState({ includeCommands: true });
        const bytes = exportNswmReplayFromState(exported);
        downloadNswm(`nullswarm-solo-t${exported.tick}.nswm`, bytes);
        const msg = `Exported solo .nswm (${bytes.byteLength} B · t=${exported.tick})`;
        hud.setStatusMessage(msg);
        hud.scorecardDialog.setReplayStatus(msg, true);
      } catch (err: unknown) {
        const msg = `Export failed: ${err instanceof Error ? err.message : String(err)}`;
        hud.setStatusMessage(msg);
        hud.scorecardDialog.setReplayStatus(msg, false);
      }
    })();
  }

  function handleVerifyReplayBytes(bytes: Uint8Array, filename: string): void {
    try {
      const result = verifyNswmReplay(bytes);
      const hex = `0x${(result.actualHash >>> 0).toString(16).padStart(8, '0')}`;
      if (result.verified) {
        const msg = `VERIFIED ${filename} · t=${result.finalTick} · ${result.totalKills} kills · Lvl ${result.teamLevel} · ${result.totalReboots} reboots · ${hex}`;
        hud.setStatusMessage(msg);
        hud.scorecardDialog.setReplayStatus(msg, true);
      } else {
        const expHex = `0x${(result.expectedHash >>> 0).toString(16).padStart(8, '0')}`;
        const msg = `MISMATCH ${filename} · expected ${expHex} got ${hex}`;
        hud.setStatusMessage(msg);
        hud.scorecardDialog.setReplayStatus(msg, false);
      }
    } catch (err: unknown) {
      const msg = `Invalid .nswm (${filename}): ${err instanceof Error ? err.message : String(err)}`;
      hud.setStatusMessage(msg);
      hud.scorecardDialog.setReplayStatus(msg, false);
    }
  }

  const hud = new NullSwarmHud(mountEl, {
    onReboot: () => {
      sound.unlock();
      inputTracker.triggerEdge(ACTION_SYSTEM_REBOOT);
      flushInputDelta();
    },
    onDash: () => {
      sound.unlock();
      inputTracker.triggerEdge(ACTION_DASH);
      flushInputDelta();
    },
    onTouchMoveMask: (moveMask) => {
      sound.unlock();
      inputTracker.setHeld(moveMask);
      flushInputDelta();
    },
    onTogglePause: () => {
      sound.unlock();
      if (roomClient !== null && roomClient.isActiveOrConnecting()) {
        if (roomClient.isConnected()) {
          roomClient.sendPause(!paused);
        }
      } else {
        autoPausedForDraft = false;
        autoPausedForScorecard = false;
        paused = !paused;
        host.setPaused(paused);
        hud.update(latestHud, paused, 1, latestRoomState, currentSeed);
      }
    },
    onToggleMute: () => {
      sound.unlock();
      const nextMuted = sound.toggleMute();
      hud.setAudioMutePressed(nextMuted);
    },
    onToggleShake: () => {
      sound.unlock();
      const nextShake = renderer.toggleShake();
      hud.setShakePressed(nextShake);
    },
    onOpenScorecard: () => {
      sound.unlock();
      if (latestHud === undefined) return;
      const isCoopActive = roomClient !== null && roomClient.isActiveOrConnecting();
      if (!isCoopActive && !paused && latestHud.matchStatus === MATCH_STATUS_ACTIVE) {
        autoPausedForScorecard = true;
        paused = true;
        host.setPaused(true);
        hud.update(latestHud, paused, 1, latestRoomState, currentSeed);
      }
      hud.scorecardDialog.openManual({
        hud: latestHud,
        localSlot: getLocalSlot(),
        seed: currentSeed,
        isCoop: isCoopActive,
      });
    },
    onResumeFromScorecard: () => {
      if (
        autoPausedForScorecard &&
        (roomClient === null || !roomClient.isActiveOrConnecting())
      ) {
        autoPausedForScorecard = false;
        paused = false;
        host.setPaused(false);
        hud.update(latestHud, paused, 1, latestRoomState, currentSeed);
      }
    },
    onRetrySameSeed: () => {
      sound.unlock();
      roomClient?.disconnect();
      latestRoomState = null;
      startSoloSession(currentSeed);
    },
    onRestartSolo: () => {
      sound.unlock();
      roomClient?.disconnect();
      latestRoomState = null;
      startSoloSession(generateSeed());
    },
    onExportReplay: () => {
      sound.unlock();
      exportCurrentReplay();
    },
    onVerifyReplayBytes: handleVerifyReplayBytes,
    onJoinRoom: (roomId, playerCount) => {
      sound.unlock();
      if (!isValidRoomId(roomId)) {
        hud.setStatusMessage('Invalid room ID (use 3-32 letters, numbers, - or _)');
        return;
      }
      if (roomClient === null) return;
      autoPausedForDraft = false;
      autoPausedForScorecard = false;
      inputTracker.reset(0);
      hud.touchControls.reset();
      hud.scorecardDialog.reset();
      renderer.resetVisualEffects();
      sound.resetSession();
      hud.setStatusMessage(`Joining room ${roomId}...`);
      void roomClient
        .connect(roomId, { playerCount })
        .then((state) => {
          if (state.phase !== 'connected') {
            return;
          }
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
      startSoloSession(generateSeed());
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
  hud.setAudioMutePressed(sound.isMuted());
  hud.setShakePressed(renderer.isShakeEnabled());

  const queryRoom = parseQueryRoom();
  if (queryRoom !== null) {
    hud.setDefaultRoomId(queryRoom);
  }

  window.__nsAudioProbe = {
    getState: () => sound.getBackendState(),
    triggerProbeCue: () => sound.play('draft_pick'),
    samplePeak: () => sound.sampleOutputPeak(),
  };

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
      const isCoopActive = roomClient !== null && roomClient.isActiveOrConnecting();
      const localSlot = getLocalSlot();

      sound.processSimFrame(
        frame.meta.tick,
        frame.meta.fxEvents,
        latestHud?.matchStatus ?? MATCH_STATUS_ACTIVE,
      );

      // 1P solo: classic instant local pause on pending draft; 2-4P co-op: 0 combat freezes
      if (latestHud !== undefined) {
        const localRunner =
          latestHud.runners.find((r) => r.slot === localSlot) ??
          latestHud.runners[0];
        const wantsDraftPause = shouldAutoPauseForDraft(
          latestHud.runners.length,
          isCoopActive,
          localRunner?.pendingDrafts ?? 0,
        );
        if (wantsDraftPause && !paused && !hud.scorecardDialog.isOpen()) {
          autoPausedForDraft = true;
          paused = true;
          host.setPaused(true);
        }
      }

      hud.update(latestHud, paused, localSlot, latestRoomState, currentSeed);

      if (isCoopActive && roomClient !== null) {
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
    onSessionConfig: (seed) => {
      currentSeed = seed >>> 0;
    },
    onStateChange: (state) => {
      latestRoomState = state;
      if (state.phase === 'connected') {
        autoPausedForDraft = false;
        autoPausedForScorecard = false;
        renderer.setFocusSlot(state.slot);
      }
      hud.update(
        latestHud,
        state.phase === 'connected' ? state.paused : paused,
        state.phase === 'connected' ? state.slot : 1,
        state,
        currentSeed,
      );
    },
    onError: (message) => {
      hud.setStatusMessage(message);
    },
  });

  function flushInputDelta(): void {
    const byte = inputTracker.flush();
    if (byte === null) return;
    if (roomClient !== null && roomClient.isActiveOrConnecting()) {
      if (roomClient.isConnected()) {
        roomClient.sendInputByte(byte);
      }
      return;
    }
    const telemetry = host.getTelemetry();
    const nextTick = ((telemetry?.tick ?? 0) + 1) >>> 0;
    host.enqueue(createInputDeltaCmd(nextTick, localSeq++, 1, byte));
  }

  function startSoloSession(seed: number): void {
    currentSeed = seed >>> 0;
    const cfg = createDefaultNullSwarmConfig({ playerCount: 1 });
    inputTracker.reset(0);
    hud.touchControls.reset();
    hud.scorecardDialog.reset();
    renderer.resetVisualEffects();
    sound.resetSession();
    localSeq = 1;
    paused = false;
    autoPausedForDraft = false;
    autoPausedForScorecard = false;
    renderer.setFocusSlot(1);
    host.init(currentSeed, cfg, { clockMode: 'local', paused: false });
    hud.setStatusMessage(`Solo run active (Seed ${currentSeed} · 30 Hz)`);
  }

  const onFirstPointerUnlock = (): void => {
    sound.unlock();
  };

  const onVisibilityChange = (): void => {
    if (
      document.visibilityState === 'hidden' &&
      (roomClient === null || !roomClient.isActiveOrConnecting()) &&
      !paused
    ) {
      inputTracker.setHeld(0);
      hud.touchControls.reset();
      paused = true;
      host.setPaused(true);
      hud.update(latestHud, paused, 1, latestRoomState, currentSeed);
    }
  };

  const onKeyDown = (evt: KeyboardEvent): void => {
    sound.unlock();

    if (evt.code === 'Escape') {
      if (hud.closeCoopPanelIfOpen()) {
        evt.stopImmediatePropagation();
      }
      return;
    }
    if (isEditableElement(evt.target)) {
      return;
    }

    if (!evt.repeat && evt.code === 'KeyM') {
      evt.preventDefault();
      const nextMuted = sound.toggleMute();
      hud.setAudioMutePressed(nextMuted);
      return;
    }

    if (hud.scorecardDialog.isOpen()) {
      return;
    }

    if (
      !evt.repeat &&
      (evt.code === 'Digit1' || evt.code === 'Digit2' || evt.code === 'Digit3')
    ) {
      evt.preventDefault();
      const choice: 1 | 2 | 3 =
        evt.code === 'Digit1' ? 1 : evt.code === 'Digit2' ? 2 : 3;
      submitDraftPick(choice);
      return;
    }

    if (hud.isSoloDraftOpen()) {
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

    if (evt.code === 'Space') {
      evt.preventDefault();
      if (roomClient !== null && roomClient.isActiveOrConnecting()) {
        if (roomClient.isConnected()) {
          roomClient.sendPause(!paused);
        }
      } else {
        autoPausedForDraft = false;
        autoPausedForScorecard = false;
        paused = !paused;
        host.setPaused(paused);
        hud.update(latestHud, paused, 1, latestRoomState, currentSeed);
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
    hud.touchControls.reset();
    flushInputDelta();
  };

  window.addEventListener('pointerdown', onFirstPointerUnlock, { passive: true });
  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('keyup', onKeyUp);
  window.addEventListener('blur', onWindowBlur);
  document.addEventListener('visibilitychange', onVisibilityChange);

  startSoloSession(currentSeed);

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
    window.removeEventListener('pointerdown', onFirstPointerUnlock);
    window.removeEventListener('keydown', onKeyDown);
    window.removeEventListener('keyup', onKeyUp);
    window.removeEventListener('blur', onWindowBlur);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    delete window.__nsAudioProbe;
    sound.dispose();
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
