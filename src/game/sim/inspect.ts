import { SIM_TICK_HZ } from '../../engine/sim/types.ts';
import {
  BUILDING_CORE,
  BUILDING_DEFS,
  BUILDING_EXTRACTOR,
  BUILDING_NONE,
  BUILDING_PYLON,
  BUILDING_TURRET_ARC,
  BUILDING_TURRET_GATLING,
  BUILDING_TURRET_LASER,
  BUILDING_TURRET_MORTAR,
  BUILDING_TURRET_PULSE,
  BUILDING_WALL,
  POWER_STATE_DRAINING,
  POWER_STATE_POWERED,
  POWER_STATE_UNPOWERED,
  TILE_CLIFF,
  TILE_DEFS,
  TILE_OPEN,
  TILE_ORE,
  TILE_ORE_RICH,
  TILE_PORTAL,
  TILE_ROUGH,
  getBuildingDef,
  getTileDef,
  getTurretDef,
} from './config.ts';
import type { BuildingId, PlaceableBuildingId, TileId } from './config.ts';

export type InspectionTone = 'neutral' | 'ok' | 'warn' | 'danger' | 'accent';

export interface TileInspectionStat {
  readonly label: string;
  readonly value: string;
  readonly tone?: InspectionTone;
}

export interface TileInspection {
  readonly tileX: number;
  readonly tileY: number;
  readonly subjectKind: 'building' | 'tile';
  readonly buildingId: BuildingId;
  readonly tileId: TileId;
  readonly title: string;
  readonly subtitle: string;
  readonly statusLabel: string;
  readonly statusTone: InspectionTone;
  readonly hp: number | null;
  readonly maxHp: number | null;
  readonly stats: readonly TileInspectionStat[];
  readonly resourceNote: string | null;
  readonly description: string;
}

export interface PlaceableRoleMeta {
  readonly shortRole: string;
  readonly summary: string;
}

export const PLACEABLE_ROLE_META = {
  [BUILDING_WALL]: {
    shortRole: 'Barrier',
    summary: 'High-HP barrier that funnels swarmers into choke kill zones.',
  },
  [BUILDING_PYLON]: {
    shortRole: 'Relay 10',
    summary: 'Extends Core power 10 tiles to forward turrets and extractors.',
  },
  [BUILDING_EXTRACTOR]: {
    shortRole: `+${TILE_DEFS[TILE_ORE].extractorIncomePerSec}/+${TILE_DEFS[TILE_ORE_RICH].extractorIncomePerSec}/s`,
    summary: 'Harvests unlimited ore veins while linked to Core power.',
  },
  [BUILDING_TURRET_PULSE]: {
    shortRole: 'All-Round',
    summary: 'Reliable medium-range bolt turret with light armor pierce.',
  },
  [BUILDING_TURRET_GATLING]: {
    shortRole: 'Rapid Fire',
    summary: 'High fire-rate shredder built for Swarmer and Runner floods.',
  },
  [BUILDING_TURRET_MORTAR]: {
    shortRole: 'Splash AoE',
    summary: 'Long-range area blast against crowds; weak vs. heavy armor.',
  },
  [BUILDING_TURRET_LASER]: {
    shortRole: 'Anti-Armor',
    summary: 'Heavy beam that punches straight through armored Breakers.',
  },
  [BUILDING_TURRET_ARC]: {
    shortRole: 'Chain Slow',
    summary: 'Chains slowing arcs across choke points to amplify all turrets.',
  },
} as const satisfies Record<PlaceableBuildingId, PlaceableRoleMeta>;

