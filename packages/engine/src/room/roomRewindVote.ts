import { countMaskBits } from '../protocol/index.ts';
import type {
  RewindProposalReason,
  RoomCatchupRewindProposal,
  ServerRewindProposalPayload,
} from '../protocol/index.ts';
import {
  decodeRewindReasonCode,
  encodeRewindReasonCode,
} from '../protocol/types.ts';
import {
  computeMajorityVotesRequired,
  decodeStoredPauseCode,
  encodeStoredPauseCode,
  maskToSlotSet,
  slotSetToMask,
} from './roomHelpers.ts';
import type { StoredRewindProposalRow } from './roomStore.ts';

export interface ActiveRewindProposal {
  readonly branchId: number;
  readonly targetTick: number;
  readonly proposerSlot: number;
  pause: boolean | undefined;
  reason: RewindProposalReason | undefined;
  readonly votedSlots: Set<number>;
  readonly declinedSlots: Set<number>;
}

export interface RecordRewindVoteInput {
  readonly voterSlot: number;
  readonly branchId: number;
  readonly currentBranchId: number;
  readonly rawTargetTick: number;
  readonly currentTick: number;
  readonly connectedPlayerCount: number;
  readonly connectedPlayerMask?: number;
  readonly pause?: boolean;
  readonly reason?: RewindProposalReason;
}

export interface RecordRewindCancelInput {
  readonly actorSlot: number;
  readonly branchId: number;
  readonly currentBranchId: number;
  readonly connectedPlayerCount: number;
  readonly connectedPlayerMask: number;
}

export interface RewindDisconnectInput {
  readonly disconnectedSlot: number;
  readonly currentBranchId: number;
  readonly remainingPlayerCount: number;
  readonly remainingPlayerMask: number;
}

export type RewindVoteOutcome =
  | { readonly kind: 'noop' }
  | {
      readonly kind: 'updated';
      readonly proposalPayload: ServerRewindProposalPayload;
    }
  | {
      readonly kind: 'cancelled';
      readonly shouldBroadcast: boolean;
      readonly proposalPayload: ServerRewindProposalPayload;
    }
  | {
      readonly kind: 'commit';
      readonly targetTick: number;
      readonly nextPaused: boolean;
      readonly actorSlot: number;
    };

/**
 * Pure state machine for collaborative rewind proposals, majority quorum evaluation,
 * proposer cancellation, peer declines, and disconnect re-evaluation.
 */
export class RoomRewindVoteState {
  private readonly maxPlayers: number;
  private proposal: ActiveRewindProposal | null = null;

  public constructor(maxPlayers: number) {
    this.maxPlayers = maxPlayers;
  }

  public get active(): ActiveRewindProposal | null {
    return this.proposal;
  }

  public hasActiveOnBranch(branchId: number): boolean {
    return this.proposal !== null && this.proposal.branchId === branchId;
  }

  public clear(): void {
    this.proposal = null;
  }

  private pruneOfflineSlots(connectedPlayerMask: number): void {
    const prop = this.proposal;
    if (prop === null) {
      return;
    }
    for (const s of [...prop.votedSlots]) {
      if ((connectedPlayerMask & (1 << (s - 1))) === 0) {
        prop.votedSlots.delete(s);
      }
    }
    for (const s of [...prop.declinedSlots]) {
      if ((connectedPlayerMask & (1 << (s - 1))) === 0) {
        prop.declinedSlots.delete(s);
      }
    }
  }

