import { describe, expect, it } from 'vitest';
import type { RoomSocketConnection } from './browserSocket.ts';
import { ClientLifecycleMachine } from './clientLifecycle.ts';

function createStubSocket(label: string): RoomSocketConnection & { readonly label: string } {
  return {
    label,
    send() {},
    close() {},
  };
}

describe('ClientLifecycleMachine', () => {
  it('enforces explicit connect -> hydrate -> connected -> rehydrating -> connected -> disconnect -> disposed transitions', () => {
    const lc = new ClientLifecycleMachine();
    expect(lc.getState().kind).toBe('disconnected');
    expect(lc.getPhase()).toBe('disconnected');
    expect(lc.isConnected()).toBe(false);
    expect(lc.isActiveOrConnecting()).toBe(false);
    expect(lc.isHydrating()).toBe(false);
    expect(lc.isDisposed()).toBe(false);
    expect(lc.getSocket()).toBeNull();
    expect(lc.getReadySocket()).toBeNull();

    const epoch1 = lc.beginConnect();
    expect(epoch1).toBe(1);
    expect(lc.getState().kind).toBe('connecting');
    expect(lc.getPhase()).toBe('connecting');
    expect(lc.isActiveOrConnecting()).toBe(true);
    expect(lc.isConnected()).toBe(false);

    // Entering initial hydration allows buffering pre-hydration frames even before socket resolves
    expect(lc.beginInitialHydration(epoch1)).toBe(true);
    expect(lc.getState().kind).toBe('hydrating');
    expect(lc.getPhase()).toBe('connecting');
    expect(lc.isHydrating()).toBe(true);
    expect(lc.acceptsSimFrames()).toBe(true);

    const frameA = new Uint8Array([1, 2]);
    expect(lc.enqueuePreHydrationFrame(frameA)).toBe(true);

    const sock1 = createStubSocket('s1');
    expect(lc.attachHydratingSocket(epoch1, sock1)).toBe(true);
    expect(lc.getSocket()).toBe(sock1);
    expect(lc.getReadySocket()).toBeNull(); // still hydrating

    const drained = lc.completeInitialHydration(epoch1);
    expect(drained).toEqual([frameA]);
    expect(lc.getState().kind).toBe('connected');
    expect(lc.getPhase()).toBe('connected');
    expect(lc.isConnected()).toBe(true);
    expect(lc.isHydrating()).toBe(false);
    expect(lc.getReadySocket()).toBe(sock1);
    // Cannot enqueue pre-hydration frames while connected
    expect(lc.enqueuePreHydrationFrame(new Uint8Array([3]))).toBe(false);

    // Rehydration preserves phase='connected' and socket while gating getReadySocket()
    const rehyd1 = lc.beginRehydration(true);
    expect(rehyd1).not.toBeNull();
    expect(lc.getState().kind).toBe('rehydrating');
    expect(lc.getPhase()).toBe('connected');
    expect(lc.isConnected()).toBe(true);
    expect(lc.isHydrating()).toBe(true);
    expect(lc.getSocket()).toBe(sock1);
    expect(lc.getReadySocket()).toBeNull();

    // guardAlreadyHydrating=true rejects overlapping rehydration; false supersedes it
    expect(lc.beginRehydration(true)).toBeNull();
    const rehyd2 = lc.beginRehydration(false);
    expect(rehyd2).not.toBeNull();
    expect(rehyd2?.seq).toBeGreaterThan(rehyd1?.seq ?? 0);

    const frameB = new Uint8Array([4, 5]);
    const frameC = new Uint8Array([6, 7]);
    expect(lc.enqueuePreHydrationFrame(frameC)).toBe(true);
    expect(lc.prependPreHydrationFrames([frameB])).toBe(true);

    // Stale rehydration seq cannot complete
    expect(rehyd1).not.toBeNull();
    expect(rehyd2).not.toBeNull();
    if (rehyd1 === null || rehyd2 === null) {
      throw new Error('Expected rehydration tokens');
    }
    expect(lc.completeRehydration(rehyd1.epoch, rehyd1.seq)).toBeNull();
    const drainedRehyd = lc.completeRehydration(rehyd2.epoch, rehyd2.seq);
    expect(drainedRehyd).toEqual([frameB, frameC]);
    expect(lc.getState().kind).toBe('connected');
    expect(lc.getReadySocket()).toBe(sock1);

    // Disconnect returns previous socket and invalidates epoch
    const detached = lc.disconnect();
    expect(detached).toBe(sock1);
    expect(lc.getState().kind).toBe('disconnected');
    expect(lc.isCurrentEpoch(epoch1)).toBe(false);
    expect(lc.getSocket()).toBeNull();

    // Dispose is terminal
    expect(lc.dispose()).toBeNull();
    expect(lc.isDisposed()).toBe(true);
    expect(lc.getPhase()).toBe('disconnected');
    expect(() => lc.beginConnect()).toThrow(/disposed/i);
  });

  it('records socket close during connect without leaving hydrating state or dropping error', () => {
    const lc = new ClientLifecycleMachine();
    const epoch = lc.beginConnect();
    lc.beginInitialHydration(epoch);
    const sock = createStubSocket('s-close');
    lc.attachHydratingSocket(epoch, sock);

    expect(lc.recordCloseDuringConnect(epoch, 'ws closed 1006')).toBe(true);
    expect(lc.getSocket()).toBeNull();
    expect(lc.getClosedDuringConnectError(epoch)).toBe('ws closed 1006');

    // Completing initial hydration refuses when closedDuringConnectError is set
    expect(lc.completeInitialHydration(epoch)).toBeNull();

    const failSocket = lc.fail('ws closed 1006');
    expect(failSocket).toBeNull();
    expect(lc.getState().kind).toBe('error');
    expect(lc.getPhase()).toBe('error');
    expect(lc.isCurrentEpoch(epoch)).toBe(false);
  });

  it('cancels in-flight rehydration cleanly on roomReset / local branch', () => {
    const lc = new ClientLifecycleMachine();
    const epoch = lc.beginConnect();
    lc.beginInitialHydration(epoch);
    const sock = createStubSocket('s-reset');
    lc.attachHydratingSocket(epoch, sock);
    lc.completeInitialHydration(epoch);

    const rehyd = lc.beginRehydration(false);
    expect(rehyd).not.toBeNull();
    if (rehyd === null) {
      throw new Error('Expected rehydration token');
    }
    lc.enqueuePreHydrationFrame(new Uint8Array([9]));
    expect(lc.isRehydrationCurrent(rehyd.epoch, rehyd.seq)).toBe(true);

    lc.cancelRehydration();
    expect(lc.getState().kind).toBe('connected');
    expect(lc.isHydrating()).toBe(false);
    expect(lc.isRehydrationCurrent(rehyd.epoch, rehyd.seq)).toBe(false);
    expect(lc.isConnectedAtRehydration(rehyd.epoch, rehyd.seq)).toBe(false);
    expect(lc.isCurrentRehydrationSeq(rehyd.epoch, rehyd.seq)).toBe(false);
    expect(lc.getReadySocket()).toBe(sock);
  });

  it('tracks rehydration sequence across completion, nested rehydration, and post-completion cancel', () => {
    const lc = new ClientLifecycleMachine();
    const epoch = lc.beginConnect();
    lc.beginInitialHydration(epoch);
    const sock = createStubSocket('s-nested');
    lc.attachHydratingSocket(epoch, sock);
    lc.completeInitialHydration(epoch);

    const rehyd1 = lc.beginRehydration(false);
    if (rehyd1 === null) {
      throw new Error('Expected rehydration token 1');
    }
    expect(lc.isRehydrationCurrent(rehyd1.epoch, rehyd1.seq)).toBe(true);
    expect(lc.isCurrentRehydrationSeq(rehyd1.epoch, rehyd1.seq)).toBe(true);
    expect(lc.isConnectedAtRehydration(rehyd1.epoch, rehyd1.seq)).toBe(false);

    // Completing rehyd1 transitions to connected at the same seq so drain/error guards stay owned by rehyd1
    expect(lc.completeRehydration(rehyd1.epoch, rehyd1.seq)).toEqual([]);
    expect(lc.isConnectedAtRehydration(rehyd1.epoch, rehyd1.seq)).toBe(true);
    expect(lc.isCurrentRehydrationSeq(rehyd1.epoch, rehyd1.seq)).toBe(true);

    // If a drained frame starts a nested rehydration, rehyd1 is superseded
    const rehyd2 = lc.beginRehydration(false);
    if (rehyd2 === null) {
      throw new Error('Expected rehydration token 2');
    }
    expect(lc.isConnectedAtRehydration(rehyd1.epoch, rehyd1.seq)).toBe(false);
    expect(lc.isCurrentRehydrationSeq(rehyd1.epoch, rehyd1.seq)).toBe(false);
    expect(lc.isRehydrationCurrent(rehyd2.epoch, rehyd2.seq)).toBe(true);

    // Completing rehyd2 then cancelling (e.g. roomReset during drain) invalidates rehyd2
    expect(lc.completeRehydration(rehyd2.epoch, rehyd2.seq)).toEqual([]);
    expect(lc.isConnectedAtRehydration(rehyd2.epoch, rehyd2.seq)).toBe(true);
    lc.cancelRehydration();
    expect(lc.isConnectedAtRehydration(rehyd2.epoch, rehyd2.seq)).toBe(false);
    expect(lc.isCurrentRehydrationSeq(rehyd2.epoch, rehyd2.seq)).toBe(false);
  });
});
