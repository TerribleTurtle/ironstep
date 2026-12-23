import {
  LOCKSTEP_MATCH_ACTIVE,
  createLockstepProtocolCodec,
} from '@terribleturtles/ironstep/protocol';
import {
  LAB_CMD_CODEC,
  LAB_MAX_PLAYERS,
  decodeLabConfig,
  encodeLabConfig,
} from '../sim/labSim.ts';
import type { LabCommand, LabConfig } from '../sim/labSim.ts';

export const LAB_DIGEST_SLOTS = ['players', 'orbs', 'inputs', 'rng', 'meta'] as const;
export type LabDigestSlot = (typeof LAB_DIGEST_SLOTS)[number];

export const LAB_PROTOCOL = createLockstepProtocolCodec<
  LabConfig,
  LabCommand,
  LabDigestSlot,
  number
>({
  maxPlayers: LAB_MAX_PLAYERS,
  wsSubprotocol: 'ironstep-lab.v1',
  digestSlotLabels: LAB_DIGEST_SLOTS,
  isValidMatchStatus: (raw): raw is number => raw === LOCKSTEP_MATCH_ACTIVE || raw === 1,
  encodeConfig: encodeLabConfig,
  decodeConfig: decodeLabConfig,
  encodeCommandPacket: LAB_CMD_CODEC.encodeCommandPacket,
  decodeCommandPacket: LAB_CMD_CODEC.decodeCommandPacket,
  encodeTickCommands: LAB_CMD_CODEC.encodeTickCommands,
  decodeTickCommands: LAB_CMD_CODEC.decodeTickCommands,
});