  /**
   * Rehydrates an active proposal from SQLite storage. Returns `true` when an
   * existing stored row was stale/invalid and should be deleted from storage.
   */
  public rehydrate(
    row: StoredRewindProposalRow | null,
    branchId: number,
    maxPersistedTick: number,
    connectedPlayerMask?: number,
  ): boolean {
    if (
      row !== null &&
      (row.branchId >>> 0) === branchId &&
      (row.targetTick >>> 0) <= maxPersistedTick &&
      row.proposerSlot >= 1 &&
      row.proposerSlot <= this.maxPlayers
    ) {
      let parsedReason: RewindProposalReason | undefined;
      try {
        parsedReason = decodeRewindReasonCode(row.reasonCode);
      } catch {
        parsedReason = undefined;
      }
      const effectiveVotedMask =
        connectedPlayerMask !== undefined
          ? row.votedMask & connectedPlayerMask
          : row.votedMask;
      const effectiveDeclinedMask =
        connectedPlayerMask !== undefined
          ? row.declinedMask & connectedPlayerMask
          : row.declinedMask;
      const votedSlots = maskToSlotSet(effectiveVotedMask, this.maxPlayers);
      const declinedSlots = maskToSlotSet(effectiveDeclinedMask, this.maxPlayers);
      if (votedSlots.size === 0) {
        this.proposal = null;
        return true;
      }
      if (connectedPlayerMask !== undefined) {
        const connectedCount = countMaskBits(connectedPlayerMask);
        const votesRequired = computeMajorityVotesRequired(connectedCount);
        const possibleYesVotes = connectedCount - declinedSlots.size;
        if (connectedCount === 0 || possibleYesVotes < votesRequired) {
          this.proposal = null;
          return true;
        }
      }
      this.proposal = {
        branchId,
        targetTick: row.targetTick >>> 0,
        proposerSlot: row.proposerSlot,
        pause: decodeStoredPauseCode(row.pauseCode),
        reason: parsedReason,
        votedSlots,
        declinedSlots,
      };
      return false;
    }
    this.proposal = null;
    return row !== null;
  }

  public toStorageRow(): StoredRewindProposalRow | null {
    const prop = this.proposal;
    if (prop === null) {
      return null;
    }
    return {
      branchId: prop.branchId,
      targetTick: prop.targetTick,
      proposerSlot: prop.proposerSlot,
      pauseCode: encodeStoredPauseCode(prop.pause),
      reasonCode: encodeRewindReasonCode(prop.reason),
      votedMask: slotSetToMask(prop.votedSlots, this.maxPlayers),
      declinedMask: slotSetToMask(prop.declinedSlots, this.maxPlayers),
    };
  }

  public buildActivePayload(
    activePlayers: number,
    connectedPlayerMask?: number,
  ): ServerRewindProposalPayload {
    const prop = this.proposal;
    if (prop === null) {
      throw new Error('No active rewindProposal');
    }
    if (connectedPlayerMask !== undefined) {
      this.pruneOfflineSlots(connectedPlayerMask);
    }
    const votesRequired = computeMajorityVotesRequired(activePlayers);
    const votedMask = slotSetToMask(prop.votedSlots, this.maxPlayers);
    const declinedMask = slotSetToMask(prop.declinedSlots, this.maxPlayers);
    return {
      proposerSlot: prop.proposerSlot,
      votesRequired,
      votedMask,
      ...(declinedMask !== 0 ? { declinedMask } : {}),
      ...(prop.pause !== undefined ? { pause: prop.pause } : {}),
      ...(prop.reason !== undefined ? { reason: prop.reason } : {}),
      branchId: prop.branchId,
      targetTick: prop.targetTick,
    };
  }

  public buildCatchupProposal(
    branchId: number,
    activePlayers: number,
    connectedPlayerMask?: number,
  ): RoomCatchupRewindProposal | null {
    const prop = this.proposal;
    if (prop === null || prop.branchId !== branchId) {
      return null;
    }
    if (connectedPlayerMask !== undefined) {
      this.pruneOfflineSlots(connectedPlayerMask);
      if (prop.votedSlots.size === 0) {
        this.proposal = null;
        return null;
      }
    }
    return {
      proposerSlot: prop.proposerSlot,
      votesRequired: computeMajorityVotesRequired(activePlayers),
      votedMask: slotSetToMask(prop.votedSlots, this.maxPlayers),
      declinedMask: slotSetToMask(prop.declinedSlots, this.maxPlayers),
      ...(prop.pause !== undefined ? { pause: prop.pause } : {}),
      ...(prop.reason !== undefined ? { reason: prop.reason } : {}),
      branchId: prop.branchId,
      targetTick: prop.targetTick,
    };
  }