const BUILDING_DESCRIPTIONS = {
  [BUILDING_NONE]: '',
  [BUILDING_CORE]:
    'Powers nearby structures and Relay Pylons. Defend for 5:00 to win; if Core HP reaches 0, the base falls.',
  [BUILDING_WALL]:
    'Channels enemies into choke points. Armored Breakers deal 2.5x damage to walls.',
  [BUILDING_PYLON]:
    'Relays power 10 tiles from Core or another powered pylon. Fast Runners target powered pylons; if severed, linked structures run on a 3–6s backup battery.',
  [BUILDING_EXTRACTOR]:
    'Generates steady credits from unlimited ore veins while connected to Core power.',
  [BUILDING_TURRET_PULSE]: PLACEABLE_ROLE_META[BUILDING_TURRET_PULSE].summary,
  [BUILDING_TURRET_GATLING]: PLACEABLE_ROLE_META[BUILDING_TURRET_GATLING].summary,
  [BUILDING_TURRET_MORTAR]: PLACEABLE_ROLE_META[BUILDING_TURRET_MORTAR].summary,
  [BUILDING_TURRET_LASER]: PLACEABLE_ROLE_META[BUILDING_TURRET_LASER].summary,
  [BUILDING_TURRET_ARC]: PLACEABLE_ROLE_META[BUILDING_TURRET_ARC].summary,
} as const satisfies Record<BuildingId, string>;

const INSPECT_CONSTANTS = {
  coreCriticalPctNum: 35,
  pctDen: 100,
  tenthsScale: 10,
} as const;

function formatTenths(tenths: number): string {
  const whole = Math.trunc(tenths / INSPECT_CONSTANTS.tenthsScale);
  const frac = Math.abs(tenths % INSPECT_CONSTANTS.tenthsScale);
  return `${whole}.${frac}`;
}

export function formatShotsPerSec(fireIntervalTicks: number): string {
  if (fireIntervalTicks <= 0) return '0.0/s';
  const tenths = Math.trunc(
    (SIM_TICK_HZ * INSPECT_CONSTANTS.tenthsScale + Math.trunc(fireIntervalTicks / 2)) /
      fireIntervalTicks,
  );
  return `${formatTenths(tenths)}/s`;
}

function formatTicksAsSec(ticks: number): string {
  const safeTicks = Math.max(0, Math.trunc(ticks));
  const tenths = Math.trunc(
    (safeTicks * INSPECT_CONSTANTS.tenthsScale + Math.trunc(SIM_TICK_HZ / 2)) /
      SIM_TICK_HZ,
  );
  return `${formatTenths(tenths)}s`;
}

function resolvePowerStatus(
  powerState: number,
  capacitorTicks: number,
): { readonly label: string; readonly tone: InspectionTone } {
  if (powerState === POWER_STATE_POWERED) {
    return { label: 'POWERED', tone: 'ok' };
  }
  if (powerState === POWER_STATE_DRAINING) {
    return {
      label: `BACKUP · ${formatTicksAsSec(capacitorTicks)}`,
      tone: 'warn',
    };
  }
  if (powerState === POWER_STATE_UNPOWERED) {
    return { label: 'UNPOWERED', tone: 'danger' };
  }
  return { label: 'OFFLINE', tone: 'neutral' };
}

function buildResourceNote(tileId: TileId, hasExtractor: boolean): string | null {
  if (tileId === TILE_ORE) {
    const rate = TILE_DEFS[TILE_ORE].extractorIncomePerSec;
    return hasExtractor
      ? `Unlimited ore deposit · harvesting +${rate} cr/s while powered.`
      : `Unlimited ore deposit (+${rate} cr/s) · place Extractor (key 3) in power range.`;
  }
  if (tileId === TILE_ORE_RICH) {
    const rate = TILE_DEFS[TILE_ORE_RICH].extractorIncomePerSec;
    return hasExtractor
      ? `Unlimited rich ore deposit · harvesting +${rate} cr/s while powered.`
      : `Unlimited rich ore (+${rate} cr/s, +60% yield) · chain Relay Pylons to harvest.`;
  }
  return null;
}

export interface InspectedBlueprintPlan {
  readonly tool: 'place' | 'remove';
  readonly buildingId: PlaceableBuildingId;
  readonly playerId: number;
  readonly plannerName: string;
  readonly paused: boolean;
}

