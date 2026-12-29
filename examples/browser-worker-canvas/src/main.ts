import {
  LockstepClient,
  createLockstepClientAdapter,
  createLockstepHostBridge,
  resolveP2pPreference,
  summarizeNetTransport,
} from '@terribleturtles/ironstep/net';
import type { LockstepSyncMode } from '@terribleturtles/ironstep/net';
import {
  PresentationDriver,
  WorkerHost,
} from '@terribleturtles/ironstep/runtime';
import { InputDeltaTracker } from '@terribleturtles/ironstep/sim';
import { FIELD_PROTOCOL } from './protocol.js';
import type { FieldDigestSlotLabel } from './protocol.js';
import { CanvasFieldRenderer } from './renderer.js';
import {
  ACTION_TOGGLE_WALL,
  DEFAULT_FIELD_CONFIG,
  FIELD_REPLAY_CODEC,
  FIELD_SIM_VERSION,
  FIELD_TICK_HZ,
  INPUT_DOWN,
  INPUT_LEFT,
  INPUT_RIGHT,
  INPUT_UP,
  createFieldInputCmd,
} from './sim/fieldSim.js';
import type {
  FieldCmd,
  FieldConfig,
  FieldHud,
  FieldWorldDelta,
} from './sim/fieldSim.js';

const P2P_STORAGE_KEY = 'ironstep.canvasStarter.p2p';
const DEFAULT_SEED = 0x51a27e01;

function requireEl<T extends HTMLElement>(
  id: string,
  ctor: new (...args: never[]) => T,
): T {
  const el = document.getElementById(id);
  if (!(el instanceof ctor)) {
    throw new Error(`Missing required element #${id}`);
  }
  return el;
}

function readStoredP2p(): string | null {
  try {
    return window.localStorage.getItem(P2P_STORAGE_KEY);
  } catch {
    return null;
  }
}

function writeStoredP2p(enabled: boolean): void {
  try {
    window.localStorage.setItem(P2P_STORAGE_KEY, enabled ? '1' : '0');
  } catch {
    // Ignore storage quota / private mode failures
  }
}

