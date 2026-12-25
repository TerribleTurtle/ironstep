import { describe, expect, it } from 'vitest';
import {
  WS_ERR_INVALID_LOBBY,
  WS_ERR_UNAUTHORIZED,
  createLockstepProtocolCodec,
} from '../protocol/index.ts';
import type { BaseSimCommand, BaseSimConfig } from '../sim/types.ts';
import type { LobbyLaunchPolicy } from '../room/lobbyPolicy.ts';
import { RoomLobbyController } from '../room/roomLobbyController.ts';

const LOBBY_TEST_PROTOCOL = createLockstepProtocolCodec<TestLobbyConfig, BaseSimCommand>({
  isValidMatchStatus: (raw): raw is number => raw === 0,
  encodeConfig: (cfg) => new Uint8Array([cfg.tickHz, cfg.playerCount]),
  decodeConfig: (bytes) => ({ tickHz: 20, playerCount: bytes[1] ?? 2 }),
  encodeCommandPacket: () => new Uint8Array(0),
  decodeCommandPacket: () => ({ branchId: 0, tick: 0, commands: [] }),
  encodeTickCommands: () => new Uint8Array([0]),
  decodeTickCommands: () => [],
});
const {
  encodeServerErrorFrame,
  encodeServerLobbyStateFrame,
  encodeServerPeerRosterFrame,
} = LOBBY_TEST_PROTOCOL;

interface TestLobbyConfig extends BaseSimConfig {
  readonly tickHz: 20;
  readonly playerCount: number;
}

function makeLobbyHarness(policy?: LobbyLaunchPolicy<TestLobbyConfig>) {
  let now = 10_000;
  let config: TestLobbyConfig = { tickHz: 20, playerCount: 2 };
  let connectedMask = 0b11;
  let maxClaimedSlot = 2;
  let nextTimerId = 1;
  const timers = new Map<number, { fn: () => void; delayMs: number }>();
  const sentErrors: Array<{ code: number; msg: string }> = [];
  const broadcasts: Uint8Array[] = [];
  const persisted: Array<{ inLobby: boolean; readyMask: number; launchAtMs: number }> = [];
  const launches: number[] = [];
  const returnsToLobby: number[] = [];
  const committedConfigs: Array<{ seed: number; playerCount: number }> = [];

  const controller = new RoomLobbyController<TestLobbyConfig, WebSocket>({
    state: {
      get initialized() {
        return true;
      },
      get branchId() {
        return 0;
      },
      get currentTick() {
        return 0;
      },
      get roomConfig() {
        return config;
      },
      nowMs: () => now,
    },
    peers: {
      getConnectedPlayerMask: () => connectedMask,
      getConnectedPlayerCount: () => {
        let n = 0;
        for (let i = 0; i < 8; i++) {
          if ((connectedMask & (1 << i)) !== 0) n++;
        }
        return n;
      },
      getDesignatedUploaderSlot: () => 1,
      sendBinary: () => {},
      broadcastBinary: (bytes) => {
        broadcasts.push(bytes);
      },
    },
    protocol: {
      encodeConfig: (cfg) => new Uint8Array([cfg.tickHz, cfg.playerCount]),
      encodeServerErrorFrame: (code, msg) => {
        sentErrors.push({ code, msg });
        return encodeServerErrorFrame(code, msg);
      },
      encodeServerLobbyStateFrame: (payload) =>
        encodeServerLobbyStateFrame(payload),
      encodeServerLobbyConfigFrame: () => new Uint8Array([0x21]),
      encodeServerPeerRosterFrame: (payload) =>
        encodeServerPeerRosterFrame(payload),
    },
    getPlayerCount: (cfg) => cfg.playerCount,
    assertValidRoomPlayerCount: (cfg) => cfg.playerCount,
    getLobbyPolicy: () => policy,
    getMaxClaimedPlayerSlot: () => maxClaimedSlot,
    requirePlayerRole: (_ws, att) => att.slot >= 1 && att.role !== 'spectator',
    encodePlayerDirectoryFrame: () => new Uint8Array([0x1b]),
    persistLobbyColumns: (inLobby, readyMask, launchAtMs) => {
      persisted.push({ inLobby, readyMask, launchAtMs });
    },
    commitLobbyConfig: (nextSeed, validatedConfig) => {
      config = validatedConfig;
      committedConfigs.push({ seed: nextSeed, playerCount: validatedConfig.playerCount });
    },
    onMatchLaunch: (actorSlot) => {
      launches.push(actorSlot);
    },
    onReturnToLobby: (actorSlot) => {
      returnsToLobby.push(actorSlot);
    },
    setTimer: (fn, delayMs) => {
      const id = nextTimerId++;
      timers.set(id, { fn, delayMs });
      return id;
    },
    clearTimer: (handle) => {
      timers.delete(Number(handle));
    },
  });

  const fireNextTimer = (): boolean => {
    const first = timers.entries().next().value;
    if (first === undefined) return false;
    timers.delete(first[0]);
    first[1].fn();
    return true;
  };

  return {
    controller,
    timers,
    sentErrors,
    broadcasts,
    persisted,
    launches,
    returnsToLobby,
    committedConfigs,
    fireNextTimer,
    setNow: (ms: number) => {
      now = ms;
    },
    setConnectedMask: (mask: number) => {
      connectedMask = mask;
    },
    setMaxClaimedSlot: (slot: number) => {
      maxClaimedSlot = slot;
    },
  };
}

