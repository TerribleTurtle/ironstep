import { Q10_SCALE } from '@terribleturtles/ironstep/sim';
import type {
  PackedFrameMeta,
  SimModule,
  StateDigest,
} from '@terribleturtles/ironstep/sim';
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
  MATCH_CONFIG,
  PLACEABLE_BUILDING_IDS,
  POWER_STATE_DRAINING,
  POWER_STATE_POWERED,
  POWER_STATE_UNPOWERED,
  SIM_TICK_HZ,
  SIM_TUNING,
  TELEGRAPH_CONFIG,
  TILE_CLIFF,
  TILE_DEFS,
  TILE_OPEN,
  TILE_ORE,
  TILE_ORE_RICH,
  TILE_PORTAL,
  TILE_ROUGH,
  UNIT_DEFS,
  UNIT_KIND_BREAKER,
  getBuildingDef,
  getTileDef,
  getTurretDef,
} from './config.ts';
import type {
  BuildingId,
  PlaceableBuildingId,
  SwarmCommand,
  SwarmHudTelemetry,
  SwarmSimConfig,
  SwarmWorldDelta,
  TileId,
} from './config.ts';
import { formatMatchClock } from './hudFormat.ts';
import type { SwarmState } from './state.ts';
import { createSwarmSim } from './swarmSim.ts';
import type { SwarmSim } from './swarmSim.ts';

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

const INSPECT_CONSTANTS = {
  coreCriticalPctNum: SIM_TUNING.coreCriticalRatioPct,
  pctDen: 100,
  tenthsScale: 10,
} as const;

function formatTenths(tenths: number): string {
  const whole = Math.trunc(tenths / INSPECT_CONSTANTS.tenthsScale);
  const frac = Math.abs(tenths % INSPECT_CONSTANTS.tenthsScale);
  return `${whole}.${frac}`;
}

