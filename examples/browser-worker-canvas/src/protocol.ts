import { createLockstepProtocolCodec } from '@terribleturtles/ironstep/protocol';
import {
  FIELD_CMD_CODEC,
  FIELD_MAX_PLAYERS,
  decodeFieldConfig,
  encodeFieldConfig,
} from './sim/fieldSim.js';
import type { FieldCmd, FieldConfig } from './sim/fieldSim.js';

export const FIELD_DIGEST_SLOT_LABELS = [
  'units',
  'held',
  'rng',
  'flow',
  'walls',
] as const;

export type FieldDigestSlotLabel = (typeof FIELD_DIGEST_SLOT_LABELS)[number];

export const FIELD_PROTOCOL = createLockstepProtocolCodec<
  FieldConfig,
  FieldCmd,
  FieldDigestSlotLabel
>({
  maxPlayers: FIELD_MAX_PLAYERS,
  wsSubprotocol: 'ironstep-canvas.v1',
  digestSlotLabels: FIELD_DIGEST_SLOT_LABELS,
  isValidMatchStatus: (raw): raw is number => raw === 0 || raw === 1,
  encodeConfig: encodeFieldConfig,
  decodeConfig: (bytes) => {
    if (bytes.byteLength !== 2) {
      throw new RangeError(`Expected 2-byte field config, got ${bytes.byteLength}`);
    }
    return decodeFieldConfig(bytes, 0);
  },
  encodeCommandPacket: FIELD_CMD_CODEC.encodeCommandPacket,
  decodeCommandPacket: FIELD_CMD_CODEC.decodeCommandPacket,
  encodeTickCommands: FIELD_CMD_CODEC.encodeTickCommands,
  decodeTickCommands: FIELD_CMD_CODEC.decodeTickCommands,
});
