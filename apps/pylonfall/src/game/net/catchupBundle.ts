import {
  CATCHUP_BUNDLE_VERSION,
  SNAPSHOT_MODE_INLINE_RAW,
  SNAPSHOT_MODE_NONE,
} from '@terribleturtles/ironstep/protocol';
import { CATCHUP_BUNDLE_MAGIC } from './protocolTypes.ts';
import type { CatchupTickEntry, RoomCatchupBundle } from './protocolTypes.ts';
import { PYLON_PROTOCOL_CODEC } from './wsFrames.ts';

export {
  CATCHUP_BUNDLE_MAGIC,
  CATCHUP_BUNDLE_VERSION,
  SNAPSHOT_MODE_INLINE_RAW,
  SNAPSHOT_MODE_NONE,
};

export function encodeCatchupBundle(bundle: RoomCatchupBundle): Uint8Array {
  return PYLON_PROTOCOL_CODEC.encodeCatchupBundle(bundle);
}

export function decodeCatchupBundle(bytes: Uint8Array): RoomCatchupBundle {
  return PYLON_PROTOCOL_CODEC.decodeCatchupBundle(bytes);
}

export function expandCatchupTickEntries(
  bundle: RoomCatchupBundle,
  startAfterTick: number,
): CatchupTickEntry[] {
  return PYLON_PROTOCOL_CODEC.expandCatchupTickEntries(bundle, startAfterTick);
}