export interface InspectTileInput {
  readonly tiles: Uint8Array | null;
  readonly buildings: Uint8Array | null;
  readonly buildingHp: Uint16Array | null;
  readonly buildingMaxHp: Uint16Array | null;
  readonly buildingPowerState: Uint8Array | null;
  readonly buildingCapacitor: Uint16Array | null;
  readonly width: number;
  readonly height: number;
  readonly coreHp: number;
  readonly coreMaxHp: number;
  readonly tileX: number;
  readonly tileY: number;
  readonly plannedBlueprint?: InspectedBlueprintPlan | null;
}

function formatPlannerLabel(plan: InspectedBlueprintPlan): string {
  const trimmed = plan.plannerName.trim();
  if (trimmed.length > 0) {
    return trimmed;
  }
  return plan.playerId >= 1 ? `Player ${plan.playerId}` : 'Local';
}

function inspectPlannedPlacement(
  tileX: number,
  tileY: number,
  tileId: TileId,
  tileLabel: string,
  extractorYieldPerSec: number,
  plan: InspectedBlueprintPlan,
): TileInspection {
  const plannedDef = BUILDING_DEFS[plan.buildingId];
  const turretDef = getTurretDef(plannedDef.id);
  const planner = formatPlannerLabel(plan);
  const stats: TileInspectionStat[] = [
    { label: 'Planned By', value: planner, tone: 'accent' },
    { label: 'Build Cost', value: `${plannedDef.buildCost} cr` },
  ];

  if (plannedDef.id === BUILDING_PYLON) {
    stats.push({
      label: 'Relay Range',
      value: `${plannedDef.relayRangeTiles} tiles`,
      tone: 'accent',
    });
  } else if (plannedDef.id === BUILDING_EXTRACTOR) {
    stats.push({
      label: 'Expected Yield',
      value:
        extractorYieldPerSec > 0
          ? `+${extractorYieldPerSec} cr/s`
          : `+${TILE_DEFS[TILE_ORE].extractorIncomePerSec}/+${TILE_DEFS[TILE_ORE_RICH].extractorIncomePerSec} cr/s`,
      tone: 'ok',
    });
  } else if (turretDef !== null) {
    stats.push(
      { label: 'Damage', value: `${turretDef.damage}` },
      { label: 'Rate', value: formatShotsPerSec(turretDef.fireIntervalTicks) },
      { label: 'Range', value: `${turretDef.rangeTiles} tiles` },
    );
  } else {
    stats.push({ label: 'Max HP', value: `${plannedDef.maxHp}` });
  }

  if (plan.paused) {
    stats.push({ label: 'Undo', value: 'Right-click (0% burn)', tone: 'ok' });
  }

  const title = turretDef !== null ? turretDef.label : plannedDef.label;
  return {
    tileX,
    tileY,
    subjectKind: 'building',
    buildingId: plannedDef.id,
    tileId,
    title,
    subtitle: `Planned by ${planner} · ${tileLabel}`,
    statusLabel: plan.paused ? 'PLANNED · PAUSED' : 'QUEUED',
    statusTone: 'accent',
    hp: null,
    maxHp: null,
    stats,
    resourceNote: buildResourceNote(
      tileId,
      plannedDef.id === BUILDING_EXTRACTOR,
    ),
    description: BUILDING_DESCRIPTIONS[plannedDef.id],
  };
}

function applyQueuedEraseOverlay(
  base: TileInspection,
  plan: InspectedBlueprintPlan,
): TileInspection {
  const planner = formatPlannerLabel(plan);
  return {
    ...base,
    subtitle: `Erase queued by ${planner}`,
    statusLabel: 'ERASE QUEUED',
    statusTone: 'danger',
    stats: [
      { label: 'Erase Queued By', value: planner, tone: 'danger' },
      ...base.stats,
    ],
  };
}

/**
 * Pure tile and structure inspector for the HUD hover card.
 * Reads live sim arrays and data-driven registries without mutating state.
 */