  public isDuplicateVote(input: RecordRewindVoteInput): boolean {
    const prop = this.proposal;
    if (
      prop === null ||
      (input.branchId >>> 0) !== input.currentBranchId ||
      prop.branchId !== input.currentBranchId ||
      !Number.isInteger(input.rawTargetTick) ||
      input.rawTargetTick < 0 ||
      input.rawTargetTick > input.currentTick
    ) {
      return false;
    }
    const targetTick = input.rawTargetTick >>> 0;
    if (prop.targetTick !== targetTick) {
      return false;
    }
    if (
      input.connectedPlayerMask !== undefined &&
      (input.connectedPlayerMask & (1 << (input.voterSlot - 1))) === 0
    ) {
      return false;
    }
    if (!prop.votedSlots.has(input.voterSlot)) {
      return false;
    }
    const nextPause = input.pause !== undefined ? input.pause : prop.pause;
    const nextReason = prop.reason ?? input.reason;
    if (nextPause !== prop.pause || nextReason !== prop.reason) {
      return false;
    }
    let activeVotedCount = 0;
    for (const slot of prop.votedSlots) {
      if (
        input.connectedPlayerMask === undefined ||
        (input.connectedPlayerMask & (1 << (slot - 1))) !== 0
      ) {
        activeVotedCount += 1;
      }
    }
    const activePlayers = Math.max(1, input.connectedPlayerCount);
    const votesRequired = computeMajorityVotesRequired(activePlayers);
    return activeVotedCount < votesRequired;
  }

  public recordVote(input: RecordRewindVoteInput): RewindVoteOutcome {
    if ((input.branchId >>> 0) !== input.currentBranchId) {
      return { kind: 'noop' };
    }
    if (
      !Number.isInteger(input.rawTargetTick) ||
      input.rawTargetTick < 0 ||
      input.rawTargetTick > input.currentTick
    ) {
      throw new RangeError(
        `Invalid rewind targetTick ${input.rawTargetTick} (valid range 0..${input.currentTick})`,
      );
    }

    const targetTick = input.rawTargetTick >>> 0;
    if (input.connectedPlayerMask !== undefined) {
      this.pruneOfflineSlots(input.connectedPlayerMask);
      if (this.proposal !== null && this.proposal.votedSlots.size === 0) {
        this.proposal = null;
      }
    }
    const activePlayers = Math.max(1, input.connectedPlayerCount);
    const votesRequired = computeMajorityVotesRequired(activePlayers);

    if (
      this.proposal === null ||
      this.proposal.branchId !== input.currentBranchId ||
      (this.proposal.targetTick !== targetTick &&
        input.voterSlot === this.proposal.proposerSlot)
    ) {
      this.proposal = {
        branchId: input.currentBranchId,
        targetTick,
        proposerSlot: input.voterSlot,
        pause: input.pause,
        reason: input.reason,
        votedSlots: new Set<number>([input.voterSlot]),
        declinedSlots: new Set<number>(),
      };
    } else if (this.proposal.targetTick !== targetTick) {
      throw new RangeError(
        `Active rewind proposal for tick ${this.proposal.targetTick} is already pending; cancel or decline it first`,
      );
    } else {
      const wasAlreadyVoted = this.proposal.votedSlots.has(input.voterSlot);
      const prevPause = this.proposal.pause;
      const prevReason = this.proposal.reason;
      this.proposal.declinedSlots.delete(input.voterSlot);
      this.proposal.votedSlots.add(input.voterSlot);
      if (input.pause !== undefined) {
        this.proposal.pause = input.pause;
      }
      if (input.reason !== undefined && this.proposal.reason === undefined) {
        this.proposal.reason = input.reason;
      }
      if (
        wasAlreadyVoted &&
        this.proposal.pause === prevPause &&
        this.proposal.reason === prevReason &&
        this.proposal.votedSlots.size < votesRequired
      ) {
        return { kind: 'noop' };
      }
    }

    if (this.proposal.votedSlots.size < votesRequired) {
      return {
        kind: 'updated',
        proposalPayload: this.buildActivePayload(activePlayers),
      };
    }

    return {
      kind: 'commit',
      targetTick,
      nextPaused: this.proposal.pause ?? true,
      actorSlot: input.voterSlot,
    };
  }

