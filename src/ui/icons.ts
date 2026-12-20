import {
  BUILDING_THEMES,
  TILE_THEMES,
  UNIT_ARCHETYPE_THEMES,
} from '../game/render/theme.ts';
import {
  BUILDING_CORE,
  BUILDING_EXTRACTOR,
  BUILDING_PYLON,
  BUILDING_TURRET_ARC,
  BUILDING_TURRET_GATLING,
  BUILDING_TURRET_LASER,
  BUILDING_TURRET_MORTAR,
  BUILDING_TURRET_PULSE,
  BUILDING_WALL,
  TILE_CLIFF,
  TILE_OPEN,
  TILE_ORE,
  TILE_ORE_RICH,
  TILE_PORTAL,
  TILE_ROUGH,
  UNIT_KIND_BREAKER,
  UNIT_KIND_RUNNER,
  UNIT_KIND_SWARMER,
} from '../game/sim/config.ts';
import type { BuildingId, TileId, UnitKindId } from '../game/sim/config.ts';

const SVG_NS = 'http://www.w3.org/2000/svg';

function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Readonly<Record<string, string>>,
): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs)) {
    el.setAttribute(key, value);
  }
  return el;
}

function createIconRoot(sizePx: number, className = 'pf-svg-icon'): SVGSVGElement {
  const svg = svgEl('svg', {
    viewBox: '0 0 24 24',
    width: String(sizePx),
    height: String(sizePx),
    'aria-hidden': 'true',
    focusable: 'false',
  });
  svg.setAttribute('class', className);
  return svg;
}

/**
 * Authored geometric SVG matching each building's exact PixiJS canvas silhouette and palette.
 */
export function createBuildingIconSvg(
  buildingId: BuildingId,
  sizePx = 18,
): SVGSVGElement {
  const svg = createIconRoot(sizePx);
  const theme = BUILDING_THEMES[buildingId].healthy;

  switch (buildingId) {
    case BUILDING_CORE: {
      svg.append(
        svgEl('rect', {
          x: '2',
          y: '2',
          width: '20',
          height: '20',
          rx: '3',
          fill: theme.border,
          stroke: theme.accent,
          'stroke-width': '1.5',
        }),
        svgEl('rect', {
          x: '5',
          y: '5',
          width: '14',
          height: '14',
          rx: '2',
          fill: theme.fill,
        }),
        svgEl('rect', {
          x: '9',
          y: '9',
          width: '6',
          height: '6',
          rx: '1',
          fill: theme.core,
        }),
      );
      return svg;
    }
    case BUILDING_WALL: {
      svg.append(
        svgEl('rect', {
          x: '3',
          y: '3',
          width: '18',
          height: '18',
          rx: '2.5',
          fill: theme.fill,
          stroke: theme.accent,
          'stroke-width': '1.5',
        }),
        svgEl('line', {
          x1: '4',
          y1: '12',
          x2: '20',
          y2: '12',
          stroke: theme.border,
          'stroke-width': '1.6',
        }),
        svgEl('line', {
          x1: '12',
          y1: '4',
          x2: '12',
          y2: '12',
          stroke: theme.border,
          'stroke-width': '1.6',
        }),
        svgEl('line', {
          x1: '8',
          y1: '12',
          x2: '8',
          y2: '20',
          stroke: theme.border,
          'stroke-width': '1.6',
        }),
        svgEl('line', {
          x1: '16',
          y1: '12',
          x2: '16',
          y2: '20',
          stroke: theme.border,
          'stroke-width': '1.6',
        }),
      );
      return svg;
    }
    case BUILDING_PYLON: {
      svg.append(
        svgEl('polygon', {
          points: '12,2 21,12 12,22 3,12',
          fill: theme.fill,
          stroke: theme.accent,
          'stroke-width': '1.5',
        }),
        svgEl('circle', {
          cx: '12',
          cy: '12',
          r: '4',
          fill: theme.core,
        }),
      );
      return svg;
    }
    case BUILDING_EXTRACTOR: {
      svg.append(
        svgEl('polygon', {
          points: '7,3 17,3 21,7 21,17 17,21 7,21 3,17 3,7',
          fill: theme.fill,
          stroke: theme.accent,
          'stroke-width': '1.5',
        }),
        svgEl('circle', {
          cx: '12',
          cy: '12',
          r: '4.2',
          fill: theme.border,
          stroke: theme.core,
          'stroke-width': '1.8',
        }),
      );
      return svg;
    }
    case BUILDING_TURRET_PULSE: {
      svg.append(
        svgEl('rect', {
          x: '4',
          y: '4',
          width: '16',
          height: '16',
          rx: '4',
          fill: theme.border,
          stroke: theme.fill,
          'stroke-width': '1.6',
        }),
        svgEl('circle', { cx: '12', cy: '13', r: '5', fill: theme.fill }),
        svgEl('rect', {
          x: '10.2',
          y: '3',
          width: '3.6',
          height: '8',
          rx: '1',
          fill: theme.core,
        }),
      );
      return svg;
    }
    case BUILDING_TURRET_GATLING: {
      svg.append(
        svgEl('rect', {
          x: '4',
          y: '5',
          width: '16',
          height: '15',
          rx: '3',
          fill: theme.border,
          stroke: theme.fill,
          'stroke-width': '1.5',
        }),
        svgEl('rect', { x: '7.5', y: '2.5', width: '2.5', height: '9', rx: '1', fill: theme.accent }),
        svgEl('rect', { x: '10.8', y: '2', width: '2.4', height: '9.5', rx: '1', fill: theme.core }),
        svgEl('rect', { x: '14', y: '2.5', width: '2.5', height: '9', rx: '1', fill: theme.accent }),
        svgEl('circle', { cx: '12', cy: '14.5', r: '4.2', fill: theme.fill }),
      );
      return svg;
    }
    case BUILDING_TURRET_MORTAR: {
      svg.append(
        svgEl('circle', {
          cx: '12',
          cy: '12',
          r: '9',
          fill: theme.fill,
          stroke: theme.accent,
          'stroke-width': '1.6',
        }),
        svgEl('circle', {
          cx: '12',
          cy: '12',
          r: '4.5',
          fill: theme.border,
          stroke: theme.core,
          'stroke-width': '1.5',
        }),
      );
      return svg;
    }
    case BUILDING_TURRET_LASER: {
      svg.append(
        svgEl('polygon', {
          points: '12,2.5 20.5,19.5 12,16.5 3.5,19.5',
          fill: theme.fill,
          stroke: theme.accent,
          'stroke-width': '1.4',
        }),
        svgEl('line', {
          x1: '12',
          y1: '4.5',
          x2: '12',
          y2: '15',
          stroke: theme.core,
          'stroke-width': '2.2',
          'stroke-linecap': 'round',
        }),
      );
      return svg;
    }
    case BUILDING_TURRET_ARC: {
      svg.append(
        svgEl('circle', {
          cx: '12',
          cy: '12',
          r: '8.5',
          fill: theme.border,
          stroke: theme.fill,
          'stroke-width': '1.6',
        }),
        svgEl('polyline', {
          points: '13.5,4.5 8.5,12 13,12 10.5,19.5',
          fill: 'none',
          stroke: theme.core,
          'stroke-width': '2',
          'stroke-linecap': 'round',
          'stroke-linejoin': 'round',
        }),
      );
      return svg;
    }
    default: {
      svg.append(
        svgEl('rect', {
          x: '4',
          y: '4',
          width: '16',
          height: '16',
          rx: '2',
          fill: '#1e293b',
          stroke: '#475569',
          'stroke-width': '1.4',
        }),
      );
      return svg;
    }
  }
}

