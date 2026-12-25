import { describe, expect, it } from 'vitest';
import { RoomRewindVoteState } from '../room/roomRewindVote.ts';

describe('RoomRewindVoteState', () => {
  it('commits immediately on solo vote and requires strict majority for multi-player rooms', () => {
    const state = new RoomRewindVoteState(4);

    // Solo player: 1/1 commits immediately
    const solo = state.recordVote({
      voterSlot: 1,
      branchId: 0,
      currentBranchId: 0,
      rawTargetTick: 40,
      currentTick: 100,
      connectedPlayerCount: 1,
      pause: false,
      reason: 'manual',
    });
    expect(solo).toEqual({
      kind: 'commit',
      targetTick: 40,
      nextPaused: false,
      actorSlot: 1,
    });
    state.clear();

    // 3 players: requires 2 votes
    const first = state.recordVote({
      voterSlot: 1,
      branchId: 1,
      currentBranchId: 1,
      rawTargetTick: 60,
      currentTick: 120,
      connectedPlayerCount: 3,
      pause: true,
      reason: 'safe_spot',
    });
    expect(first.kind).toBe('updated');
    if (first.kind === 'updated') {
      expect(first.proposalPayload).toEqual({
        proposerSlot: 1,
        votesRequired: 2,
        votedMask: 0b001,
        pause: true,
        reason: 'safe_spot',
        branchId: 1,
        targetTick: 60,
      });
    }

    const second = state.recordVote({
      voterSlot: 2,
      branchId: 1,
      currentBranchId: 1,
      rawTargetTick: 60,
      currentTick: 120,
      connectedPlayerCount: 3,
    });
    expect(second).toEqual({
      kind: 'commit',
      targetTick: 60,
      nextPaused: true,
      actorSlot: 2,
    });
  });

  it('cancels on proposer cancel or impossible quorum after non-proposer decline', () => {
    const state = new RoomRewindVoteState(4);

    state.recordVote({
      voterSlot: 1,
      branchId: 2,
      currentBranchId: 2,
      rawTargetTick: 50,
      currentTick: 80,
      connectedPlayerCount: 2,
    });

    // In a 2-player room (2 votes needed), slot 2 declining makes quorum impossible
    const declined = state.recordCancelOrDecline({
      actorSlot: 2,
      branchId: 2,
      currentBranchId: 2,
      connectedPlayerCount: 2,
      connectedPlayerMask: 0b11,
    });
    expect(declined.kind).toBe('cancelled');
    if (declined.kind === 'cancelled') {
      expect(declined.shouldBroadcast).toBe(true);
      expect(declined.proposalPayload.cancelled).toBe(true);
      expect(declined.proposalPayload.declinedMask).toBe(0b10);
    }
    expect(state.active).toBeNull();

    // Proposer cancel immediately cancels with votedMask === 0
    state.recordVote({
      voterSlot: 1,
      branchId: 2,
      currentBranchId: 2,
      rawTargetTick: 50,
      currentTick: 80,
      connectedPlayerCount: 3,
    });
    const cancelled = state.recordCancelOrDecline({
      actorSlot: 1,
      branchId: 2,
      currentBranchId: 2,
      connectedPlayerCount: 3,
      connectedPlayerMask: 0b111,
    });
    expect(cancelled.kind).toBe('cancelled');
    if (cancelled.kind === 'cancelled') {
      expect(cancelled.proposalPayload.votedMask).toBe(0);
      expect(cancelled.proposalPayload.cancelled).toBe(true);
    }
  });

  it('re-evaluates quorum on disconnect: auto-commits when remaining votes suffice, or suppresses broadcast when room empties', () => {
    const state = new RoomRewindVoteState(4);

    // 2 players connected; slot 1 proposes -> slot 2 disconnects -> remaining 1/1 auto-commits
    state.recordVote({
      voterSlot: 1,
      branchId: 0,
      currentBranchId: 0,
      rawTargetTick: 30,
      currentTick: 90,
      connectedPlayerCount: 2,
      pause: true,
    });
    const autoCommit = state.onPlayerDisconnect({
      disconnectedSlot: 2,
      currentBranchId: 0,
      remainingPlayerCount: 1,
      remainingPlayerMask: 0b01,
    });
    expect(autoCommit).toEqual({
      kind: 'commit',
      targetTick: 30,
      nextPaused: true,
      actorSlot: 1,
    });
    state.clear();

    // Proposer disconnects when solo -> cancels silently (shouldBroadcast === false)
    state.recordVote({
      voterSlot: 1,
      branchId: 0,
      currentBranchId: 0,
      rawTargetTick: 30,
      currentTick: 90,
      connectedPlayerCount: 2,
    });
    const silentCancel = state.onPlayerDisconnect({
      disconnectedSlot: 1,
      currentBranchId: 0,
      remainingPlayerCount: 0,
      remainingPlayerMask: 0,
    });
    expect(silentCancel.kind).toBe('cancelled');
    if (silentCancel.kind === 'cancelled') {
      expect(silentCancel.shouldBroadcast).toBe(false);
    }
  });

  it('rejects out-of-range targetTicks and cleans up stale rehydrated rows', () => {
    const state = new RoomRewindVoteState(4);
    expect(() =>
      state.recordVote({
        voterSlot: 1,
        branchId: 0,
        currentBranchId: 0,
        rawTargetTick: 101,
        currentTick: 100,
        connectedPlayerCount: 1,
      }),
    ).toThrow(RangeError);

    // Valid round-trip via toStorageRow() + rehydrate()
    state.recordVote({
      voterSlot: 1,
      branchId: 3,
      currentBranchId: 3,
      rawTargetTick: 55,
      currentTick: 100,
      connectedPlayerCount: 3,
      pause: false,
      reason: 'desync',
    });
    const stored = state.toStorageRow();
    expect(stored).not.toBeNull();

    const restored = new RoomRewindVoteState(4);
    expect(restored.rehydrate(stored, 3, 100)).toBe(false);
    expect(restored.hasActiveOnBranch(3)).toBe(true);
    expect(restored.buildCatchupProposal(3, 3)).toEqual({
      proposerSlot: 1,
      votesRequired: 2,
      votedMask: 0b001,
      declinedMask: 0,
      pause: false,
      reason: 'desync',
      branchId: 3,
      targetTick: 55,
    });

    // Stale branch row triggers storage delete flag
    expect(restored.rehydrate(stored, 4, 100)).toBe(true);
    expect(restored.active).toBeNull();
  });

  it('prunes offline slots on rehydrate/quorum checks and rejects competing targetTick overwrites while a proposal is active', () => {
    // 1. Offline voter from before hibernation/restart must NOT count toward majority quorum
    const preHibernate = new RoomRewindVoteState(4);
    preHibernate.recordVote({
      voterSlot: 1,
      branchId: 1,
      currentBranchId: 1,
      rawTargetTick: 40,
      currentTick: 100,
      connectedPlayerCount: 3,
      pause: true,
    });
    const row = preHibernate.toStorageRow();
    expect(row).not.toBeNull();

    // Slot 1 went offline while Slots 2 and 3 remain connected (mask = 0b110)
    const woken = new RoomRewindVoteState(4);
    expect(woken.rehydrate(row, 1, 100, 0b0110)).toBe(true);
    expect(woken.active).toBeNull();

    // Even if Slots 1 & 2 had voted (row votedMask = 0b011) and Slot 1 went offline while Slots 2, 3, 4 are connected (mask = 0b1110, 3 connected -> 2 votes required):
    // Slot 2 is the ONLY connected voter (1/2), so Slot 2 re-sending vote must NOT commit without Slot 3 or 4!
    const twoVotedRow = {
      branchId: 1,
      targetTick: 40,
      proposerSlot: 1,
      pauseCode: 1,
      reasonCode: 0,
      votedMask: 0b0011,
      declinedMask: 0,
    };
    const woken3 = new RoomRewindVoteState(4);
    expect(woken3.rehydrate(twoVotedRow, 1, 100, 0b1110)).toBe(false);
    const reVoteSlot2 = woken3.recordVote({
      voterSlot: 2,
      branchId: 1,
      currentBranchId: 1,
      rawTargetTick: 40,
      currentTick: 100,
      connectedPlayerCount: 3,
      connectedPlayerMask: 0b1110,
    });
    expect(reVoteSlot2.kind).toBe('noop');
    const voteSlot3 = woken3.recordVote({
      voterSlot: 3,
      branchId: 1,
      currentBranchId: 1,
      rawTargetTick: 40,
      currentTick: 100,
      connectedPlayerCount: 3,
      connectedPlayerMask: 0b1110,
    });
    expect(voteSlot3.kind).toBe('commit');

    // 2. Competing targetTick from another player cannot overwrite/reset an active proposal
    const active4p = new RoomRewindVoteState(4);
    active4p.recordVote({
      voterSlot: 1,
      branchId: 0,
      currentBranchId: 0,
      rawTargetTick: 50,
      currentTick: 100,
      connectedPlayerCount: 4,
      connectedPlayerMask: 0b1111,
      pause: true,
    });
    active4p.recordVote({
      voterSlot: 2,
      branchId: 0,
      currentBranchId: 0,
      rawTargetTick: 50,
      currentTick: 100,
      connectedPlayerCount: 4,
      connectedPlayerMask: 0b1111,
    });
    expect(() =>
      active4p.recordVote({
        voterSlot: 4,
        branchId: 0,
        currentBranchId: 0,
        rawTargetTick: 12,
        currentTick: 100,
        connectedPlayerCount: 4,
        connectedPlayerMask: 0b1111,
      }),
    ).toThrow(RangeError);
    expect(active4p.active?.targetTick).toBe(50);
    expect(Array.from(active4p.active?.votedSlots ?? [])).toEqual([1, 2]);

    // 3. Duplicate vote from an already-voted slot (and duplicate decline from an already-declined slot) returns noop
    expect(
      active4p.recordVote({
        voterSlot: 2,
        branchId: 0,
        currentBranchId: 0,
        rawTargetTick: 50,
        currentTick: 100,
        connectedPlayerCount: 4,
        connectedPlayerMask: 0b1111,
      }),
    ).toEqual({ kind: 'noop' });
    expect(
      active4p.recordVote({
        voterSlot: 1,
        branchId: 0,
        currentBranchId: 0,
        rawTargetTick: 50,
        currentTick: 100,
        connectedPlayerCount: 4,
        connectedPlayerMask: 0b1111,
        pause: true,
      }),
    ).toEqual({ kind: 'noop' });

    const firstDecline = active4p.recordCancelOrDecline({
      actorSlot: 3,
      branchId: 0,
      currentBranchId: 0,
      connectedPlayerCount: 4,
      connectedPlayerMask: 0b1111,
    });
    expect(firstDecline.kind).toBe('updated');
    const duplicateDecline = active4p.recordCancelOrDecline({
      actorSlot: 3,
      branchId: 0,
      currentBranchId: 0,
      connectedPlayerCount: 4,
      connectedPlayerMask: 0b1111,
    });
    expect(duplicateDecline).toEqual({ kind: 'noop' });
  });
});