describe('RoomLobbyController', () => {
  it('runs countdown policy from first-ready through fast countdown to match launch', () => {
    const h = makeLobbyHarness({
      kind: 'countdown',
      firstReadyCountdownMs: 60_000,
      allReadyCountdownMs: 5_000,
      minPlayersForFastCountdown: 2,
    });
    const pair = new WebSocketPair();
    const ws = pair[1];
    h.controller.resetState(true);

    // Slot 1 readies -> starts 60s countdown
    h.controller.handleReadyFrame(
      ws,
      { slot: 1, playerUid: 'u1', role: 'host' },
      0,
      true,
    );
    expect(h.controller.readyMask).toBe(0b01);
    expect(h.controller.getCountdownMs()).toBe(60_000);
    expect(h.controller.hasActiveTimer).toBe(true);

    // Slot 2 readies -> clamps to 5s fast countdown
    h.controller.handleReadyFrame(
      ws,
      { slot: 2, playerUid: 'u2', role: 'guest' },
      0,
      true,
    );
    expect(h.controller.readyMask).toBe(0b11);
    expect(h.controller.getCountdownMs()).toBe(5_000);

    // Early wake (> 25ms left) reschedules instead of launching
    h.setNow(14_900);
    expect(h.fireNextTimer()).toBe(true);
    expect(h.launches).toEqual([]);
    expect(h.controller.inLobby).toBe(true);
    expect(h.controller.hasActiveTimer).toBe(true);

    // Final wake launches match cleanly
    h.setNow(15_000);
    expect(h.fireNextTimer()).toBe(true);
    expect(h.launches).toEqual([0]);
    expect(h.controller.inLobby).toBe(false);
    expect(h.controller.readyMask).toBe(0);
    expect(h.controller.hasActiveTimer).toBe(false);
  });

  it('rejects non-host config edits, prevents shrinking below claimed seats, and resets readiness on valid config', () => {
    const h = makeLobbyHarness({ kind: 'manual', requireAllConnectedReady: true });
    const pair = new WebSocketPair();
    const ws = pair[1];
    h.controller.resetState(true);
    h.setMaxClaimedSlot(2);

    // Guest cannot update config
    h.controller.handleConfigFrame(
      ws,
      { slot: 2, playerUid: 'u2', role: 'guest' },
      0,
      123,
      { tickHz: 20, playerCount: 4 },
    );
    expect(h.sentErrors[0]?.code).toBe(WS_ERR_UNAUTHORIZED);

    // Host cannot shrink playerCount below claimed seat #2
    h.controller.handleConfigFrame(
      ws,
      { slot: 1, playerUid: 'u1', role: 'host' },
      0,
      123,
      { tickHz: 20, playerCount: 1 },
    );
    expect(h.sentErrors[1]?.code).toBe(WS_ERR_INVALID_LOBBY);

    // Valid expansion commits and clears readyMask
    h.controller.handleReadyFrame(
      ws,
      { slot: 1, playerUid: 'u1', role: 'host' },
      0,
      true,
    );
    expect(h.controller.readyMask).toBe(0b01);
    h.controller.handleConfigFrame(
      ws,
      { slot: 1, playerUid: 'u1', role: 'host' },
      0,
      777,
      { tickHz: 20, playerCount: 4 },
    );
    expect(h.committedConfigs).toEqual([{ seed: 777, playerCount: 4 }]);
    expect(h.controller.readyMask).toBe(0);
  });

  it('reconciles hibernated lobby countdowns on wake and handles returnToLobby', () => {
    const h = makeLobbyHarness();
    const pair = new WebSocketPair();
    const ws = pair[1];

    // Expired deadline on wake with connected players launches immediately
    h.controller.hydrateFromMeta(true, 0b11, 9_500);
    h.controller.reconcileAfterRehydrate();
    expect(h.launches).toEqual([0]);
    expect(h.controller.inLobby).toBe(false);

    // Host returnToLobby delegates to callback
    h.controller.handleReturnToLobbyFrame(
      ws,
      { slot: 1, playerUid: 'u1', role: 'host' },
      0,
    );
    expect(h.returnsToLobby).toEqual([1]);

    // Empty room on wake clears stale launchAtMs & readyMask without launching
    h.setConnectedMask(0);
    h.controller.hydrateFromMeta(true, 0b11, 15_000);
    h.controller.reconcileAfterRehydrate();
    expect(h.controller.readyMask).toBe(0);
    expect(h.controller.launchAtMs).toBe(0);
    expect(h.controller.hasActiveTimer).toBe(false);
  });
});
