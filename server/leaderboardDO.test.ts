import {
  createExecutionContext,
  listDurableObjectIds,
  waitOnExecutionContext,
} from 'cloudflare:test';
import { env, exports as workerExports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import workerHandler from './index.ts';
import {
  MATCH_CONFIG,
  MATCH_STATUS_ACTIVE,
  MATCH_STATUS_DEFEAT,
  SIM_VERSION,
  STANDARD_CONFIG,
  computeCompetitiveScore,
  createSwarmSim,
  encodeSwmrReplay,
  resolveChallengeDefinition,
} from '../src/game/sim/archiveEntry.ts';
import {
  BUILDING_WALL,
  UNIT_KIND_SWARMER,
  createPlaceBuildingCmd,
  createSpawnSwarmCmd,
} from '../src/game/sim/config.ts';
import type { SwarmCommand, SwarmSimConfig } from '../src/game/sim/config.ts';
import type {
  LeaderboardSubmitResult,
  LeaderboardView,
} from './leaderboardDO.ts';
import {
  formatUtcActiveChallengeIds,
  freezeSimBundleInR2,
} from './simArchive.ts';
import type { ActiveChallengesPayload } from './simArchive.ts';

const LB_FIXTURES = {
  baseOrigin: 'http://relay.pylonfall.test',
  dailyId: 'daily-2026-12-19',
  weeklyId: 'weekly-2026-W51',
} as const;

function recordCompletedDefeatRun(
  seed: number,
  config: SwarmSimConfig,
  placeProtectiveWall: boolean,
): {
  readonly replayBytes: Uint8Array;
  readonly finalTick: number;
  readonly rootHash: number;
  readonly score: number;
} {
  const sim = createSwarmSim();
  sim.init(seed, config);
  const st = sim.getState();
  const commands: SwarmCommand[] = [];

  if (placeProtectiveWall) {
    // Place defensive walls beside Core Plaza on tick 1 so this player survives longer & scores higher
    let seq = 0;
    const offsets: readonly (readonly [number, number])[] = [
      [3, 0],
      [-3, 0],
      [0, 3],
      [0, -3],
      [3, 1],
      [-3, 1],
      [1, 3],
      [1, -3],
    ];
    for (const [dx, dy] of offsets) {
      commands.push(
        createPlaceBuildingCmd(
          1,
          seq++,
          1,
          st.coreTileX + dx,
          st.coreTileY + dy,
          BUILDING_WALL,
        ),
      );
    }
  }

  for (let tick = 1; tick <= MATCH_CONFIG.durationTicks; tick++) {
    sim.step(tick, tick === 1 ? commands : []);
    if (st.matchStatus !== MATCH_STATUS_ACTIVE) {
      break;
    }
  }

  const rootHash = sim.hash().root;
  const score = computeCompetitiveScore({
    matchStatus: st.matchStatus,
    finalTick: st.tick,
    coreHp: st.coreHp,
    totalKilled: st.totalKilled,
    peakIncomePerSec: st.peakIncomePerSec,
    buildingsDestroyed: st.buildingsDestroyed,
    pylonsLost: st.pylonsLost,
  });

  const replayBytes = encodeSwmrReplay({
    simVersion: SIM_VERSION,
    seed,
    config,
    branchId: 0,
    finalTick: st.tick,
    claimedRootHash: rootHash,
    commands,
  });

  return {
    replayBytes,
    finalTick: st.tick,
    rootHash,
    score,
  };
}

describe('Daily/Weekly LeaderboardDO, competitive verifier & immutable R2 sim archive', () => {
  it('serves deterministic active & explicit Daily/Weekly challenge specs and formats ISO weeks accurately', async () => {
    const ids = formatUtcActiveChallengeIds(Date.UTC(2026, 11, 19, 21, 55, 0));
    expect(ids.dailyId).toBe('daily-2026-12-19');
    expect(ids.weeklyId).toBe('weekly-2026-W51');

    const activeRes = await workerExports.default.fetch(
      new Request(`${LB_FIXTURES.baseOrigin}/api/challenges/active`),
    );
    expect(activeRes.status).toBe(200);
    const activeJson: ActiveChallengesPayload = await activeRes.json();
    expect(activeJson.activeSimVersion).toBe(SIM_VERSION);
    expect(activeJson.daily.config.rulesFlags).toBe(0);
    expect(activeJson.weekly.config.rulesFlags).toBe(0);

    const dailyRes = await workerExports.default.fetch(
      new Request(`${LB_FIXTURES.baseOrigin}/api/challenges/${LB_FIXTURES.dailyId}`),
    );
    expect(dailyRes.status).toBe(200);
    const dailySpec = await dailyRes.json();
    expect(dailySpec).toEqual(resolveChallengeDefinition(LB_FIXTURES.dailyId));

    const invalidRes = await workerExports.default.fetch(
      new Request(`${LB_FIXTURES.baseOrigin}/api/challenges/daily-2026-02-29`),
    );
    expect(invalidRes.status).toBe(400);
  });

  it('serves immutable /sim/v<semver>.js bundles from R2 fallback, enforces write-once freezing, and returns 404 JSON (never SPA HTML) on missing versions', async () => {
    const retiredSource =
      'export const SIM_VERSION = "0.1.0";\nexport function createSwarmSim() { return null; }\n';

    const firstFreeze = await freezeSimBundleInR2(
      env.SIM_ARCHIVE_BUCKET,
      '0.1.0',
      retiredSource,
    );
    expect(firstFreeze.frozen).toBe(true);
    expect(firstFreeze.alreadyExisted).toBe(false);
    expect(firstFreeze.key).toBe('sim/v0.1.0.js');

    // Identical re-freeze is idempotent
    const secondFreeze = await freezeSimBundleInR2(
      env.SIM_ARCHIVE_BUCKET,
      '0.1.0',
      retiredSource,
    );
    expect(secondFreeze.alreadyExisted).toBe(true);

    // Mutated overwrite for an already-frozen SemVer must fail loudly
    await expect(
      freezeSimBundleInR2(
        env.SIM_ARCHIVE_BUCKET,
        '0.1.0',
        `${retiredSource}// tampered`,
      ),
    ).rejects.toThrow(/frozen immutable/i);

    const getRes = await workerExports.default.fetch(
      new Request(`${LB_FIXTURES.baseOrigin}/sim/v0.1.0.js`),
    );
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get('Content-Type')).toBe(
      'application/javascript; charset=utf-8',
    );
    expect(getRes.headers.get('Cache-Control')).toBe(
      'public, max-age=31536000, immutable',
    );
    expect(getRes.headers.get('X-Sim-Version')).toBe('0.1.0');
    const etag = getRes.headers.get('ETag');
    expect(etag).not.toBeNull();
    expect(await getRes.text()).toBe(retiredSource);

    // HEAD and conditional If-None-Match 304 responses share headers without leaking body streams
    const headRes = await workerExports.default.fetch(
      new Request(`${LB_FIXTURES.baseOrigin}/sim/v0.1.0.js`, { method: 'HEAD' }),
    );
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get('ETag')).toBe(etag);
    expect(headRes.headers.get('X-Sim-Source')).toBe('r2');
    expect(await headRes.text()).toBe('');

    const get304Res = await workerExports.default.fetch(
      new Request(`${LB_FIXTURES.baseOrigin}/sim/v0.1.0.js`, {
        headers: { 'If-None-Match': etag ?? '*' },
      }),
    );
    expect(get304Res.status).toBe(304);
    expect(await get304Res.text()).toBe('');

    const head304Res = await workerExports.default.fetch(
      new Request(`${LB_FIXTURES.baseOrigin}/sim/v0.1.0.js`, {
        method: 'HEAD',
        headers: { 'If-None-Match': etag ?? '*' },
      }),
    );
    expect(head304Res.status).toBe(304);

    // Missing archived version returns 404 JSON, never SPA index.html
    const missingRes = await workerExports.default.fetch(
      new Request(`${LB_FIXTURES.baseOrigin}/sim/v9.9.9.js`),
    );
    expect(missingRes.status).toBe(404);
    expect(missingRes.headers.get('Content-Type')).toContain('application/json');

    // Malformed / traversal path returns 400
    const badPathRes = await workerExports.default.fetch(
      new Request(`${LB_FIXTURES.baseOrigin}/sim/vnot-a-semver.js`),
    );
    expect(badPathRes.status).toBe(400);
  });

  it('verifies competitive SWMR uploads, ranks players deterministically, preserves best scores, archives replays in R2, and rejects cheated submissions', async () => {
    const daily = resolveChallengeDefinition(LB_FIXTURES.dailyId);
    const runLow = recordCompletedDefeatRun(daily.seed, daily.config, false);
    const runHigh = recordCompletedDefeatRun(daily.seed, daily.config, true);
    expect(runHigh.score).toBeGreaterThan(runLow.score);

    // 1. Player Alice submits initial lower-scoring run
    const aliceLowBody = new Uint8Array(runLow.replayBytes);
    const aliceRes1 = await workerExports.default.fetch(
      new Request(
        `${LB_FIXTURES.baseOrigin}/api/leaderboards/${LB_FIXTURES.dailyId}/submit`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/octet-stream',
            'X-Player-Uid': 'player_alice_01',
            'X-Player-Name': 'Alice',
            'X-Claimed-Score': String(runLow.score),
          },
          body: aliceLowBody,
        },
      ),
    );
    expect(aliceRes1.status).toBe(200);
    const aliceJson1: LeaderboardSubmitResult = await aliceRes1.json();
    expect(aliceJson1.verified).toBe(true);
    if (aliceJson1.verified) {
      expect(aliceJson1.improved).toBe(true);
      expect(aliceJson1.rank).toBe(1);
      expect(aliceJson1.entry.score).toBe(runLow.score);
      expect(aliceJson1.entry.matchStatus).toBe(MATCH_STATUS_DEFEAT);
    }

    // 2. Player Bob submits higher-scoring run -> takes Rank #1!
    const bobHighBody = new Uint8Array(runHigh.replayBytes);
    const bobRes = await workerExports.default.fetch(
      new Request(
        `${LB_FIXTURES.baseOrigin}/api/leaderboards/${LB_FIXTURES.dailyId}/submit`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/octet-stream',
            'X-Player-Uid': 'player_bob_02',
            'X-Player-Name': 'Bob',
          },
          body: bobHighBody,
        },
      ),
    );
    expect(bobRes.status).toBe(200);
    const bobJson: LeaderboardSubmitResult = await bobRes.json();
    expect(bobJson.verified).toBe(true);
    if (bobJson.verified) {
      expect(bobJson.rank).toBe(1);
      expect(bobJson.entry.score).toBe(runHigh.score);
    }

    // 3. Bob re-submits a worse score -> verified=true, improved=false, best score preserved!
    const bobWorseRes = await workerExports.default.fetch(
      new Request(
        `${LB_FIXTURES.baseOrigin}/api/leaderboards/${LB_FIXTURES.dailyId}/submit`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/octet-stream',
            'X-Player-Uid': 'player_bob_02',
            'X-Player-Name': 'Bob',
          },
          body: new Uint8Array(runLow.replayBytes),
        },
      ),
    );
    expect(bobWorseRes.status).toBe(200);
    const bobWorseJson: LeaderboardSubmitResult = await bobWorseRes.json();
    expect(bobWorseJson.verified).toBe(true);
    if (bobWorseJson.verified) {
      expect(bobWorseJson.improved).toBe(false);
      expect(bobWorseJson.entry.score).toBe(runHigh.score);
    }

    // Confirm R2 archived Bob's winning .swmr blob at its content-addressed replayR2Key
    expect(bobJson.verified).toBe(true);
    const bobWinningKey = bobJson.verified ? bobJson.entry.replayR2Key : '';
    expect(bobWinningKey).toContain(`replays/${LB_FIXTURES.dailyId}/player_bob_02-`);
    const archivedBobReplay = await env.SIM_ARCHIVE_BUCKET.get(bobWinningKey);
    expect(archivedBobReplay).not.toBeNull();
    if (archivedBobReplay !== null) {
      const archivedBytes = new Uint8Array(await archivedBobReplay.arrayBuffer());
      expect(archivedBytes).toEqual(runHigh.replayBytes);
    }

    // 3b. Concurrent high + low submissions for the same playerUid across R2 await gate
    //     must never clobber the higher score or split-brain replay_r2_key!
    const [raceResA, raceResB] = await Promise.all([
      workerExports.default.fetch(
        new Request(
          `${LB_FIXTURES.baseOrigin}/api/leaderboards/${LB_FIXTURES.dailyId}/submit`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/octet-stream',
              'X-Player-Uid': 'player_cara_03',
              'X-Player-Name': 'Cara',
            },
            body: new Uint8Array(runHigh.replayBytes),
          },
        ),
      ),
      workerExports.default.fetch(
        new Request(
          `${LB_FIXTURES.baseOrigin}/api/leaderboards/${LB_FIXTURES.dailyId}/submit`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/octet-stream',
              'X-Player-Uid': 'player_cara_03',
              'X-Player-Name': 'Cara',
            },
            body: new Uint8Array(runLow.replayBytes),
          },
        ),
      ),
    ]);
    expect(raceResA.status).toBe(200);
    expect(raceResB.status).toBe(200);
    const raceJsonB: LeaderboardSubmitResult = await raceResB.json();
    expect(raceJsonB.verified).toBe(true);
    if (raceJsonB.verified) {
      expect(raceJsonB.entry.score).toBe(runHigh.score);
      const caraStoredObj = await env.SIM_ARCHIVE_BUCKET.get(
        raceJsonB.entry.replayR2Key,
      );
      expect(caraStoredObj).not.toBeNull();
      if (caraStoredObj !== null) {
        expect(new Uint8Array(await caraStoredObj.arrayBuffer())).toEqual(
          runHigh.replayBytes,
        );
      }
    }

    // 4. Reject sandbox debug-command replay with 422 Unprocessable Entity
    const cheatedReplay = encodeSwmrReplay({
      seed: daily.seed,
      config: STANDARD_CONFIG,
      finalTick: 100,
      claimedRootHash: 0xdeadbeef,
      commands: [createSpawnSwarmCmd(5, 0, 1, 20, -1, -1, UNIT_KIND_SWARMER)],
    });
    const cheatRes = await workerExports.default.fetch(
      new Request(
        `${LB_FIXTURES.baseOrigin}/api/leaderboards/${LB_FIXTURES.dailyId}/submit`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/octet-stream',
            'X-Player-Uid': 'player_mallory_99',
            'X-Player-Name': 'Mallory',
          },
          body: new Uint8Array(cheatedReplay),
        },
      ),
    );
    expect(cheatRes.status).toBe(422);
    const cheatJson: LeaderboardSubmitResult = await cheatRes.json();
    expect(cheatJson.verified).toBe(false);
    if (!cheatJson.verified) {
      expect(cheatJson.reason).toBe('non_competitive_rules');
    }

    // 5. Reject oversized (>256 KB) replay upload with 413 Payload Too Large
    const oversized = new Uint8Array(260 * 1024);
    const oversizedRes = await workerExports.default.fetch(
      new Request(
        `${LB_FIXTURES.baseOrigin}/api/leaderboards/${LB_FIXTURES.dailyId}/submit`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/octet-stream',
            'X-Player-Uid': 'player_mallory_99',
            'X-Player-Name': 'Mallory',
          },
          body: oversized,
        },
      ),
    );
    expect(oversizedRes.status).toBe(413);

    // 6. Query GET /api/leaderboards/:challengeId -> Bob & Cara tied on score (ordered by submitted_at/uid), Alice #3, Mallory absent
    const boardRes = await workerExports.default.fetch(
      new Request(
        `${LB_FIXTURES.baseOrigin}/api/leaderboards/${LB_FIXTURES.dailyId}`,
      ),
    );
    expect(boardRes.status).toBe(200);
    const board: LeaderboardView = await boardRes.json();
    expect(board.totalEntries).toBe(3);
    expect(board.entries.map((e) => e.playerUid)).toEqual([
      'player_bob_02',
      'player_cara_03',
      'player_alice_01',
    ]);
    expect(board.entries[0]?.rank).toBe(1);
    expect(board.entries[1]?.rank).toBe(2);
    expect(board.entries[2]?.rank).toBe(3);
  });

  it('parks /api/challenges/* and /api/leaderboards/* with 404 no-store JSON (0 DO wakes, 0 R2 writes) when ENABLE_LEADERBOARDS is false and sets X-Robots-Tag + nosniff on Worker HTTP responses', async () => {
    expect(env.ENABLE_LEADERBOARDS).toBe(true);

    const activeWhenEnabled = await workerExports.default.fetch(
      new Request(`${LB_FIXTURES.baseOrigin}/api/challenges/active`),
    );
    expect(activeWhenEnabled.status).toBe(200);
    expect(activeWhenEnabled.headers.get('X-Robots-Tag')).toBe(
      'noindex, nofollow, noarchive',
    );
    expect(activeWhenEnabled.headers.get('X-Content-Type-Options')).toBe(
      'nosniff',
    );

    const missingSimRes = await workerExports.default.fetch(
      new Request(`${LB_FIXTURES.baseOrigin}/sim/v9.9.9.js`),
    );
    expect(missingSimRes.status).toBe(404);
    expect(missingSimRes.headers.get('X-Robots-Tag')).toBe(
      'noindex, nofollow, noarchive',
    );
    expect(missingSimRes.headers.get('X-Content-Type-Options')).toBe('nosniff');

    const parkedChallengeId = 'daily-2026-12-20';
    const parkedEnv: Env = {
      ...env,
      ENABLE_LEADERBOARDS: false,
    };
    const beforeLbIds = new Set(
      (await listDurableObjectIds(env.LEADERBOARD_DO)).map((id) =>
        id.toString(),
      ),
    );

    const parkedRequests: readonly Request[] = [
      new Request(`${LB_FIXTURES.baseOrigin}/api/challenges`),
      new Request(`${LB_FIXTURES.baseOrigin}/api/challenges/active`),
      new Request(
        `${LB_FIXTURES.baseOrigin}/api/challenges/${parkedChallengeId}`,
      ),
      new Request(`${LB_FIXTURES.baseOrigin}/api/leaderboards`),
      new Request(
        `${LB_FIXTURES.baseOrigin}/api/leaderboards/${parkedChallengeId}`,
      ),
      new Request(
        `${LB_FIXTURES.baseOrigin}/api/leaderboards/${parkedChallengeId}/submit`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/octet-stream',
            'X-Player-Uid': 'player_parked_01',
          },
          body: new Uint8Array([1, 2, 3, 4]),
        },
      ),
      new Request(`${LB_FIXTURES.baseOrigin}/api/leaderboards/invalid-id`),
    ];

    for (const req of parkedRequests) {
      const ctx = createExecutionContext();
      const res = await workerHandler.fetch(req, parkedEnv, ctx);
      await waitOnExecutionContext(ctx);
      expect(res.status).toBe(404);
      expect(res.headers.get('Content-Type')).toContain('application/json');
      expect(res.headers.get('Cache-Control')).toBe('no-store');
      expect(res.headers.get('X-Robots-Tag')).toBe(
        'noindex, nofollow, noarchive',
      );
      expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
      expect(await res.json()).toEqual({ error: 'Not Found' });
    }

    const newlyWokenLbIds = (await listDurableObjectIds(env.LEADERBOARD_DO))
      .map((id) => id.toString())
      .filter((id) => !beforeLbIds.has(id));
    expect(newlyWokenLbIds).toEqual([]);

    const parkedR2List = await env.SIM_ARCHIVE_BUCKET.list({
      prefix: `replays/${parkedChallengeId}/`,
    });
    expect(parkedR2List.objects).toEqual([]);
  });
});
