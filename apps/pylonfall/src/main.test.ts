import { describe, expect, it } from 'vitest';
import { bootstrapInitialSession } from './main.ts';

describe('Pylon Fall initial ?room= deep-link bootstrap fallback', () => {
  it('falls back to solo startSession() and preserves the failure error when ?room= join fails', async () => {
    const events: string[] = [];
    let currentError: string | null = null;
    let soloStarted = 0;

    await bootstrapInitialSession({
      initialRoomParam: 'expired-room-404',
      initialSpectator: false,
      setCoopRoomDraft: (roomId) => events.push(`draft:${roomId}`),
      joinCoopRoom: async (roomId) => {
        events.push(`join:${roomId}`);
        currentError = 'Room expired-room-404 not found';
        return { ok: false, error: currentError };
      },
      startSoloSession: () => {
        soloStarted++;
        events.push('startSolo');
        // Mirrors real startSession() clearing HUD errors via applySessionConfig()
        currentError = null;
      },
      showError: (msg) => {
        currentError = msg;
        events.push(`error:${msg}`);
      },
      isDisposed: () => false,
      isRoomActiveOrConnecting: () => false,
    });

    expect(soloStarted).toBe(1);
    expect(currentError).toBe('Room expired-room-404 not found');
    expect(events).toEqual([
      'draft:expired-room-404',
      'join:expired-room-404',
      'startSolo',
      'error:Room expired-room-404 not found',
    ]);
  });

  it('does not fall back to solo when ?room= join succeeds or app was disposed mid-join', async () => {
    let soloStarted = 0;

    await bootstrapInitialSession({
      initialRoomParam: 'live-room-1',
      initialSpectator: false,
      setCoopRoomDraft: () => {},
      joinCoopRoom: async () => ({ ok: true }),
      startSoloSession: () => {
        soloStarted++;
      },
      showError: () => {},
      isDisposed: () => false,
      isRoomActiveOrConnecting: () => true,
    });
    expect(soloStarted).toBe(0);

    await bootstrapInitialSession({
      initialRoomParam: 'aborted-room',
      initialSpectator: false,
      setCoopRoomDraft: () => {},
      joinCoopRoom: async () => ({ ok: false, error: 'Network error' }),
      startSoloSession: () => {
        soloStarted++;
      },
      showError: () => {},
      isDisposed: () => true,
      isRoomActiveOrConnecting: () => false,
    });
    expect(soloStarted).toBe(0);
  });

  it('starts solo immediately when ?room= is absent or invalid', async () => {
    let soloStarted = 0;
    let joinCalls = 0;

    await bootstrapInitialSession({
      initialRoomParam: null,
      initialSpectator: false,
      setCoopRoomDraft: () => {},
      joinCoopRoom: async () => {
        joinCalls++;
        return { ok: true };
      },
      startSoloSession: () => {
        soloStarted++;
      },
      showError: () => {},
      isDisposed: () => false,
      isRoomActiveOrConnecting: () => false,
    });

    await bootstrapInitialSession({
      initialRoomParam: '!!bad!!',
      initialSpectator: false,
      setCoopRoomDraft: () => {},
      joinCoopRoom: async () => {
        joinCalls++;
        return { ok: true };
      },
      startSoloSession: () => {
        soloStarted++;
      },
      showError: () => {},
      isDisposed: () => false,
      isRoomActiveOrConnecting: () => false,
    });

    expect(joinCalls).toBe(0);
    expect(soloStarted).toBe(2);
  });
});