/**
 * Authored geometric SVG matching each terrain / resource tile on the canvas.
 */
export function createTileIconSvg(tileId: TileId, sizePx = 18): SVGSVGElement {
  const svg = createIconRoot(sizePx);
  const theme = TILE_THEMES[tileId];

  svg.append(
    svgEl('rect', {
      x: '2',
      y: '2',
      width: '20',
      height: '20',
      rx: '3',
      fill: theme.baseFill,
      stroke: 'rgba(148, 163, 184, 0.35)',
      'stroke-width': '1.2',
    }),
  );

  switch (tileId) {
    case TILE_ORE: {
      svg.append(
        svgEl('polygon', {
          points: '12,4.5 18.5,10 16,18.5 7.5,17.5 5.5,10.5',
          fill: theme.accentFill,
          stroke: theme.highlightFill,
          'stroke-width': '1.4',
        }),
        svgEl('circle', { cx: '11.5', cy: '11', r: '2.4', fill: theme.highlightFill }),
      );
      return svg;
    }
    case TILE_ORE_RICH: {
      svg.append(
        svgEl('polygon', {
          points: '12,3.5 19.5,11.5 12,20 4.5,11.5',
          fill: theme.accentFill,
          stroke: theme.highlightFill,
          'stroke-width': '1.5',
        }),
        svgEl('polygon', {
          points: '12,7 15.5,11.5 12,16 8.5,11.5',
          fill: theme.highlightFill,
        }),
      );
      return svg;
    }
    case TILE_ROUGH: {
      svg.append(
        svgEl('path', {
          d: 'M5 10 Q8.5 7.5 12 10 T19 10',
          fill: 'none',
          stroke: theme.highlightFill,
          'stroke-width': '1.8',
          'stroke-linecap': 'round',
        }),
        svgEl('path', {
          d: 'M5 15.5 Q8.5 13 12 15.5 T19 15.5',
          fill: 'none',
          stroke: theme.accentFill,
          'stroke-width': '1.8',
          'stroke-linecap': 'round',
        }),
      );
      return svg;
    }
    case TILE_CLIFF: {
      svg.append(
        svgEl('rect', { x: '3', y: '3', width: '18', height: '5', rx: '1', fill: theme.accentFill }),
        svgEl('rect', { x: '3', y: '8', width: '18', height: '9', fill: theme.baseFill }),
        svgEl('rect', { x: '3', y: '17', width: '18', height: '4', rx: '1', fill: theme.highlightFill }),
      );
      return svg;
    }
    case TILE_PORTAL: {
      svg.append(
        svgEl('circle', {
          cx: '12',
          cy: '12',
          r: '7.5',
          fill: theme.altFill,
          stroke: theme.accentFill,
          'stroke-width': '1.8',
        }),
        svgEl('circle', {
          cx: '12',
          cy: '12',
          r: '3.2',
          fill: theme.highlightFill,
        }),
      );
      return svg;
    }
    case TILE_OPEN:
    default: {
      svg.append(
        svgEl('rect', {
          x: '6',
          y: '6',
          width: '12',
          height: '12',
          rx: '1.5',
          fill: theme.highlightFill,
          opacity: '0.65',
        }),
      );
      return svg;
    }
  }
}

