import { describe, expect, it } from 'vitest';
import {
  CMD_DROP_BOMB,
  CMD_DROP_LURE,
  CMD_ERASE_WALL,
  CMD_PAINT_WALL,
  CMD_PLACE_SPAWNER,
  CMD_PLACE_TURRET,
  CMD_SET_BEACON,
  DEFAULT_UNIT_CAP,
} from './game/sim/config.ts';
import {
  parseTidebreakBootOptions,
  toolToCommandKind,
} from './tidebreakSessionController.ts';

describe('TidebreakSessionController helpers', () => {
  it('parses URL boot options with defaults and bounds validation', () => {
    const defaults = parseTidebreakBootOptions('');
    expect(defaults).toEqual({
      initialEngine: 'wasm',
      initialUnitCap: DEFAULT_UNIT_CAP,
      initialSeed: 0x20261226,
      initialLz4: true,
      initialProfile: 'lan',
      initialRoomId: 'tide-coop-1',
      initialCoop: false,
      initialDisplayName: undefined,
    });

    const coop = parseTidebreakBootOptions(
      '?engine=js&units=25000&seed=1337&lz4=0&net=4g&room=alpha-1&name=Guest',
    );
    expect(coop).toEqual({
      initialEngine: 'js',
      initialUnitCap: 25_000,
      initialSeed: 1337,
      initialLz4: false,
      initialProfile: '4g',
      initialRoomId: 'alpha-1',
      initialCoop: true,
      initialDisplayName: 'Guest',
    });

    const outOfRange = parseTidebreakBootOptions('?units=9999999&seed=-5&mode=coop');
    expect(outOfRange.initialUnitCap).toBe(DEFAULT_UNIT_CAP);
    expect(outOfRange.initialSeed).toBe(0x20261226);
    expect(outOfRange.initialCoop).toBe(true);
  });

  it('maps every HUD tool to its deterministic simulation command kind', () => {
    expect(toolToCommandKind('wall')).toBe(CMD_PAINT_WALL);
    expect(toolToCommandKind('erase')).toBe(CMD_ERASE_WALL);
    expect(toolToCommandKind('beacon')).toBe(CMD_SET_BEACON);
    expect(toolToCommandKind('spawner')).toBe(CMD_PLACE_SPAWNER);
    expect(toolToCommandKind('turret')).toBe(CMD_PLACE_TURRET);
    expect(toolToCommandKind('bomb')).toBe(CMD_DROP_BOMB);
    expect(toolToCommandKind('lure')).toBe(CMD_DROP_LURE);
  });
});
