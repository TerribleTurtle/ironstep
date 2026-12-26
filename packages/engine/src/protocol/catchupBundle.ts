import type { BaseSimCommand } from '../sim/types.ts';
import {
  lz4CompressBlock,
  lz4DecompressBlock,
  lz4MaxCompressedSize,
} from './lz4Block.ts';
import {
  MAX_CONFIG_WIRE_BYTES,
  NET_TUNING,
  UTF8_DECODER,
  UTF8_ENCODER,
  assertByteRange,
  assertU32,
  decodePauseFlagCode,
  decodeRewindReasonCode,
  encodePauseFlagCode,
  encodePlayerDirectoryRecords,
  encodeRewindReasonCode,
  encodeTruncatedUtf8,
  readPlayerDirectoryRecords,
  writePlayerDirectoryRecords,
} from './types.ts';
import type {
  CatchupTickEntry,
  RoomCatchupBundle,
  RoomCatchupRewindProposal,
  RoomSafeSpotRecord,
  RoomSnapshotRecord,
  RoomTickCommandRow,
} from './types.ts';

/** Default binary catch-up bundle magic `"LSCB"` (`0x4243534c` little-endian u32). */
export const LOCKSTEP_CATCHUP_MAGIC = 0x4243534c as const;

/** Version 3 adds length-prefixed `u16 configByteLength` framing ahead of `configBytes`. */
export const CATCHUP_BUNDLE_VERSION = 3 as const;

/** Snapshot transport mode byte (`u8`) in catch-up header (0 extra wire bytes). */
export const SNAPSHOT_MODE_NONE = 0 as const;
export const SNAPSHOT_MODE_INLINE_RAW = 1 as const;
export const SNAPSHOT_MODE_INLINE_LZ4 = 2 as const;

export type CatchupSnapshotCompression = 'none' | 'lz4';

export interface EncodeCatchupBundleOptions {
  readonly snapshotCompression?: CatchupSnapshotCompression;
}

export interface DecodeCatchupBundleOptions {
  /** Maximum accepted raw snapshot byte length (`1..NET_TUNING.maxChunkedSnapshotBytes`, default `NET_TUNING.maxSnapshotBytes` = 4 MiB). */
  readonly maxSnapshotBytes?: number;
}

export interface CatchupCodecDeps<
  TConfig,
  TCmd extends BaseSimCommand,
  TMatchStatus extends number = number,
> {
  readonly magic: number;
  readonly maxPlayers: number;
  isValidMatchStatus(raw: number): raw is TMatchStatus;
  encodeConfig(config: TConfig): Uint8Array;
  decodeConfig(bytes: Uint8Array): TConfig;
  encodeTickCommands(commands: readonly TCmd[], config?: TConfig): Uint8Array;
  decodeTickCommands(bytes: Uint8Array, tick: number, config?: TConfig): TCmd[];
}

export function createCatchupBundleCodecs<
  TConfig,
  TCmd extends BaseSimCommand,
  TMatchStatus extends number = number,