/**
 * Authored geometric SVG matching each enemy archetype in the unit sprite atlas.
 */
export function createEnemyIconSvg(unitKindId: UnitKindId, sizePx = 18): SVGSVGElement {
  const svg = createIconRoot(sizePx);
  const theme = UNIT_ARCHETYPE_THEMES[unitKindId];

  switch (unitKindId) {
    case UNIT_KIND_SWARMER: {
      svg.append(
        svgEl('polygon', {
          points: '12,3 20,12 12,21 4,12',
          fill: theme.bodyFill,
          stroke: theme.accentFill,
          'stroke-width': '1.5',
        }),
        svgEl('circle', { cx: '12', cy: '12', r: '3', fill: theme.coreFill }),
      );
      return svg;
    }
    case UNIT_KIND_BREAKER: {
      svg.append(
        svgEl('circle', {
          cx: '12',
          cy: '12',
          r: '8.5',
          fill: theme.bodyFill,
          stroke: theme.accentFill,
          'stroke-width': '2',
        }),
        svgEl('rect', { x: '4', y: '8', width: '3.5', height: '8', rx: '1', fill: theme.accentFill }),
        svgEl('rect', { x: '16.5', y: '8', width: '3.5', height: '8', rx: '1', fill: theme.accentFill }),
        svgEl('circle', { cx: '12', cy: '12', r: '3', fill: theme.coreFill }),
      );
      return svg;
    }
    case UNIT_KIND_RUNNER: {
      svg.append(
        svgEl('polygon', {
          points: '12,2.5 20,19.5 12,15 4,19.5',
          fill: theme.bodyFill,
          stroke: theme.accentFill,
          'stroke-width': '1.4',
        }),
        svgEl('circle', { cx: '12', cy: '11.5', r: '2.4', fill: theme.coreFill }),
      );
      return svg;
    }
  }
}

export function createToolIconSvg(tool: 'erase' | 'center' | 'legend', sizePx = 16): SVGSVGElement {
  const svg = createIconRoot(sizePx);
  if (tool === 'erase') {
    svg.append(
      svgEl('line', {
        x1: '6',
        y1: '6',
        x2: '18',
        y2: '18',
        stroke: 'currentColor',
        'stroke-width': '2.2',
        'stroke-linecap': 'round',
      }),
      svgEl('line', {
        x1: '18',
        y1: '6',
        x2: '6',
        y2: '18',
        stroke: 'currentColor',
        'stroke-width': '2.2',
        'stroke-linecap': 'round',
      }),
    );
    return svg;
  }
  if (tool === 'center') {
    svg.append(
      svgEl('circle', {
        cx: '12',
        cy: '12',
        r: '6.5',
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': '1.8',
      }),
      svgEl('circle', { cx: '12', cy: '12', r: '2.2', fill: 'currentColor' }),
      svgEl('line', { x1: '12', y1: '2.5', x2: '12', y2: '5.5', stroke: 'currentColor', 'stroke-width': '1.8', 'stroke-linecap': 'round' }),
      svgEl('line', { x1: '12', y1: '18.5', x2: '12', y2: '21.5', stroke: 'currentColor', 'stroke-width': '1.8', 'stroke-linecap': 'round' }),
      svgEl('line', { x1: '2.5', y1: '12', x2: '5.5', y2: '12', stroke: 'currentColor', 'stroke-width': '1.8', 'stroke-linecap': 'round' }),
      svgEl('line', { x1: '18.5', y1: '12', x2: '21.5', y2: '12', stroke: 'currentColor', 'stroke-width': '1.8', 'stroke-linecap': 'round' }),
    );
    return svg;
  }
  // legend / field guide icon
  svg.append(
    svgEl('rect', {
      x: '3.5',
      y: '4',
      width: '17',
      height: '16',
      rx: '2.5',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.8',
    }),
    svgEl('line', { x1: '7.5', y1: '8.5', x2: '16.5', y2: '8.5', stroke: 'currentColor', 'stroke-width': '1.8', 'stroke-linecap': 'round' }),
    svgEl('line', { x1: '7.5', y1: '12.5', x2: '16.5', y2: '12.5', stroke: 'currentColor', 'stroke-width': '1.8', 'stroke-linecap': 'round' }),
    svgEl('line', { x1: '7.5', y1: '16.5', x2: '13', y2: '16.5', stroke: 'currentColor', 'stroke-width': '1.8', 'stroke-linecap': 'round' }),
  );
  return svg;
}