function formatCompactTenths(tenths: number): string {
  if (tenths % INSPECT_CONSTANTS.tenthsScale === 0) {
    return `${Math.trunc(tenths / INSPECT_CONSTANTS.tenthsScale)}`;
  }
  return formatTenths(tenths);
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

function formatCompactTicksSecValue(ticks: number): string {
  const safeTicks = Math.max(0, Math.trunc(ticks));
  const tenths = Math.trunc(
    (safeTicks * INSPECT_CONSTANTS.tenthsScale + Math.trunc(SIM_TICK_HZ / 2)) /
      SIM_TICK_HZ,
  );
  return formatCompactTenths(tenths);
}

function formatQ10Multiplier(scaleQ10: number): string {
  const tenths = Math.trunc(
    (scaleQ10 * INSPECT_CONSTANTS.tenthsScale + (Q10_SCALE >> 1)) / Q10_SCALE,
  );
  return `${formatCompactTenths(tenths)}x`;
}

function q10ToPct(scaleQ10: number): number {
  return Math.trunc(
    (scaleQ10 * INSPECT_CONSTANTS.pctDen + (Q10_SCALE >> 1)) / Q10_SCALE,
  );
}

function formatBackupCapacitorRange(): string {
  let minTicks = Number.POSITIVE_INFINITY;
  let maxTicks = 0;
  for (let i = 0; i < PLACEABLE_BUILDING_IDS.length; i++) {
    const id = PLACEABLE_BUILDING_IDS[i];
    if (id === undefined) continue;
    const ticks = BUILDING_DEFS[id].capacitorTicks;
    if (ticks > 0) {
      if (ticks < minTicks) minTicks = ticks;
      if (ticks > maxTicks) maxTicks = ticks;
    }
  }
  if (!Number.isFinite(minTicks) || maxTicks <= 0) {
    return '0s';
  }
  const minLabel = formatCompactTicksSecValue(minTicks);
  const maxLabel = formatCompactTicksSecValue(maxTicks);
  return minLabel === maxLabel ? `${minLabel}s` : `${minLabel}–${maxLabel}s`;
}

function computeRichOreBonusPct(): number {
  const baseYield = TILE_DEFS[TILE_ORE].extractorIncomePerSec;
  const richYield = TILE_DEFS[TILE_ORE_RICH].extractorIncomePerSec;
  if (baseYield <= 0 || richYield <= baseYield) {
    return 0;
  }
  return Math.trunc(
    ((richYield - baseYield) * INSPECT_CONSTANTS.pctDen + Math.trunc(baseYield / 2)) /
      baseYield,
  );
}

const PYLON_RELAY_RANGE = BUILDING_DEFS[BUILDING_PYLON].relayRangeTiles;
const EXTRACTOR_DEF = BUILDING_DEFS[BUILDING_EXTRACTOR];
const MATCH_DURATION_LABEL = formatMatchClock(MATCH_CONFIG.durationTicks);
const BREAKER_WALL_MULT_LABEL = formatQ10Multiplier(
  UNIT_DEFS[UNIT_KIND_BREAKER].wallDamageScaleQ10,
);
const BACKUP_CAPACITOR_RANGE_LABEL = formatBackupCapacitorRange();
const RICH_ORE_BONUS_PCT = computeRichOreBonusPct();
const TELEGRAPH_LEAD_SEC = Math.trunc(TELEGRAPH_CONFIG.leadTicks / SIM_TICK_HZ);
const ROUGH_SPEED_PCT = q10ToPct(TILE_DEFS[TILE_ROUGH].moveSpeedScaleQ10);
const ROUGH_SLOW_PCT = INSPECT_CONSTANTS.pctDen - ROUGH_SPEED_PCT;
const OPEN_SPEED_PCT = q10ToPct(TILE_DEFS[TILE_OPEN].moveSpeedScaleQ10);

export const PLACEABLE_ROLE_META = {
  [BUILDING_WALL]: {
    shortRole: 'Barrier',
    summary: 'High-HP barrier that funnels swarmers into choke kill zones.',
  },
  [BUILDING_PYLON]: {
    shortRole: `Relay ${PYLON_RELAY_RANGE}`,
    summary: `Extends Core power ${PYLON_RELAY_RANGE} tiles to forward turrets and extractors.`,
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
  [BUILDING_CORE]: `Powers nearby structures and Relay Pylons. Defend for ${MATCH_DURATION_LABEL} to win; if Core HP reaches 0, the base falls.`,
  [BUILDING_WALL]: `Channels enemies into choke points. Armored Breakers deal ${BREAKER_WALL_MULT_LABEL} damage to walls.`,
  [BUILDING_PYLON]: `Relays power ${PYLON_RELAY_RANGE} tiles from Core or another powered pylon. Fast Runners target powered pylons; if severed, linked structures run on a ${BACKUP_CAPACITOR_RANGE_LABEL} backup battery.`,
  [BUILDING_EXTRACTOR]:
    'Generates steady credits from unlimited ore veins while connected to Core power.',
  [BUILDING_TURRET_PULSE]: PLACEABLE_ROLE_META[BUILDING_TURRET_PULSE].summary,
  [BUILDING_TURRET_GATLING]: PLACEABLE_ROLE_META[BUILDING_TURRET_GATLING].summary,
  [BUILDING_TURRET_MORTAR]: PLACEABLE_ROLE_META[BUILDING_TURRET_MORTAR].summary,
  [BUILDING_TURRET_LASER]: PLACEABLE_ROLE_META[BUILDING_TURRET_LASER].summary,
  [BUILDING_TURRET_ARC]: PLACEABLE_ROLE_META[BUILDING_TURRET_ARC].summary,
} as const satisfies Record<BuildingId, string>;

const BUILDING_SUBTITLE_ROLE = {
  [BUILDING_NONE]: '',
  [BUILDING_CORE]: 'Command Center · Power Source',
  [BUILDING_WALL]: 'Fortification',
  [BUILDING_PYLON]: 'Power Relay',
  [BUILDING_EXTRACTOR]: 'Harvester',
  [BUILDING_TURRET_PULSE]: 'Defense Turret',
  [BUILDING_TURRET_GATLING]: 'Defense Turret',
  [BUILDING_TURRET_MORTAR]: 'Defense Turret',
  [BUILDING_TURRET_LASER]: 'Defense Turret',
  [BUILDING_TURRET_ARC]: 'Defense Turret',
} as const satisfies Record<BuildingId, string>;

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
      : `Unlimited ore deposit (+${rate} cr/s) · place ${EXTRACTOR_DEF.label} (key ${EXTRACTOR_DEF.hotkey}) in power range.`;
  }
  if (tileId === TILE_ORE_RICH) {
    const rate = TILE_DEFS[TILE_ORE_RICH].extractorIncomePerSec;
    return hasExtractor
      ? `Unlimited rich ore deposit · harvesting +${rate} cr/s while powered.`
      : `Unlimited rich ore (+${rate} cr/s, +${RICH_ORE_BONUS_PCT}% yield) · chain Relay Pylons to harvest.`;
  }
  return null;
}

interface TileInspectMeta {
  readonly title: string;
  readonly subtitle: string;
  readonly statusLabel: string;
  readonly statusTone: InspectionTone;
  readonly stats: readonly TileInspectionStat[];
  readonly resourceNote: string | null;
  readonly description: string;
}

const HARVESTER_STAT_VALUE =
  `${EXTRACTOR_DEF.hotkey}: ${EXTRACTOR_DEF.label} (${EXTRACTOR_DEF.buildCost} cr)` as const;