>(deps: CatchupCodecDeps<TConfig, TCmd, TMatchStatus>) {
  function assertMatchStatus(raw: number): TMatchStatus {
    if (!deps.isValidMatchStatus(raw)) {
      throw new RangeError(`Invalid wire matchStatus: ${raw}`);
    }
    return raw;
  }

  return {
    encodeCatchupBundle(
      bundle: RoomCatchupBundle<TConfig, TCmd, TMatchStatus>,
      options?: EncodeCatchupBundleOptions,
    ): Uint8Array {
      assertU32(bundle.seed, 'catchup.seed');
      assertU32(bundle.branchId, 'catchup.branchId');
      assertU32(bundle.currentTick, 'catchup.currentTick');
      assertMatchStatus(bundle.matchStatus);

      const versionBytes = UTF8_ENCODER.encode(bundle.simVersion);
      if (versionBytes.byteLength === 0 || versionBytes.byteLength > 64) {
        throw new RangeError(
          `Invalid catchup simVersion length: ${versionBytes.byteLength}`,
        );
      }

      const configBytes = deps.encodeConfig(bundle.config);
      if (
        configBytes.byteLength === 0 ||
        configBytes.byteLength > MAX_CONFIG_WIRE_BYTES
      ) {
        throw new RangeError(
          `Invalid catchup configByteLength: ${configBytes.byteLength}`,
        );
      }

      const encodedReasons: Uint8Array[] = [];
      let safeSpotsBytes = 0;
      for (let i = 0; i < bundle.safeSpots.length; i++) {
        const spot = bundle.safeSpots[i];
        if (spot === undefined) continue;
        const reasonUtf8 = encodeTruncatedUtf8(
          spot.reason,
          NET_TUNING.maxSafeSpotReasonBytes,
        );
        encodedReasons.push(reasonUtf8);
        safeSpotsBytes += 22 + reasonUtf8.byteLength;
      }

      let tickCommandsBytes = 0;
      for (let i = 0; i < bundle.tickCommands.length; i++) {
        const row = bundle.tickCommands[i];
        if (row === undefined) continue;
        tickCommandsBytes += 8 + row.commandsBlob.byteLength;
      }

      const pausedBySlot = bundle.pausedBySlot ?? 0;
      assertByteRange(pausedBySlot, 0, deps.maxPlayers, 'catchup.pausedBySlot');

      const snap = bundle.snapshot;
      let snapshotMode:
        | typeof SNAPSHOT_MODE_NONE
        | typeof SNAPSHOT_MODE_INLINE_RAW
        | typeof SNAPSHOT_MODE_INLINE_LZ4 = SNAPSHOT_MODE_NONE;
      let compressedSnapshotBlob: Uint8Array | null = null;
      let snapBytesLen = 0;
      if (snap !== null) {
        if (options?.snapshotCompression === 'lz4') {
          const compressed = lz4CompressBlock(snap.stateBlob);
          if (compressed.byteLength + 4 < snap.stateBlob.byteLength) {
            snapshotMode = SNAPSHOT_MODE_INLINE_LZ4;
            compressedSnapshotBlob = compressed;
            snapBytesLen = 20 + compressed.byteLength;
          } else {
            snapshotMode = SNAPSHOT_MODE_INLINE_RAW;
            snapBytesLen = 16 + snap.stateBlob.byteLength;
          }
        } else {
          snapshotMode = SNAPSHOT_MODE_INLINE_RAW;
          snapBytesLen = 16 + snap.stateBlob.byteLength;
        }
      }

      const rewindProp = bundle.rewindProposal ?? null;
      if (rewindProp !== null) {
        assertByteRange(
          rewindProp.proposerSlot,
          1,
          deps.maxPlayers,
          'catchup.rewindProposal.proposerSlot',
        );
        assertByteRange(
          rewindProp.votesRequired,
          1,
          deps.maxPlayers,
          'catchup.rewindProposal.votesRequired',
        );
        assertU32(rewindProp.branchId, 'catchup.rewindProposal.branchId');
        assertU32(rewindProp.targetTick, 'catchup.rewindProposal.targetTick');
      }
      const rewindPropBytesLen = 1 + (rewindProp !== null ? 14 : 0);

      const rawPending = bundle.pendingCommands ?? [];
      const pendingTargetTick = (bundle.currentTick + 1) >>> 0;
      const pendingBlob =
        rawPending.length === 0
          ? null
          : deps.encodeTickCommands(
              rawPending.map((cmd) =>
                cmd.tick === pendingTargetTick
                  ? cmd
                  : { ...cmd, tick: pendingTargetTick },
              ),
              bundle.config,
            );
      if (
        pendingBlob !== null &&
        pendingBlob.byteLength > NET_TUNING.maxCommandPacketBytes
      ) {
        throw new RangeError(
          `Catch-up pendingCommands (${pendingBlob.byteLength} B) exceeds maxCommandPacketBytes`,
        );
      }
      const pendingBytesLen = 4 + (pendingBlob !== null ? pendingBlob.byteLength : 0);

      const spectatorCount = bundle.spectatorCount ?? 0;
      assertByteRange(spectatorCount, 0, 255, 'catchup.spectatorCount');
      const players = bundle.players ?? [];
      const { encodedNames: encodedPlayerNames, byteLength: playerDirBytesLen } =
        encodePlayerDirectoryRecords(players, deps.maxPlayers);

      const totalBytes =
        4 + // magic
        2 + // formatVersion
        2 + // simVersionLen
        versionBytes.byteLength +
        12 + // seed, branchId, currentTick
        4 + // paused, matchStatus, snapshotMode, pausedBySlot
        2 + // u16 configByteLength
        configBytes.byteLength +
        snapBytesLen +
        4 + // tickCommands.length
        tickCommandsBytes +
        2 + // safeSpots.length
        safeSpotsBytes +
        rewindPropBytesLen +
        pendingBytesLen +
        2 + // spectatorCount, players.length
        playerDirBytesLen;

      const out = new Uint8Array(totalBytes);
      const view = new DataView(out.buffer);
      let off = 0;

      view.setUint32(off, deps.magic >>> 0, true);
      off += 4;
      view.setUint16(off, CATCHUP_BUNDLE_VERSION, true);
      off += 2;
      view.setUint16(off, versionBytes.byteLength, true);
      off += 2;
      out.set(versionBytes, off);
      off += versionBytes.byteLength;

      view.setUint32(off, bundle.seed >>> 0, true);
      off += 4;
      view.setUint32(off, bundle.branchId >>> 0, true);
      off += 4;
      view.setUint32(off, bundle.currentTick >>> 0, true);
      off += 4;

      out[off] = bundle.paused ? 1 : 0;
      out[off + 1] = bundle.matchStatus & 0xff;
      out[off + 2] = snapshotMode;
      out[off + 3] = pausedBySlot & 0xff;
      off += 4;

      view.setUint16(off, configBytes.byteLength, true);
      off += 2;
      out.set(configBytes, off);
      off += configBytes.byteLength;

      if (snap !== null) {
        assertU32(snap.tick, 'snapshot.tick');
        assertU32(snap.branchId, 'snapshot.branchId');
        assertU32(snap.rootHash, 'snapshot.rootHash');
        view.setUint32(off, snap.tick >>> 0, true);
        view.setUint32(off + 4, snap.branchId >>> 0, true);
        view.setUint32(off + 8, snap.rootHash >>> 0, true);
        if (
          snapshotMode === SNAPSHOT_MODE_INLINE_LZ4 &&
          compressedSnapshotBlob !== null
        ) {
          view.setUint32(off + 12, compressedSnapshotBlob.byteLength >>> 0, true);
          view.setUint32(off + 16, snap.stateBlob.byteLength >>> 0, true);
          off += 20;
          out.set(compressedSnapshotBlob, off);
          off += compressedSnapshotBlob.byteLength;
        } else {
          view.setUint32(off + 12, snap.stateBlob.byteLength >>> 0, true);
          off += 16;
          out.set(snap.stateBlob, off);
          off += snap.stateBlob.byteLength;
        }
      }

      view.setUint32(off, bundle.tickCommands.length >>> 0, true);
      off += 4;
      for (let i = 0; i < bundle.tickCommands.length; i++) {
        const row = bundle.tickCommands[i];
        if (row === undefined) continue;
        assertU32(row.tick, 'tickCommands.tick');
        view.setUint32(off, row.tick >>> 0, true);
        view.setUint32(off + 4, row.commandsBlob.byteLength >>> 0, true);
        off += 8;
        out.set(row.commandsBlob, off);
        off += row.commandsBlob.byteLength;
      }

      view.setUint16(off, encodedReasons.length, true);
      off += 2;
      let reasonIdx = 0;
      for (let i = 0; i < bundle.safeSpots.length; i++) {
        const spot = bundle.safeSpots[i];
        if (spot === undefined) continue;
        const reasonUtf8 = encodedReasons[reasonIdx] ?? new Uint8Array(0);
        reasonIdx++;
        assertU32(spot.id, 'safeSpot.id');
        assertU32(spot.branchId, 'safeSpot.branchId');
        assertU32(spot.tick, 'safeSpot.tick');
        view.setUint32(off, spot.id >>> 0, true);
        view.setUint32(off + 4, spot.branchId >>> 0, true);
        view.setUint32(off + 8, spot.tick >>> 0, true);
        view.setFloat64(off + 12, spot.createdAt, true);
        view.setUint16(off + 20, reasonUtf8.byteLength, true);
        off += 22;
        out.set(reasonUtf8, off);
        off += reasonUtf8.byteLength;
      }

      if (rewindProp === null) {
        out[off] = 0;
        off += 1;
      } else {
        out[off] = 1;
        out[off + 1] = rewindProp.proposerSlot & 0xff;
        out[off + 2] = rewindProp.votesRequired & 0xff;
        out[off + 3] = rewindProp.votedMask & 0xff;
        out[off + 4] = rewindProp.declinedMask & 0xff;
        out[off + 5] =
          (encodePauseFlagCode(rewindProp.pause) & 0x03) |
          ((encodeRewindReasonCode(rewindProp.reason) & 0x03) << 2);
        out[off + 6] = 0;
        view.setUint32(off + 7, rewindProp.branchId >>> 0, true);
        view.setUint32(off + 11, rewindProp.targetTick >>> 0, true);
        off += 15;
      }

      if (pendingBlob === null) {
        view.setUint32(off, 0, true);
        off += 4;
      } else {
        view.setUint32(off, pendingBlob.byteLength >>> 0, true);
        off += 4;
        out.set(pendingBlob, off);
        off += pendingBlob.byteLength;
      }

      out[off] = spectatorCount & 0xff;
      out[off + 1] = players.length & 0xff;
      off += 2;
      writePlayerDirectoryRecords(out, off, players, encodedPlayerNames);

      return out;
    },

    decodeCatchupBundle(
      bytes: Uint8Array,
      options?: DecodeCatchupBundleOptions,
    ): RoomCatchupBundle<TConfig, TCmd, TMatchStatus> {
      const maxSnapshotBytes =
        options?.maxSnapshotBytes ?? NET_TUNING.maxSnapshotBytes;
      if (
        !Number.isInteger(maxSnapshotBytes) ||
        maxSnapshotBytes < 1 ||
        maxSnapshotBytes > NET_TUNING.maxChunkedSnapshotBytes
      ) {
        throw new RangeError(
          `Invalid decodeCatchupBundle maxSnapshotBytes: ${maxSnapshotBytes}`,
        );
      }
      if (bytes.byteLength < 8) {
        throw new RangeError(`Catch-up bundle too short (${bytes.byteLength} B)`);
      }
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      let off = 0;

      const magic = view.getUint32(off, true);
      off += 4;
      if (magic !== deps.magic >>> 0) {
        throw new RangeError(`Invalid catch-up bundle magic: 0x${magic.toString(16)}`);
      }

      const version = view.getUint16(off, true);
      off += 2;
      if (version !== CATCHUP_BUNDLE_VERSION) {
        throw new RangeError(`Unsupported catch-up bundle version: ${version}`);
      }

      const versionLen = view.getUint16(off, true);
      off += 2;
      if (
        versionLen === 0 ||
        versionLen > 64 ||
        off + versionLen + 18 + 1 + 6 > bytes.byteLength
      ) {
        throw new RangeError('Truncated catch-up bundle header');
      }

      const simVersion = UTF8_DECODER.decode(bytes.subarray(off, off + versionLen));
      off += versionLen;

      const seed = view.getUint32(off, true);
      const branchId = view.getUint32(off + 4, true);
      const currentTick = view.getUint32(off + 8, true);
      off += 12;

      const rawPaused = bytes[off] ?? 0;
      if (rawPaused !== 0 && rawPaused !== 1) {
        throw new RangeError(`Invalid catch-up paused flag: ${rawPaused}`);
      }
      const matchStatus = assertMatchStatus(bytes[off + 1] ?? 0);
      const snapshotMode = bytes[off + 2] ?? 0;
      if (
        snapshotMode !== SNAPSHOT_MODE_NONE &&
        snapshotMode !== SNAPSHOT_MODE_INLINE_RAW &&
        snapshotMode !== SNAPSHOT_MODE_INLINE_LZ4
      ) {
        throw new RangeError(`Invalid catch-up snapshotMode: ${snapshotMode}`);
      }
      const pausedBySlot = bytes[off + 3] ?? 0;
      if (pausedBySlot > deps.maxPlayers) {
        throw new RangeError(`Invalid catch-up pausedBySlot: ${pausedBySlot}`);
      }
      off += 4;

      const configByteLen = view.getUint16(off, true);
      off += 2;
      if (
        configByteLen === 0 ||
        configByteLen > MAX_CONFIG_WIRE_BYTES ||
        off + configByteLen + 6 > bytes.byteLength
      ) {
        throw new RangeError(
          `Invalid or truncated catch-up configByteLength: ${configByteLen}`,
        );
      }
      const config = deps.decodeConfig(bytes.subarray(off, off + configByteLen));
      off += configByteLen;

      let snapshot: RoomSnapshotRecord | null = null;
      if (snapshotMode === SNAPSHOT_MODE_INLINE_RAW) {
        if (off + 16 > bytes.byteLength) {
          throw new RangeError('Truncated catch-up snapshot header');
        }
        const snapTick = view.getUint32(off, true);
        const snapBranchId = view.getUint32(off + 4, true);
        const rootHash = view.getUint32(off + 8, true);
        const blobLen = view.getUint32(off + 12, true);
        off += 16;
        if (
          blobLen === 0 ||
          blobLen > maxSnapshotBytes ||
          off + blobLen > bytes.byteLength
        ) {
          throw new RangeError(`Invalid catch-up snapshot blob length: ${blobLen}`);
        }
        snapshot = {
          tick: snapTick,
          branchId: snapBranchId,
          rootHash,
          stateBlob: bytes.slice(off, off + blobLen),
        };
        off += blobLen;
      } else if (snapshotMode === SNAPSHOT_MODE_INLINE_LZ4) {
        if (off + 20 > bytes.byteLength) {
          throw new RangeError('Truncated catch-up LZ4 snapshot header');
        }
        const snapTick = view.getUint32(off, true);
        const snapBranchId = view.getUint32(off + 4, true);
        const rootHash = view.getUint32(off + 8, true);
        const compressedLen = view.getUint32(off + 12, true);
        const uncompressedLen = view.getUint32(off + 16, true);
        off += 20;
        if (
          uncompressedLen === 0 ||
          uncompressedLen > maxSnapshotBytes
        ) {
          throw new RangeError(
            `Invalid catch-up LZ4 uncompressed snapshot length: ${uncompressedLen}`,
          );
        }
        if (
          compressedLen === 0 ||
          compressedLen > maxSnapshotBytes ||
          compressedLen > lz4MaxCompressedSize(uncompressedLen) ||
          off + compressedLen > bytes.byteLength
        ) {
          throw new RangeError(
            `Invalid catch-up LZ4 compressed snapshot length: ${compressedLen}`,
          );
        }
        const stateBlob = lz4DecompressBlock(
          bytes.subarray(off, off + compressedLen),
          uncompressedLen,
          maxSnapshotBytes,
        );
        snapshot = {
          tick: snapTick,
          branchId: snapBranchId,
          rootHash,
          stateBlob,
        };
        off += compressedLen;
      }

      if (off + 4 > bytes.byteLength) {
        throw new RangeError('Truncated catch-up tickCommands count');
      }
      const cmdRowCount = view.getUint32(off, true);
      off += 4;
      if (cmdRowCount * 8 > bytes.byteLength - off) {
        throw new RangeError(`Truncated catch-up tickCommands rows (${cmdRowCount})`);
      }

      const tickCommands: RoomTickCommandRow[] = [];
      for (let i = 0; i < cmdRowCount; i++) {
        if (off + 8 > bytes.byteLength) {
          throw new RangeError('Truncated catch-up tickCommand entry');
        }
        const tick = view.getUint32(off, true);
        const blobLen = view.getUint32(off + 4, true);
        off += 8;
        if (
          blobLen > NET_TUNING.maxCommandPacketBytes ||
          off + blobLen > bytes.byteLength
        ) {
          throw new RangeError(`Invalid catch-up tickCommand blobLen: ${blobLen}`);
        }
        tickCommands.push({
          tick,
          commandsBlob: bytes.slice(off, off + blobLen),
        });
        off += blobLen;
      }

      if (off + 2 > bytes.byteLength) {
        throw new RangeError('Truncated catch-up safeSpots count');
      }
      const safeSpotCount = view.getUint16(off, true);
      off += 2;
      if (safeSpotCount > NET_TUNING.maxSafeSpots * 4) {
        throw new RangeError(`Excessive catch-up safeSpots count: ${safeSpotCount}`);
      }

      const safeSpots: RoomSafeSpotRecord[] = [];
      for (let i = 0; i < safeSpotCount; i++) {
        if (off + 22 > bytes.byteLength) {
          throw new RangeError('Truncated catch-up safeSpot header');
        }
        const id = view.getUint32(off, true);
        const spotBranchId = view.getUint32(off + 4, true);
        const tick = view.getUint32(off + 8, true);
        const createdAt = view.getFloat64(off + 12, true);
        const reasonLen = view.getUint16(off + 20, true);
        off += 22;
        if (
          reasonLen > NET_TUNING.maxSafeSpotReasonBytes ||
          off + reasonLen > bytes.byteLength
        ) {
          throw new RangeError(`Invalid catch-up safeSpot reasonLen: ${reasonLen}`);
        }
        const reason = UTF8_DECODER.decode(bytes.subarray(off, off + reasonLen));
        off += reasonLen;
        safeSpots.push({
          id,
          branchId: spotBranchId,
          tick,
          reason,
          createdAt,
        });
      }

      let rewindProposal: RoomCatchupRewindProposal | null = null;
      if (off + 1 > bytes.byteLength) {
        throw new RangeError('Truncated catch-up rewindProposal flag');
      }
      const hasRewindProp = bytes[off] ?? 0;
      off += 1;
      if (hasRewindProp !== 0 && hasRewindProp !== 1) {
        throw new RangeError(`Invalid catch-up hasRewindProposal flag: ${hasRewindProp}`);
      }
      if (hasRewindProp === 1) {
        if (off + 14 > bytes.byteLength) {
          throw new RangeError('Truncated catch-up rewindProposal block');
        }
        const proposerSlot = bytes[off] ?? 0;
        assertByteRange(
          proposerSlot,
          1,
          deps.maxPlayers,
          'catchup.rewindProposal.proposerSlot',
        );
        const votesRequired = bytes[off + 1] ?? 0;
        assertByteRange(
          votesRequired,
          1,
          deps.maxPlayers,
          'catchup.rewindProposal.votesRequired',
        );
        const votedMask = bytes[off + 2] ?? 0;
        const declinedMask = bytes[off + 3] ?? 0;
        const rawPropFlags = bytes[off + 4] ?? 0;
        if ((rawPropFlags & 0xf0) !== 0 || (bytes[off + 5] ?? 0) !== 0) {
          throw new RangeError(
            `Invalid catch-up rewindProposal flags/reserved byte: ${rawPropFlags}`,
          );
        }
        const pause = decodePauseFlagCode(rawPropFlags & 0x03, 'catchup.rewindProposal');
        const reason = decodeRewindReasonCode(
          (rawPropFlags >>> 2) & 0x03,
          'catchup.rewindProposal',
        );
        const propBranchId = view.getUint32(off + 6, true);
        const targetTick = view.getUint32(off + 10, true);
        off += 14;
        rewindProposal = {
          proposerSlot,
          votesRequired,
          votedMask,
          declinedMask,
          ...(pause !== undefined ? { pause } : {}),
          ...(reason !== undefined ? { reason } : {}),
          branchId: propBranchId,
          targetTick,
        };
      }

      if (off + 4 > bytes.byteLength) {
        throw new RangeError('Truncated catch-up pendingCommands length');
      }
      const pendingBlobLen = view.getUint32(off, true);
      off += 4;
      if (
        pendingBlobLen > NET_TUNING.maxCommandPacketBytes ||
        off + pendingBlobLen > bytes.byteLength
      ) {
        throw new RangeError(
          `Invalid catch-up pendingCommands blobLen: ${pendingBlobLen}`,
        );
      }
      let pendingCommands: TCmd[] = [];
      if (pendingBlobLen > 0) {
        pendingCommands = deps.decodeTickCommands(
          bytes.subarray(off, off + pendingBlobLen),
          (currentTick + 1) >>> 0,
          config,
        );
        off += pendingBlobLen;
      }

      if (off + 2 > bytes.byteLength) {
        throw new RangeError('Truncated catch-up playerDirectory header');
      }
      const spectatorCount = bytes[off] ?? 0;
      const playerEntryCount = bytes[off + 1] ?? 0;
      off += 2;
      const parsedDir = readPlayerDirectoryRecords(
        bytes,
        off,
        playerEntryCount,
        deps.maxPlayers,
      );
      const players = parsedDir.players;
      off = parsedDir.nextOffset;

      if (off !== bytes.byteLength) {
        throw new RangeError(
          `Catch-up bundle has ${bytes.byteLength - off} trailing byte(s)`,
        );
      }

      return {
        simVersion,
        seed,
        config,
        branchId,
        currentTick,
        paused: rawPaused === 1,
        ...(pausedBySlot > 0 ? { pausedBySlot } : {}),
        matchStatus,
        snapshot,
        tickCommands,
        safeSpots,
        rewindProposal,
        pendingCommands,
        players,
        spectatorCount,
      };
    },

    expandCatchupTickEntries(
      bundle: RoomCatchupBundle<TConfig, TCmd, TMatchStatus>,
      startAfterTick: number,
    ): CatchupTickEntry<TCmd>[] {
      const entries: CatchupTickEntry<TCmd>[] = [];
      let lastTick = startAfterTick;

      for (let i = 0; i < bundle.tickCommands.length; i++) {
        const row = bundle.tickCommands[i];
        if (row === undefined) continue;
        if (row.tick <= startAfterTick || row.tick > bundle.currentTick) {
          continue;
        }
        const commands = deps.decodeTickCommands(
          row.commandsBlob,
          row.tick,
          bundle.config,
        );
        entries.push({ tick: row.tick, commands });
        if (row.tick > lastTick) {
          lastTick = row.tick;
        }
      }

      if (bundle.currentTick > lastTick) {
        entries.push({ tick: bundle.currentTick, commands: [] });
      }
      return entries;
    },
  };
}