export function inspectMapTile(input: InspectTileInput): TileInspection | null {
  const { width, height, tileX, tileY } = input;
  if (width <= 0 || height <= 0 || tileX < 0 || tileY < 0 || tileX >= width || tileY >= height) {
    return null;
  }

  const cell = tileY * width + tileX;
  const rawTile = input.tiles?.[cell] ?? TILE_OPEN;
  const tileDef = getTileDef(rawTile);
  const rawBuilding = input.buildings?.[cell] ?? BUILDING_NONE;
  const buildingDef = getBuildingDef(rawBuilding);
  const plan = input.plannedBlueprint ?? null;
  const decorateBuilt = (built: TileInspection): TileInspection =>
    plan !== null && plan.tool === 'remove' && built.buildingId !== BUILDING_CORE
      ? applyQueuedEraseOverlay(built, plan)
      : built;

  if (buildingDef.id !== BUILDING_NONE) {
    const resourceNote = buildResourceNote(
      tileDef.id,
      buildingDef.id === BUILDING_EXTRACTOR,
    );

    if (buildingDef.id === BUILDING_CORE) {
      const safeMax = Math.max(1, input.coreMaxHp);
      const safeHp = Math.max(0, Math.min(safeMax, input.coreHp));
      const isCritical =
        safeHp * INSPECT_CONSTANTS.pctDen <=
        safeMax * INSPECT_CONSTANTS.coreCriticalPctNum;
      return {
        tileX,
        tileY,
        subjectKind: 'building',
        buildingId: BUILDING_CORE,
        tileId: tileDef.id,
        title: 'Core HQ',
        subtitle: 'Command Center · Power Source',
        statusLabel: safeHp <= 0 ? 'BREACHED' : isCritical ? 'CRITICAL HP' : 'POWER SOURCE',
        statusTone: safeHp <= 0 || isCritical ? 'danger' : 'accent',
        hp: safeHp,
        maxHp: safeMax,
        stats: [
          {
            label: 'Relay Range',
            value: `${buildingDef.relayRangeTiles} tiles`,
            tone: 'accent',
          },
          { label: 'Defense Goal', value: 'Hold 5:00' },
        ],
        resourceNote: null,
        description: BUILDING_DESCRIPTIONS[BUILDING_CORE],
      };
    }

    const maxHp = Math.max(1, input.buildingMaxHp?.[cell] ?? buildingDef.maxHp);
    const hp = Math.max(0, Math.min(maxHp, input.buildingHp?.[cell] ?? maxHp));
    const powerState = input.buildingPowerState?.[cell] ?? POWER_STATE_UNPOWERED;
    const capTicks = input.buildingCapacitor?.[cell] ?? 0;

    if (buildingDef.id === BUILDING_WALL) {
      return decorateBuilt({
        tileX,
        tileY,
        subjectKind: 'building',
        buildingId: BUILDING_WALL,
        tileId: tileDef.id,
        title: buildingDef.label,
        subtitle: `Fortification · ${tileDef.label}`,
        statusLabel: hp < maxHp ? 'DAMAGED' : 'INTACT',
        statusTone: hp < maxHp ? 'warn' : 'ok',
        hp,
        maxHp,
        stats: [
          { label: 'Role', value: 'Blocks & funnels' },
          { label: 'Erase Refund', value: `+${buildingDef.refundCredits} cr` },
        ],
        resourceNote,
        description: BUILDING_DESCRIPTIONS[BUILDING_WALL],
      });
    }

    if (buildingDef.id === BUILDING_PYLON) {
      const power = resolvePowerStatus(powerState, capTicks);
      return decorateBuilt({
        tileX,
        tileY,
        subjectKind: 'building',
        buildingId: BUILDING_PYLON,
        tileId: tileDef.id,
        title: buildingDef.label,
        subtitle: `Power Relay · ${tileDef.label}`,
        statusLabel: power.label,
        statusTone: power.tone,
        hp,
        maxHp,
        stats: [
          {
            label: 'Relay Range',
            value: `${buildingDef.relayRangeTiles} tiles`,
            tone: 'accent',
          },
          { label: 'Erase Refund', value: `+${buildingDef.refundCredits} cr` },
        ],
        resourceNote,
        description: BUILDING_DESCRIPTIONS[BUILDING_PYLON],
      });
    }

    if (buildingDef.id === BUILDING_EXTRACTOR) {
      const power = resolvePowerStatus(powerState, capTicks);
      const operational =
        powerState === POWER_STATE_POWERED || powerState === POWER_STATE_DRAINING;
      const yieldPerSec = tileDef.extractorIncomePerSec;
      return decorateBuilt({
        tileX,
        tileY,
        subjectKind: 'building',
        buildingId: BUILDING_EXTRACTOR,
        tileId: tileDef.id,
        title: buildingDef.label,
        subtitle: `Harvester · ${tileDef.label}`,
        statusLabel: power.label,
        statusTone: power.tone,
        hp,
        maxHp,
        stats: [
          {
            label: 'Output',
            value: operational ? `+${yieldPerSec} cr/s` : `0 (+${yieldPerSec}/s offline)`,
            tone: operational ? 'ok' : 'danger',
          },
          { label: 'Node Reserve', value: 'Unlimited', tone: 'accent' },
          { label: 'Erase Refund', value: `+${buildingDef.refundCredits} cr` },
        ],
        resourceNote,
        description: BUILDING_DESCRIPTIONS[BUILDING_EXTRACTOR],
      });
    }

    const turretDef = getTurretDef(buildingDef.id);
    if (turretDef !== null) {
      const power = resolvePowerStatus(powerState, capTicks);
      const stats: TileInspectionStat[] = [
        { label: 'Damage', value: `${turretDef.damage}` },
        { label: 'Rate', value: formatShotsPerSec(turretDef.fireIntervalTicks) },
        { label: 'Range', value: `${turretDef.rangeTiles} tiles` },
      ];
      if (turretDef.armorPierce > 0) {
        stats.push({
          label: 'Armor Pierce',
          value: `${turretDef.armorPierce}`,
          tone: 'accent',
        });
      }
      if (turretDef.splashRadiusQ10 > 0) {
        stats.push({
          label: 'Splash',
          value: `${turretDef.splashMaxTargets} targets`,
          tone: 'warn',
        });
      }
      if (turretDef.chainCount > 0) {
        stats.push({
          label: 'Chain Slow',
          value: `${turretDef.chainCount + 1} targets`,
          tone: 'accent',
        });
      }
      stats.push({
        label: 'Erase Refund',
        value: `+${buildingDef.refundCredits} cr`,
      });

      return decorateBuilt({
        tileX,
        tileY,
        subjectKind: 'building',
        buildingId: buildingDef.id,
        tileId: tileDef.id,
        title: turretDef.label,
        subtitle: `Defense Turret · ${tileDef.label}`,
        statusLabel: power.label,
        statusTone: power.tone,
        hp,
        maxHp,
        stats,
        resourceNote,
        description: BUILDING_DESCRIPTIONS[buildingDef.id],
      });
    }
  }

  if (plan !== null && plan.tool === 'place') {
    return inspectPlannedPlacement(
      tileX,
      tileY,
      tileDef.id,
      tileDef.label,
      tileDef.extractorIncomePerSec,
      plan,
    );
  }

  // Bare terrain inspection
  const extractorCost = BUILDING_DEFS[BUILDING_EXTRACTOR].buildCost;
  if (tileDef.id === TILE_ORE) {
    return {
      tileX,
      tileY,
      subjectKind: 'tile',
      buildingId: BUILDING_NONE,
      tileId: TILE_ORE,
      title: tileDef.label,
      subtitle: 'Starter Resource Node',
      statusLabel: `UNLIMITED · +${tileDef.extractorIncomePerSec}/s`,
      statusTone: 'ok',
      hp: null,
      maxHp: null,
      stats: [
        { label: 'Reserve', value: 'Unlimited', tone: 'accent' },
        {
          label: 'Extractor Yield',
          value: `+${tileDef.extractorIncomePerSec} cr/s`,
          tone: 'ok',
        },
        { label: 'Harvester', value: `3: Extractor (${extractorCost} cr)` },
      ],
      resourceNote: buildResourceNote(TILE_ORE, false),
      description:
        'Standard ore deposit near your Core. Place a powered Extractor here to generate steady credits.',
    };
  }

  if (tileDef.id === TILE_ORE_RICH) {
    return {
      tileX,
      tileY,
      subjectKind: 'tile',
      buildingId: BUILDING_NONE,
      tileId: TILE_ORE_RICH,
      title: tileDef.label,
      subtitle: 'High-Yield Resource Node',
      statusLabel: `UNLIMITED · +${tileDef.extractorIncomePerSec}/s`,
      statusTone: 'accent',
      hp: null,
      maxHp: null,
      stats: [
        { label: 'Reserve', value: 'Unlimited', tone: 'accent' },
        {
          label: 'Extractor Yield',
          value: `+${tileDef.extractorIncomePerSec} cr/s`,
          tone: 'ok',
        },
        { label: 'Harvester', value: `3: Extractor (${extractorCost} cr)` },
      ],
      resourceNote: buildResourceNote(TILE_ORE_RICH, false),
      description:
        'Outer crystal vein with +60% credit yield over starter ore. Chain Relay Pylons out and guard it.',
    };
  }

  if (tileDef.id === TILE_ROUGH) {
    return {
      tileX,
      tileY,
      subjectKind: 'tile',
      buildingId: BUILDING_NONE,
      tileId: TILE_ROUGH,
      title: tileDef.label,
      subtitle: 'Choke Terrain',
      statusLabel: '70% ENEMY SPEED',
      statusTone: 'warn',
      hp: null,
      maxHp: null,
      stats: [
        { label: 'Enemy Speed', value: '70% (-30% slow)', tone: 'warn' },
        { label: 'Buildable', value: 'Yes', tone: 'ok' },
      ],
      resourceNote: null,
      description:
        'Scree mud that slows enemies naturally. Stacks with Arc turrets for high-efficiency choke defense.',
    };
  }

  if (tileDef.id === TILE_CLIFF) {
    return {
      tileX,
      tileY,
      subjectKind: 'tile',
      buildingId: BUILDING_NONE,
      tileId: TILE_CLIFF,
      title: 'Canyon Cliff',
      subtitle: 'Natural Barrier',
      statusLabel: 'IMPASSABLE',
      statusTone: 'neutral',
      hp: null,
      maxHp: null,
      stats: [
        { label: 'Movement', value: 'Blocked' },
        { label: 'Buildable', value: 'No' },
      ],
      resourceNote: null,
      description: 'Solid canyon rock that channels incoming waves into narrow choke lanes.',
    };
  }

  if (tileDef.id === TILE_PORTAL) {
    return {
      tileX,
      tileY,
      subjectKind: 'tile',
      buildingId: BUILDING_NONE,
      tileId: TILE_PORTAL,
      title: tileDef.label,
      subtitle: 'Enemy Wave Rift',
      statusLabel: 'WAVE ORIGIN',
      statusTone: 'danger',
      hp: null,
      maxHp: null,
      stats: [
        { label: 'Buildable', value: 'No', tone: 'danger' },
        { label: 'Wave Alert', value: '15s crimson warning' },
      ],
      resourceNote: null,
      description:
        'Hostile spawn rift. Previews the opening North lane from 0:00 and pulses crimson with marching arrows 15 seconds before each burst.',
    };
  }

  return {
    tileX,
    tileY,
    subjectKind: 'tile',
    buildingId: BUILDING_NONE,
    tileId: TILE_OPEN,
    title: tileDef.label,
    subtitle: 'Canyon Floor',
    statusLabel: 'BUILDABLE',
    statusTone: 'neutral',
    hp: null,
    maxHp: null,
    stats: [
      { label: 'Enemy Speed', value: '100%' },
      { label: 'Buildable', value: 'Yes', tone: 'ok' },
    ],
    resourceNote: null,
    description: 'Clear buildable ground for Walls, Relay Pylons, and Defense Turrets.',
  };
}
