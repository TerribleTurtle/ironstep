import {
  LOCKSTEP_MATCH_ACTIVE,
  createLockstepProtocolCodec,
  parseBaseJoinRoomRequest,
} from '@terribleturtles/ironstep/protocol';
import type { BaseJoinRoomRequest } from '@terribleturtles/ironstep/protocol';
import {
  LAB_CMD_CODEC,
  LAB_MAX_PLAYERS,
  decodeLabConfig,
  encodeLabConfig,
  isSupportedLabTickHz,
} from '../sim/labSim.ts';
import type { LabCommand, LabConfig, LabTickHz } from '../sim/labSim.ts';

export const LAB_DIGEST_SLOTS = ['players', 'orbs', 'inputs', 'rng', 'meta'] as const;
export type LabDigestSlot = (typeof LAB_DIGEST_SLOTS)[number];

export interface LabJoinRoomRequest extends BaseJoinRoomRequest {
  readonly tickHz?: LabTickHz;
}

export function parseLabJoinRoomRequest(raw: unknown): LabJoinRoomRequest {
  const base = parseBaseJoinRoomRequest(raw);
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw) || !('tickHz' in raw)) {
    return base;
  }
  const rawTickHz: unknown = raw.tickHz;
  if (rawTickHz === undefined) {
    return base;
  }
  if (typeof rawTickHz !== 'number' || !isSupportedLabTickHz(rawTickHz)) {
    throw new RangeError(`Invalid Lab tickHz: ${String(rawTickHz)} (expected 20 or 30)`);
  }
  return { ...base, tickHz: rawTickHz };
}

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