const TILE_INSPECT_META = {
  [TILE_OPEN]: {
    title: TILE_DEFS[TILE_OPEN].label,
    subtitle: 'Canyon Floor',
    statusLabel: 'BUILDABLE',
    statusTone: 'neutral',
    stats: [
      { label: 'Enemy Speed', value: `${OPEN_SPEED_PCT}%` },
      { label: 'Buildable', value: TILE_DEFS[TILE_OPEN].buildable ? 'Yes' : 'No', tone: 'ok' },
    ],
    resourceNote: null,
    description: 'Clear buildable ground for Walls, Relay Pylons, and Defense Turrets.',
  },
  [TILE_ROUGH]: {
    title: TILE_DEFS[TILE_ROUGH].label,
    subtitle: 'Choke Terrain',
    statusLabel: `${ROUGH_SPEED_PCT}% ENEMY SPEED`,
    statusTone: 'warn',
    stats: [
      {
        label: 'Enemy Speed',
        value: `${ROUGH_SPEED_PCT}% (-${ROUGH_SLOW_PCT}% slow)`,
        tone: 'warn',
      },
      { label: 'Buildable', value: TILE_DEFS[TILE_ROUGH].buildable ? 'Yes' : 'No', tone: 'ok' },
    ],
    resourceNote: null,
    description:
      'Scree mud that slows enemies naturally. Stacks with Arc turrets for high-efficiency choke defense.',
  },
  [TILE_ORE]: {
    title: TILE_DEFS[TILE_ORE].label,
    subtitle: 'Starter Resource Node',
    statusLabel: `UNLIMITED · +${TILE_DEFS[TILE_ORE].extractorIncomePerSec}/s`,
    statusTone: 'ok',
    stats: [
      { label: 'Reserve', value: 'Unlimited', tone: 'accent' },
      {
        label: 'Extractor Yield',
        value: `+${TILE_DEFS[TILE_ORE].extractorIncomePerSec} cr/s`,
        tone: 'ok',
      },
      { label: 'Harvester', value: HARVESTER_STAT_VALUE },
    ],
    resourceNote: buildResourceNote(TILE_ORE, false),
    description:
      'Standard ore deposit near your Core. Place a powered Extractor here to generate steady credits.',
  },
  [TILE_CLIFF]: {
    title: 'Canyon Cliff',
    subtitle: 'Natural Barrier',
    statusLabel: 'IMPASSABLE',
    statusTone: 'neutral',
    stats: [
      { label: 'Movement', value: 'Blocked' },
      { label: 'Buildable', value: TILE_DEFS[TILE_CLIFF].buildable ? 'Yes' : 'No' },
    ],
    resourceNote: null,
    description: 'Solid canyon rock that channels incoming waves into narrow choke lanes.',
  },
  [TILE_ORE_RICH]: {
    title: TILE_DEFS[TILE_ORE_RICH].label,
    subtitle: 'High-Yield Resource Node',
    statusLabel: `UNLIMITED · +${TILE_DEFS[TILE_ORE_RICH].extractorIncomePerSec}/s`,
    statusTone: 'accent',
    stats: [
      { label: 'Reserve', value: 'Unlimited', tone: 'accent' },
      {
        label: 'Extractor Yield',
        value: `+${TILE_DEFS[TILE_ORE_RICH].extractorIncomePerSec} cr/s`,
        tone: 'ok',
      },
      { label: 'Harvester', value: HARVESTER_STAT_VALUE },
    ],
    resourceNote: buildResourceNote(TILE_ORE_RICH, false),
    description: `Outer crystal vein with +${RICH_ORE_BONUS_PCT}% credit yield over starter ore. Chain Relay Pylons out and guard it.`,
  },
  [TILE_PORTAL]: {
    title: TILE_DEFS[TILE_PORTAL].label,
    subtitle: 'Enemy Wave Rift',
    statusLabel: 'WAVE ORIGIN',
    statusTone: 'danger',
    stats: [
      { label: 'Buildable', value: TILE_DEFS[TILE_PORTAL].buildable ? 'Yes' : 'No', tone: 'danger' },
      { label: 'Wave Alert', value: `${TELEGRAPH_LEAD_SEC}s crimson warning` },
    ],
    resourceNote: null,
    description: `Hostile spawn rift. Previews the opening North lane from 0:00 and pulses crimson with marching arrows ${TELEGRAPH_LEAD_SEC} seconds before each burst.`,
  },
} as const satisfies Record<TileId, TileInspectMeta>;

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
        subtitle: BUILDING_SUBTITLE_ROLE[BUILDING_CORE],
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
          { label: 'Defense Goal', value: `Hold ${MATCH_DURATION_LABEL}` },
        ],
        resourceNote: null,
        description: BUILDING_DESCRIPTIONS[BUILDING_CORE],
      };
    }

    const maxHp = Math.max(1, input.buildingMaxHp?.[cell] ?? buildingDef.maxHp);
    const hp = Math.max(0, Math.min(maxHp, input.buildingHp?.[cell] ?? maxHp));
    const powerState = input.buildingPowerState?.[cell] ?? POWER_STATE_UNPOWERED;
    const capTicks = input.buildingCapacitor?.[cell] ?? 0;
    const subtitle = `${BUILDING_SUBTITLE_ROLE[buildingDef.id]} · ${tileDef.label}`;

    if (buildingDef.id === BUILDING_WALL) {
      return decorateBuilt({
        tileX,
        tileY,
        subjectKind: 'building',
        buildingId: BUILDING_WALL,
        tileId: tileDef.id,
        title: buildingDef.label,
        subtitle,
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

    const power = resolvePowerStatus(powerState, capTicks);

    if (buildingDef.id === BUILDING_PYLON) {
      return decorateBuilt({
        tileX,
        tileY,
        subjectKind: 'building',
        buildingId: BUILDING_PYLON,
        tileId: tileDef.id,
        title: buildingDef.label,
        subtitle,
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
        subtitle,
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
        subtitle,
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

  const tileMeta = TILE_INSPECT_META[tileDef.id];
  return {
    tileX,
    tileY,
    subjectKind: 'tile',
    buildingId: BUILDING_NONE,
    tileId: tileDef.id,
    title: tileMeta.title,
    subtitle: tileMeta.subtitle,
    statusLabel: tileMeta.statusLabel,
    statusTone: tileMeta.statusTone,
    hp: null,
    maxHp: null,
    stats: tileMeta.stats,
    resourceNote: tileMeta.resourceNote,
    description: tileMeta.description,
  };
}

export interface InspectTileQueryRequest {
  readonly kind: 'inspectTile';
  readonly tileX: number;
  readonly tileY: number;
  readonly plannedBlueprint?: InspectedBlueprintPlan | null;
}

export type SwarmQueryRequest = InspectTileQueryRequest;
export type SwarmQueryResponse = TileInspection | null;

/**
 * Inspect a tile directly against live worker `SwarmState` without copying
 * simulation arrays onto the main thread.
 */
export function inspectSwarmStateTile(
  state: SwarmState,
  tileX: number,
  tileY: number,
  plannedBlueprint?: InspectedBlueprintPlan | null,
): TileInspection | null {
  return inspectMapTile({
    tiles: state.tiles,
    buildings: state.buildings,
    buildingHp: state.buildingHp,
    buildingMaxHp: state.buildingMaxHp,
    buildingPowerState: state.buildingPowerState,
    buildingCapacitor: state.buildingCapacitor,
    width: state.width,
    height: state.height,
    coreHp: state.coreHp,
    coreMaxHp: state.coreMaxHp,
    tileX,
    tileY,
    plannedBlueprint: plannedBlueprint ?? null,
  });
}

/**
 * Wrap `SwarmSim` with read-only `SimModule.query()` tile inspection support
 * while keeping core `swarmSim.ts` and immutable replay archives free of UI strings.
 */
export function createInspectableSwarmSim(
  base: SwarmSim = createSwarmSim(),
): SimModule<
  SwarmSimConfig,
  SwarmCommand,
  SwarmWorldDelta,
  SwarmHudTelemetry,
  SwarmQueryRequest,
  SwarmQueryResponse
> {
  return {
    get simVersion(): string {
      return base.simVersion;
    },
    init(seed: number, config: SwarmSimConfig): void {
      base.init(seed, config);
    },
    step(tick: number, commands: readonly SwarmCommand[]): void {
      base.step(tick, commands);
    },
    hash(): StateDigest {
      return base.hash();
    },
    serialize(): Uint8Array {
      return base.serialize();
    },
    deserialize(bytes: Uint8Array): void {
      base.deserialize(bytes);
    },
    getRenderBufferByteLength(): number {
      return base.getRenderBufferByteLength();
    },
    packRenderFrame(
      unitBuf: ArrayBuffer,
      lastWorldVersion: number,
      lastTerrainVersion?: number,
    ): PackedFrameMeta<SwarmWorldDelta, SwarmHudTelemetry> {
      return base.packRenderFrame(unitBuf, lastWorldVersion, lastTerrainVersion);
    },
    getTick(): number {
      return base.getTick();
    },
    setBranchId(branchId: number): void {
      base.setBranchId(branchId);
    },
    query(request: SwarmQueryRequest): SwarmQueryResponse {
      switch (request.kind) {
        case 'inspectTile':
          return inspectSwarmStateTile(
            base.getState(),
            request.tileX,
            request.tileY,
            request.plannedBlueprint ?? null,
          );
      }
    },
  };
}
