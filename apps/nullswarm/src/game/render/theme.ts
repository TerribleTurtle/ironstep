export const TILE_PX = 28 as const;
export const OFF_SCREEN_COORD = -9999 as const;

export const NULLSWARM_THEME = {
  bgHex: 0x07090f,
  arenaFillHex: 0x0b101d,
  gridMinorHex: 0x132038,
  gridMajorHex: 0x1d3557,
  arenaBorderHex: 0x22d3ee,
  runnerColors: [0x22d3ee, 0xa855f7, 0x34d399, 0xfbbf24] as const,
  runnerDeadHex: 0x475569,
  runnerDashHex: 0xe0f2fe,
  rebootShieldHex: 0x38bdf8,
  enemyMiteHex: 0xf43f5e,
  enemyMiteCoreHex: 0xfda4af,
  pulseShardHex: 0x67e8f9,
  empWaveHex: 0x38bdf8,
  hpBackHex: 0x1e293b,
  hpFillHex: 0x22c55e,
  hpLowHex: 0xef4444,
} as const;
