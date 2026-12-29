import type { RoomSocketConnection } from './browserSocket.ts';
import type { RoomConnectionPhase } from './types.ts';

/**
 * Explicit discriminated-union lifecycle state for `LockstepClient`.
 * Eliminates illegal combinations of `phase`, `socket`, `hydrating`,
 * `preHydrationFrames`, `connectionEpoch`, `rehydrationSeq`, and `disposed`.
 */
export type ClientLifecycleState =
  | {
      readonly kind: 'disconnected';
      readonly epoch: number;
    }
  | {
      readonly kind: 'connecting';
      readonly epoch: number;
    }
  | {
      readonly kind: 'hydrating';
      readonly epoch: number;
      readonly socket: RoomSocketConnection | null;
      readonly preHydrationFrames: Uint8Array[];
      readonly closedDuringConnectError: string | null;
    }
  | {
      readonly kind: 'connected';
      readonly epoch: number;
      readonly socket: RoomSocketConnection;
      readonly rehydrationSeq: number;
    }
  | {
      readonly kind: 'rehydrating';
      readonly epoch: number;
      readonly socket: RoomSocketConnection;
      readonly rehydrationSeq: number;
      readonly preHydrationFrames: Uint8Array[];
    }
  | {
      readonly kind: 'error';
      readonly epoch: number;
      readonly message: string;
    }
  | {
      readonly kind: 'disposed';
      readonly epoch: number;
    };

export interface RehydrationToken {
  readonly epoch: number;
  readonly seq: number;
}

/**
 * Internal explicit lifecycle state machine owned by `LockstepClient`.
 */
export class ClientLifecycleMachine {
  private state: ClientLifecycleState = { kind: 'disconnected', epoch: 0 };

  public getState(): ClientLifecycleState {
    return this.state;
  }

  public getPhase(): RoomConnectionPhase {
    switch (this.state.kind) {
      case 'disconnected':
      case 'disposed':
        return 'disconnected';
      case 'connecting':
      case 'hydrating':
        return 'connecting';
      case 'connected':
      case 'rehydrating':
        return 'connected';
      case 'error':
        return 'error';
    }
  }

  public isDisposed(): boolean {
    return this.state.kind === 'disposed';
  }

  public isConnected(): boolean {
    return this.state.kind === 'connected' || this.state.kind === 'rehydrating';
  }

  public isActiveOrConnecting(): boolean {
    return (
      this.state.kind === 'connecting' ||
      this.state.kind === 'hydrating' ||
      this.state.kind === 'connected' ||
      this.state.kind === 'rehydrating'
    );
  }

  public isHydrating(): boolean {
    return this.state.kind === 'hydrating' || this.state.kind === 'rehydrating';
  }

  public acceptsSimFrames(): boolean {
    return (
      this.state.kind === 'hydrating' ||
      this.state.kind === 'connected' ||
      this.state.kind === 'rehydrating'
    );
  }

  public getSocket(): RoomSocketConnection | null {
    switch (this.state.kind) {
      case 'hydrating':
      case 'connected':
      case 'rehydrating':
        return this.state.socket;
      default:
        return null;
    }
  }

  /**
   * Return the active socket strictly when connected and NOT hydrating/disposed.
   */
  public getReadySocket(): RoomSocketConnection | null {
    return this.state.kind === 'connected' ? this.state.socket : null;
  }

  public isCurrentEpoch(epoch: number): boolean {
    return this.state.kind !== 'disposed' && this.state.epoch === epoch;
  }

  public isRehydrationCurrent(epoch: number, seq: number): boolean {
    return (
      this.state.kind === 'rehydrating' &&
      this.state.epoch === epoch &&
      this.state.rehydrationSeq === seq
    );
  }

  /**
   * True strictly when still in `connected` at `(epoch, seq)` immediately after
   * `completeRehydration(epoch, seq)` — returns `false` if a drained frame triggered
   * a nested rehydration, `roomReset`/`cancelRehydration`, disconnect, or failure.
   */
  public isConnectedAtRehydration(epoch: number, seq: number): boolean {
    return (
      this.state.kind === 'connected' &&
      this.state.epoch === epoch &&
      this.state.rehydrationSeq === seq
    );
  }

  /**
   * True when the lifecycle is still owned by rehydration `(epoch, seq)` — either
   * while `rehydrating` or immediately after `completeRehydration` (`connected` at
   * the same `rehydrationSeq`) so post-completion drain errors are never swallowed.
   */
  public isCurrentRehydrationSeq(epoch: number, seq: number): boolean {
    return (
      (this.state.kind === 'rehydrating' || this.state.kind === 'connected') &&
      this.state.epoch === epoch &&
      this.state.rehydrationSeq === seq
    );
  }

  public beginConnect(): number {
    if (this.state.kind === 'disposed') {
      throw new Error('ClientLifecycleMachine has already been disposed');
    }
    const nextEpoch = this.state.epoch + 1;
    this.state = { kind: 'connecting', epoch: nextEpoch };
    return nextEpoch;
  }