function mapKeyToBit(code: string): number {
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

function mountApp(): () => void {
  const canvas = requireEl('arena-canvas', HTMLCanvasElement);
  const roomInput = requireEl('room-id', HTMLInputElement);
  const syncSelect = requireEl('sync-mode', HTMLSelectElement);
  const p2pToggle = requireEl('p2p-toggle', HTMLInputElement);
  const joinBtn = requireEl('join-btn', HTMLButtonElement);
  const soloBtn = requireEl('solo-btn', HTMLButtonElement);
  const badgeEl = requireEl('transport-badge', HTMLElement);
  const telemetryEl = requireEl('telemetry', HTMLElement);
  const errorEl = requireEl('error-banner', HTMLElement);

  const params = new URLSearchParams(window.location.search);
  const initialRoom = params.get('room');
  if (initialRoom !== null && initialRoom.trim().length > 0) {
    roomInput.value = initialRoom.trim();
  }
  if (params.get('mode') === 'lockstep') {
    syncSelect.value = 'lockstep';
  }
  p2pToggle.checked = resolveP2pPreference(window.location.search, readStoredP2p());

  const renderer = new CanvasFieldRenderer(canvas);
  const inputTracker = new InputDeltaTracker({
    heldMask: 0x0f,
    edgeMask: ACTION_TOGGLE_WALL,
  });

  const worker = new Worker(new URL('./worker.ts', import.meta.url), {
    type: 'module',
  });
  const bridge = createLockstepHostBridge<FieldHud>();
  let activeClient: LockstepClient<
    FieldConfig,
    FieldCmd,
    FieldHud,
    FieldDigestSlotLabel
  > | null = null;

  const clientAdapter = createLockstepClientAdapter({
    protocol: FIELD_PROTOCOL,
    replayCodec: FIELD_REPLAY_CODEC,
    simVersion: FIELD_SIM_VERSION,
    createDefaultConfig: () => DEFAULT_FIELD_CONFIG,
  });

  const host = new WorkerHost<FieldConfig, FieldCmd, FieldWorldDelta, FieldHud>(
    worker,
    {
      tickHz: FIELD_TICK_HZ,
      onFrame: (frame, tel) => {
        bridge.onFrame(frame, tel);
      },
      onConfirmedTick: (ev, tel) => {
        bridge.onConfirmedTick(ev, tel);
      },
      onError: (msg) => {
        if (activeClient !== null && activeClient.notifySimError(msg)) {
          return;
        }
        errorEl.textContent = msg;
      },
    },
  );

  const flushInputs = (): void => {
    const nextByte = inputTracker.flush();
    if (nextByte === null) return;
    if (activeClient !== null) {
      const slot = activeClient.getState().slot;
      if (slot >= 1 && slot <= DEFAULT_FIELD_CONFIG.playerCount) {
        activeClient.sendCommands([createFieldInputCmd(slot, nextByte)]);
      }
      return;
    }
    host.enqueue(createFieldInputCmd(1, nextByte));
  };

  let lastTelemetryUpdateMs = 0;
  const driver = new PresentationDriver<FieldWorldDelta, FieldHud>({
    source: host,
    onBeforeRender: () => {
      flushInputs();
    },
    onRender: (frame, alpha, info) => {
      const rollbackCount = host.getTelemetry()?.rollback?.rollbackCount ?? 0;
      renderer.render(frame, alpha, info.dtMs, rollbackCount);
      if (info.nowMs - lastTelemetryUpdateMs >= 150) {
        lastTelemetryUpdateMs = info.nowMs;
        const hud = frame.meta.hud;
        const smoothActive = renderer.getActiveSmoothCount();
        if (activeClient !== null) {
          const st = activeClient.getState();
          const summary = summarizeNetTransport(
            st,
            activeClient.getPeerLinkStates(),
            {
              p2pEnabled: p2pToggle.checked,
              playerCount: hud?.playerCount ?? DEFAULT_FIELD_CONFIG.playerCount,
            },
          );
          badgeEl.textContent = summary.label;
          badgeEl.title = summary.title;
          const rb = activeClient.getRollbackNetMetrics();
          const rbText =
            rb !== null
              ? ` · rb=${rb.rollbackCount} delay=${rb.inputDelayTicks} rtt=${Math.round(rb.rttMs)}ms`
              : '';
          telemetryEl.textContent =
            `Co-op (${st.phase}) · room=${st.roomId ?? '-'} · slot=${st.slot} · ` +
            `tick=${frame.meta.tick} · units=${frame.meta.activeUnits} · ` +
            `fps=${Math.round(info.fps)} · smooth=${smoothActive}${rbText}`;
        } else {
          badgeEl.textContent = 'LOCAL';
          badgeEl.title = 'Local Web Worker simulation';
          telemetryEl.textContent =
            `Solo · tick=${frame.meta.tick} · units=${frame.meta.activeUnits} · ` +
            `walls=${hud?.wallCount ?? 0} · fps=${Math.round(info.fps)} · smooth=${smoothActive}`;
        }
      }
    },
    onRenderError: (err) => {
      errorEl.textContent = err instanceof Error ? err.message : String(err);
    },
  });

  const detachClient = (): void => {
    bridge.detach();
    if (activeClient !== null) {
      activeClient.dispose();
      activeClient = null;
    }
  };

  const startSolo = (): void => {
    errorEl.textContent = '';
    detachClient();
    inputTracker.reset(0);
    renderer.reset();
    host.init(DEFAULT_SEED, { tickHz: FIELD_TICK_HZ, playerCount: 1 }, {
      clockMode: 'local',
      paused: false,
    });
  };

  const joinRoom = async (): Promise<void> => {
    errorEl.textContent = '';
    detachClient();
    inputTracker.reset(0);
    renderer.reset();

    const roomId = roomInput.value.trim() || 'canvas-demo';
    const syncMode: LockstepSyncMode =
      syncSelect.value === 'lockstep' ? 'lockstep' : 'rollback';
    const p2pEnabled = p2pToggle.checked;

    const client = new LockstepClient(host, clientAdapter, {
      syncMode,
      ...(syncMode === 'rollback'
        ? {
            rollback: { maxRollbackFrames: 12, inputDelayTicks: 0 },
            autoInputDelay: true,
          }
        : {}),
      ...(p2pEnabled ? { p2p: { enabled: true } } : {}),
    });
    activeClient = client;
    bridge.attach(client);

    try {
      await client.connect(roomId, {
        seed: DEFAULT_SEED,
        playerCount: 2,
      });
    } catch (err: unknown) {
      errorEl.textContent = err instanceof Error ? err.message : String(err);
    }
  };

  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) {
      return;
    }
    const bit = mapKeyToBit(e.code);
    if (bit !== 0) {
      e.preventDefault();
      inputTracker.setHeldBit(bit, true);
      return;
    }
    if (e.code === 'Space') {
      e.preventDefault();
      inputTracker.triggerEdge(ACTION_TOGGLE_WALL);
    }
  };

  const onKeyUp = (e: KeyboardEvent): void => {
    const bit = mapKeyToBit(e.code);
    if (bit !== 0) {
      inputTracker.setHeldBit(bit, false);
    }
  };

  const onP2pChange = (): void => {
    writeStoredP2p(p2pToggle.checked);
  };
  const onJoinClick = (): void => {
    void joinRoom();
  };
  const onSoloClick = (): void => {
    startSolo();
  };

  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('keyup', onKeyUp);
  p2pToggle.addEventListener('change', onP2pChange);
  joinBtn.addEventListener('click', onJoinClick);
  soloBtn.addEventListener('click', onSoloClick);

  driver.start();
  if (initialRoom !== null && initialRoom.trim().length > 0) {
    void joinRoom();
  } else {
    startSolo();
  }

  return () => {
    window.removeEventListener('keydown', onKeyDown);
    window.removeEventListener('keyup', onKeyUp);
    p2pToggle.removeEventListener('change', onP2pChange);
    joinBtn.removeEventListener('click', onJoinClick);
    soloBtn.removeEventListener('click', onSoloClick);
    driver.dispose();
    detachClient();
    host.dispose();
    worker.terminate();
  };
}

const disposeApp = mountApp();
if (import.meta.hot !== undefined) {
  import.meta.hot.dispose(() => {
    disposeApp();
  });
}
