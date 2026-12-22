import { describe, expect, it } from 'vitest';
import {
  BUILDING_DEFS,
  BUILDING_EXTRACTOR,
  BUILDING_PYLON,
  BUILDING_TURRET_ARC,
  BUILDING_TURRET_GATLING,
  BUILDING_TURRET_LASER,
  BUILDING_TURRET_MORTAR,
  BUILDING_WALL,
  PLACEABLE_BUILDING_IDS,
  TILE_DEFS,
  TILE_ORE,
  TILE_ORE_RICH,
} from '../game/sim/config.ts';
import { formatBlueprintSpecs } from './BuildDeckDock.ts';

describe('BuildDeckDock formatBlueprintSpecs', () => {
  it('formats infrastructure specs for wall, pylon, and extractor', () => {
    const wallSpecs = formatBlueprintSpecs(BUILDING_WALL);
    expect(wallSpecs).toContain(`HP ${BUILDING_DEFS[BUILDING_WALL].maxHp}`);
    expect(wallSpecs).toContain(`Refund +${BUILDING_DEFS[BUILDING_WALL].refundCredits} cr`);

    const pylonSpecs = formatBlueprintSpecs(BUILDING_PYLON);
    expect(pylonSpecs).toContain(`Relay ${BUILDING_DEFS[BUILDING_PYLON].relayRangeTiles}t`);
    expect(pylonSpecs).toContain(`HP ${BUILDING_DEFS[BUILDING_PYLON].maxHp}`);

    const extractorSpecs = formatBlueprintSpecs(BUILDING_EXTRACTOR);
    expect(extractorSpecs).toContain(
      `+${TILE_DEFS[TILE_ORE].extractorIncomePerSec}/+${TILE_DEFS[TILE_ORE_RICH].extractorIncomePerSec} cr/s`,
    );
    expect(extractorSpecs).toContain('Needs Power');
  });

  it('formats turret specs with damage, range, and specialty keywords', () => {
    expect(formatBlueprintSpecs(BUILDING_TURRET_GATLING)).toContain('DMG');
    expect(formatBlueprintSpecs(BUILDING_TURRET_LASER)).toContain('AP ');
    expect(formatBlueprintSpecs(BUILDING_TURRET_MORTAR)).toContain('Splash ');
    expect(formatBlueprintSpecs(BUILDING_TURRET_ARC)).toContain('Slow');
  });

  it('produces non-empty specs for every placeable building ID', () => {
    for (const id of PLACEABLE_BUILDING_IDS) {
      expect(formatBlueprintSpecs(id).length).toBeGreaterThan(0);
    }
  });
});