  public beginInitialHydration(epoch: number): boolean {
    if (this.state.kind !== 'connecting' || this.state.epoch !== epoch) {
      return false;
    }
    this.state = {
      kind: 'hydrating',
      epoch,
      socket: null,
      preHydrationFrames: [],
      closedDuringConnectError: null,
    };
    return true;
  }

  public attachHydratingSocket(
    epoch: number,
    socket: RoomSocketConnection,
  ): boolean {
    if (
      this.state.kind !== 'hydrating' ||
      this.state.epoch !== epoch ||
      this.state.closedDuringConnectError !== null
    ) {
      return false;
    }
    this.state = {
      ...this.state,
      socket,
    };
    return true;
  }

  public recordCloseDuringConnect(epoch: number, message: string): boolean {
    if (this.state.kind !== 'hydrating' || this.state.epoch !== epoch) {
      return false;
    }
    this.state = {
      ...this.state,
      socket: null,
      closedDuringConnectError: message,
    };
    return true;
  }

  public getClosedDuringConnectError(epoch: number): string | null {
    if (this.state.kind !== 'hydrating' || this.state.epoch !== epoch) {
      return null;
    }
    return this.state.closedDuringConnectError;
  }

  public enqueuePreHydrationFrame(frame: Uint8Array): boolean {
    if (this.state.kind !== 'hydrating' && this.state.kind !== 'rehydrating') {
      return false;
    }
    this.state.preHydrationFrames.push(frame);
    return true;
  }

  public prependPreHydrationFrames(frames: readonly Uint8Array[]): boolean {
    if (
      (this.state.kind !== 'hydrating' && this.state.kind !== 'rehydrating') ||
      frames.length === 0
    ) {
      return false;
    }
    if (this.state.preHydrationFrames.length === 0) {
      this.state.preHydrationFrames.push(...frames);
    } else {
      this.state.preHydrationFrames.unshift(...frames);
    }
    return true;
  }

  public completeInitialHydration(epoch: number): Uint8Array[] | null {
    if (
      this.state.kind !== 'hydrating' ||
      this.state.epoch !== epoch ||
      this.state.socket === null ||
      this.state.closedDuringConnectError !== null
    ) {
      return null;
    }
    const queued = this.state.preHydrationFrames;
    this.state = {
      kind: 'connected',
      epoch,
      socket: this.state.socket,
      rehydrationSeq: 0,
    };
    return queued;
  }

  public beginRehydration(
    guardAlreadyHydrating: boolean,
  ): RehydrationToken | null {
    if (this.state.kind === 'connected') {
      const nextSeq = this.state.rehydrationSeq + 1;
      const epoch = this.state.epoch;
      this.state = {
        kind: 'rehydrating',
        epoch,
        socket: this.state.socket,
        rehydrationSeq: nextSeq,
        preHydrationFrames: [],
      };
      return { epoch, seq: nextSeq };
    }
    if (this.state.kind === 'rehydrating') {
      if (guardAlreadyHydrating) {
        return null;
      }
      const nextSeq = this.state.rehydrationSeq + 1;
      const epoch = this.state.epoch;
      this.state = {
        kind: 'rehydrating',
        epoch,
        socket: this.state.socket,
        rehydrationSeq: nextSeq,
        preHydrationFrames: [],
      };
      return { epoch, seq: nextSeq };
    }
    return null;
  }

  public completeRehydration(epoch: number, seq: number): Uint8Array[] | null {
    if (
      this.state.kind !== 'rehydrating' ||
      this.state.epoch !== epoch ||
      this.state.rehydrationSeq !== seq
    ) {
      return null;
    }
    const queued = this.state.preHydrationFrames;
    this.state = {
      kind: 'connected',
      epoch,
      socket: this.state.socket,
      rehydrationSeq: seq,
    };
    return queued;
  }

  public cancelRehydration(): void {
    if (this.state.kind === 'rehydrating' || this.state.kind === 'connected') {
      this.state = {
        kind: 'connected',
        epoch: this.state.epoch,
        socket: this.state.socket,
        rehydrationSeq: this.state.rehydrationSeq + 1,
      };
    }
  }

  public fail(message: string): RoomSocketConnection | null {
    if (this.state.kind === 'disposed') {
      return null;
    }
    const prevSocket = this.getSocket();
    const nextEpoch = this.state.epoch + 1;
    this.state = { kind: 'error', epoch: nextEpoch, message };
    return prevSocket;
  }

  public disconnect(): RoomSocketConnection | null {
    if (this.state.kind === 'disposed') {
      return null;
    }
    const prevSocket = this.getSocket();
    const nextEpoch = this.state.epoch + 1;
    this.state = { kind: 'disconnected', epoch: nextEpoch };
    return prevSocket;
  }

  public dispose(): RoomSocketConnection | null {
    if (this.state.kind === 'disposed') {
      return null;
    }
    const prevSocket = this.getSocket();
    const nextEpoch = this.state.epoch + 1;
    this.state = { kind: 'disposed', epoch: nextEpoch };
    return prevSocket;
  }
}