  public recordCancelOrDecline(
    input: RecordRewindCancelInput,
  ): RewindVoteOutcome {
    if (
      (input.branchId >>> 0) !== input.currentBranchId ||
      this.proposal === null ||
      this.proposal.branchId !== input.currentBranchId
    ) {
      return { kind: 'noop' };
    }
    const prop = this.proposal;
    const activePlayers = Math.max(1, input.connectedPlayerCount);
    const votesRequired = computeMajorityVotesRequired(activePlayers);

    if (input.actorSlot === prop.proposerSlot) {
      this.proposal = null;
      return {
        kind: 'cancelled',
        shouldBroadcast: true,
        proposalPayload: {
          proposerSlot: prop.proposerSlot,
          votesRequired,
          votedMask: 0,
          ...(prop.pause !== undefined ? { pause: prop.pause } : {}),
          ...(prop.reason !== undefined ? { reason: prop.reason } : {}),
          cancelled: true,
          branchId: input.currentBranchId,
          targetTick: prop.targetTick,
        },
      };
    }

    if (
      !prop.votedSlots.has(input.actorSlot) &&
      prop.declinedSlots.has(input.actorSlot)
    ) {
      return { kind: 'noop' };
    }
    prop.votedSlots.delete(input.actorSlot);
    prop.declinedSlots.add(input.actorSlot);
    return this.evaluateQuorumAfterChange(
      activePlayers,
      input.connectedPlayerMask,
      input.currentBranchId,
      false,
    );
  }

  public onPlayerDisconnect(input: RewindDisconnectInput): RewindVoteOutcome {
    const prop = this.proposal;
    if (prop === null) {
      return { kind: 'noop' };
    }
    prop.votedSlots.delete(input.disconnectedSlot);
    prop.declinedSlots.delete(input.disconnectedSlot);
    return this.evaluateQuorumAfterChange(
      input.remainingPlayerCount,
      input.remainingPlayerMask,
      input.currentBranchId,
      true,
    );
  }

  public evaluateRehydratedQuorum(
    connectedMask: number,
    currentBranchId: number,
  ): RewindVoteOutcome {
    if (this.proposal === null) {
      return { kind: 'noop' };
    }
    const connectedCount = countMaskBits(connectedMask);
    if (connectedCount === 0) {
      return { kind: 'noop' };
    }
    return this.evaluateQuorumAfterChange(
      connectedCount,
      connectedMask,
      currentBranchId,
      true,
    );
  }

  private evaluateQuorumAfterChange(
    remainingPlayers: number,
    connectedMask: number,
    branchId: number,
    allowCommit: boolean,
  ): RewindVoteOutcome {
    const prop = this.proposal;
    if (prop === null) {
      return { kind: 'noop' };
    }
    this.pruneOfflineSlots(connectedMask);
    const votesRequired = computeMajorityVotesRequired(remainingPlayers);
    const votedMask = slotSetToMask(prop.votedSlots, this.maxPlayers);
    const declinedMask = slotSetToMask(prop.declinedSlots, this.maxPlayers);
    const declinedConnected = countMaskBits(connectedMask & declinedMask);
    const possibleYesVotes = remainingPlayers - declinedConnected;

    if (
      remainingPlayers === 0 ||
      prop.votedSlots.size === 0 ||
      possibleYesVotes < votesRequired
    ) {
      this.proposal = null;
      return {
        kind: 'cancelled',
        shouldBroadcast: remainingPlayers > 0,
        proposalPayload: {
          proposerSlot: prop.proposerSlot,
          votesRequired,
          votedMask,
          ...(declinedMask !== 0 ? { declinedMask } : {}),
          ...(prop.pause !== undefined ? { pause: prop.pause } : {}),
          ...(prop.reason !== undefined ? { reason: prop.reason } : {}),
          cancelled: true,
          branchId,
          targetTick: prop.targetTick,
        },
      };
    }

    if (allowCommit && prop.votedSlots.size >= votesRequired) {
      return {
        kind: 'commit',
        targetTick: prop.targetTick,
        nextPaused: prop.pause ?? true,
        actorSlot: prop.proposerSlot,
      };
    }

    return {
      kind: 'updated',
      proposalPayload: this.buildActivePayload(remainingPlayers),
    };
  }
}
