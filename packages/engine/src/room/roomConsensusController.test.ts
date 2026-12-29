import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DIGEST_SLOT_LABELS,
  LOCKSTEP_MATCH_ACTIVE,
  sha256Bytes,
} from '../protocol/index.ts';
import { findFirstDivergingSlot } from '../protocol/types.ts';
import { createStateDigest } from '../sim/hash.ts';
import type { BaseSimConfig } from '../sim/types.ts';
import { RoomConsensusController } from './roomConsensusController.ts';
import type { SnapshotVerificationRecord } from './roomSchema.ts';

interface TestConfig extends BaseSimConfig {
  readonly tickHz: 20;
  readonly playerCount: number;
}

describe('RoomConsensusController (pure ConsensusOutcome | null value-return)', () => {
  function createHarness(playerCount = 2) {
    let currentTick = 20;
    let branchId = 0;
    let connectedPlayers = playerCount;
    let snapRow: SnapshotVerificationRecord | null = null;
    const cfg: TestConfig = { tickHz: 20, playerCount };

    const controller = new RoomConsensusController<
      TestConfig,
      (typeof DEFAULT_DIGEST_SLOT_LABELS)[number],
      number,
      { readonly slot: number }
    >({
      state: {
        get initialized() {
          return true;
        },
        get branchId() {
          return branchId;
        },
        get currentTick() {
          return currentTick;
        },
        seed: 1234,
        simVersion: '1.0.0',
        roomConfig: cfg,
        endedMatchContinueEnabled: false,
        nowMs: () => 1_000,
      },
      peers: {
        getConnectedPlayerCount: () => connectedPlayers,
        findOpenPeerBySlot: (slot) => (slot <= connectedPlayers ? { slot } : null),
      },
      adapter: {
        activeMatchStatus: LOCKSTEP_MATCH_ACTIVE,
        protocol: {
          findFirstDivergingSubsystem: (a, b) =>
            findFirstDivergingSlot(a, b, DEFAULT_DIGEST_SLOT_LABELS),
        },
        getPlayerCount: (c) => c.playerCount,
        inspectSnapshotHeader: (blob) => {
          const view = new DataView(
            blob.buffer,
            blob.byteOffset,
            blob.byteLength,
          );
          return {
            seed: view.getUint32(0, true),
            tick: view.getUint32(4, true),
            config: { tickHz: 20, playerCount: blob[8] ?? 2 },
          };
        },
        configsEqual: (a, b) =>
          a.tickHz === b.tickHz && a.playerCount === b.playerCount,
      },
      store: {
        readSnapshotVerification: (b, t) =>
          snapRow !== null && branchId === b && t === 10 ? snapRow : null,
      },
    });

    const makeSnapBlob = (tick = 10, seed = 1234, players = playerCount) => {
      const buf = new Uint8Array(16);
      const view = new DataView(buf.buffer);
      view.setUint32(0, seed, true);
      view.setUint32(4, tick, true);
      buf[8] = players;
      buf[9] = 0x77;
      return buf;
    };

    return {
      controller,
      makeSnapBlob,
      setSnapRow: (row: SnapshotVerificationRecord | null) => {
        snapRow = row;
      },
      setBranch: (next: number) => {
        branchId = next;
      },
      setTick: (next: number) => {
        currentTick = next;
      },
      setConnectedPlayers: (next: number) => {
        connectedPlayers = next;
      },
    };
  }

  it('returns null on normal matching heartbeats and emits pure desync / snapshot / match_ended outcomes without SQL writes', () => {
    const h = createHarness(2);
    const digestOk = createStateDigest(10, 20, 30, 40, 50);

    // Normal agreeing heartbeats allocate 0 outcome objects (null)
    expect(
      h.controller.evaluatePeerHeartbeat(1, 10, digestOk, LOCKSTEP_MATCH_ACTIVE),
    ).toBeNull();
    expect(
      h.controller.evaluatePeerHeartbeat(2, 10, digestOk, LOCKSTEP_MATCH_ACTIVE),
    ).toBeNull();

    // Diverging heartbeat at tick 12 produces pure desync outcome and latches activeDesync
    expect(
      h.controller.evaluatePeerHeartbeat(1, 12, digestOk, LOCKSTEP_MATCH_ACTIVE),
    ).toBeNull();
    const digestBad = createStateDigest(10, 999, 30, 40, 50);
    const desyncOut = h.controller.evaluatePeerHeartbeat(
      2,
      12,
      digestBad,
      LOCKSTEP_MATCH_ACTIVE,
    );
    expect(desyncOut).toEqual({
      kind: 'desync',
      desyncRecord: {
        branchId: 0,
        tick: 12,
        slotA: 1,
        slotB: 2,
        subsystem: 'slot1',
        hashesA: digestOk,
        hashesB: digestBad,
      },
      hashA: digestOk.slots[1],
      hashB: digestBad.slots[1],
    });
    expect(h.controller.getActiveDesync()).toEqual(
      desyncOut?.kind === 'desync' ? desyncOut.desyncRecord : null,
    );

    // Resetting for a new branch clears activeDesync and prior heartbeat digests
    h.setBranch(1);
    h.controller.resetForNewBranch();
    expect(h.controller.getActiveDesync()).toBeNull();

    // Snapshot upload -> unverified in 2P until peer corroborates sha256 AND match-end consensus on same heartbeat
    const blob = h.makeSnapBlob(10);
    const blobSha = sha256Bytes(blob);
    const snapOut = h.controller.evaluateSnapshotUpload(
      1,
      1,
      10,
      digestOk.root,
      blob,
    );
    expect(snapOut).toEqual({
      kind: 'snapshot_accepted',
      upsert: {
        tick: 10,
        branchId: 1,
        uploaderSlot: 1,
        voterMask: 0b01,
        verified: 0,
        rootHash: digestOk.root >>> 0,
        blobSha256: blobSha,
        stateBlob: blob,
      },
      requestHashCheck: true,
    });

    h.setSnapRow({
      uploaderSlot: 1,
      voterMask: 0b01,
      verified: 0,
      rootHash: digestOk.root >>> 0,
      blobSha256: blobSha,
    });

    // Slot 1 reports matchStatus=1 at tick 10, then Slot 2 corroborates BOTH snapshotSha256 and matchStatus=1
    expect(
      h.controller.evaluatePeerHeartbeat(1, 10, digestOk, 1, blobSha),
    ).toBeNull();
    const combinedOut = h.controller.evaluatePeerHeartbeat(
      2,
      10,
      digestOk,
      1,
      blobSha,
    );
    expect(combinedOut).toEqual({
      kind: 'snapshot_verification_updated',
      tick: 10,
      voterMask: 0b11,
      verified: 1,
      matchEnded: {
        actorSlot: 2,
        reportedStatus: 1,
      },
    });
  });

  it('emits reject_unverified_snapshot when peer sha256 disagrees with an unverified snapshot', () => {
    const h = createHarness(2);
    const digestOk = createStateDigest(1, 2, 3, 4, 5);
    const blob = h.makeSnapBlob(10);
    const wrongSha = new Uint8Array(32).fill(0xee);

    h.setSnapRow({
      uploaderSlot: 1,
      voterMask: 0b01,
      verified: 0,
      rootHash: digestOk.root >>> 0,
      blobSha256: sha256Bytes(blob),
    });

    const out = h.controller.evaluatePeerHeartbeat(
      2,
      10,
      digestOk,
      LOCKSTEP_MATCH_ACTIVE,
      wrongSha,
    );
    expect(out).toEqual({
      kind: 'reject_unverified_snapshot',
      tick: 10,
      uploaderSlot: 1,
      rejectedBySlot: 2,
    });
  });
});
