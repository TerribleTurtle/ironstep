export {
  countPixelsInBoxCss,
  countPixelsNearCss,
  decodePng,
  findMatchingPoint,
  samplePixel,
} from '../../../../scripts/browser/pngPixels.mjs';

/** Runner cyan diamond (`#22d3ee`) or white core (`#ffffff`). */
export function isRunnerCyan({ r, g, b }) {
  return (b > 170 && g > 155 && r < 150) || (r > 235 && g > 235 && b > 235);
}

/** Non-boss & boss cyber-neon enemy pixels (rose, orange, magenta, lime, crimson). */
export function isEnemyNeon({ r, g, b }) {
  const isRose = r > 175 && g < 120 && b < 145;
  const isOrange = r > 185 && g > 75 && g < 165 && b < 95;
  const isMagenta = r > 165 && b > 165 && g < 145;
  const isLime = g > 145 && r > 75 && r < 195 && b < 110;
  return isRose || isOrange || isMagenta || isLime;
}

/** Dark cyber arena floor (`#0a0f1c`) and grid lines. */
export function isArenaDark({ r, g, b }) {
  return r < 45 && g < 70 && b < 110;
}
