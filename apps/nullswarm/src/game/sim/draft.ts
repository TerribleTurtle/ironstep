import { Prng, deriveSeed } from '@terribleturtles/ironstep/sim';
import {
  DOMAIN_DRAFT,
  DRAFT_CARD_COUNT,
  PASSIVE_METADATA,
  WEAPON_COUNT,
  WEAPON_MAX_LEVEL,
  WEAPON_METADATA,
} from './config.ts';
import type { NullSwarmDraftOfferHud } from './config.ts';

/**
 * Derive the 3 deterministic cyber-mod draft card IDs (`0 .. DRAFT_CARD_COUNT - 1`)
 * for `(masterSeed, teamLevel, playerSlot)` using an isolated `deriveSeed` substream.
 * Combat and loot PRNG consumption never alters upgrade drafts.
 */
export function generateDraftCardIds(
  masterSeed: number,
  teamLevel: number,
  playerSlot: number,
): readonly [number, number, number] {
  const substreamSeed = deriveSeed(
    masterSeed >>> 0,
    DOMAIN_DRAFT,
    teamLevel >>> 0,
    playerSlot >>> 0,
  );
  const rng = new Prng(substreamSeed);

  const first = rng.nextInt(DRAFT_CARD_COUNT);

  let second = rng.nextInt(DRAFT_CARD_COUNT - 1);
  if (second >= first) {
    second += 1;
  }

  let third = rng.nextInt(DRAFT_CARD_COUNT - 2);
  const lo = first < second ? first : second;
  const hi = first < second ? second : first;
  if (third >= lo) {
    third += 1;
  }
  if (third >= hi) {
    third += 1;
  }

  return [first, second, third];
}

/** Build HUD card metadata for the 3 deterministic draft choices of a player slot. */
export function buildDraftOfferHud(
  masterSeed: number,
  draftLevel: number,
  playerSlot: number,
  weaponLevels: readonly number[],
  passiveLevels: readonly number[],
): readonly NullSwarmDraftOfferHud[] {
  const [c1, c2, c3] = generateDraftCardIds(masterSeed, draftLevel, playerSlot);
  const cardIds: readonly [number, number, number] = [c1, c2, c3];
  const offers: NullSwarmDraftOfferHud[] = [];

  for (let i = 0; i < 3; i++) {
    const cardId = cardIds[i] ?? 0;
    const choiceIndex: 1 | 2 | 3 = i === 0 ? 1 : i === 1 ? 2 : 3;
    if (cardId < WEAPON_COUNT) {
      const meta = WEAPON_METADATA[cardId] ?? WEAPON_METADATA[0];
      const cur = weaponLevels[cardId] ?? 0;
      const overclock = cur >= WEAPON_MAX_LEVEL;
      const passiveMeta = PASSIVE_METADATA[meta.evolutionPassiveId] ?? PASSIVE_METADATA[0];
      const hasPassive = (passiveLevels[meta.evolutionPassiveId] ?? 0) > 0;
      const evoHint =
        cur === WEAPON_MAX_LEVEL - 1 && hasPassive
          ? ` · Ready for ${meta.evolutionName} Crate!`
          : ` · Evolves w/ ${passiveMeta.shortName}`;
      offers.push({
        choiceIndex,
        cardId,
        isWeapon: true,
        name: meta.name,
        shortName: meta.shortName,
        currentLevel: cur,
        nextLevel: overclock ? cur : cur + 1,
        overclock,
        summary: overclock
          ? `${meta.shortName} Overclock (+15% dmg) · Crate -> ${meta.evolutionName}`
          : `${meta.summary}${evoHint}`,
      });
    } else {
      const passiveIdx = cardId - WEAPON_COUNT;
      const meta = PASSIVE_METADATA[passiveIdx] ?? PASSIVE_METADATA[0];
      const cur = passiveLevels[passiveIdx] ?? 0;
      offers.push({
        choiceIndex,
        cardId,
        isWeapon: false,
        name: meta.name,
        shortName: meta.shortName,
        currentLevel: cur,
        nextLevel: cur + 1,
        overclock: false,
        summary: meta.summary,
      });
    }
  }

  return offers;
}

/**
 * Pure helper deciding whether the client should auto-pause locally for a pending draft.
 * Classic instant local pause in 1P solo; non-blocking 1/2/3 strip (0 combat freezes) in 2-4P co-op.
 */
export function shouldAutoPauseForDraft(
  playerCount: number,
  isCoopRoomConnected: boolean,
  localPendingDrafts: number,
): boolean {
  return playerCount === 1 && !isCoopRoomConnected && localPendingDrafts > 0;
}
