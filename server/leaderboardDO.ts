import { DurableObject } from 'cloudflare:workers';
import {
  MATCH_STATUS_DEFEAT,
  MATCH_STATUS_VICTORY,
  isValidChallengeId,
  resolveChallengeDefinition,
  verifyCompetitiveReplay,
} from '../src/game/sim/archiveEntry.ts';
import type {
  ChallengeDefinition,
  CompetitiveVerifyFailureCode,
  MatchStatus,
} from '../src/game/sim/archiveEntry.ts';
import { resolveWorkerSimBundle } from './simArchive.ts';

const PLAYER_UID_RE = /^[A-Za-z0-9_-]{3,64}$/;
const MAX_DISPLAY_NAME_LEN = 32 as const;
const DEFAULT_LEADERBOARD_LIMIT = 50 as const;
const MAX_LEADERBOARD_LIMIT = 100 as const;

export interface LeaderboardEntryRecord {
  readonly rank: number;
  readonly playerUid: string;
  readonly displayName: string;
  readonly score: number;
  readonly matchStatus: MatchStatus;
  readonly finalTick: number;
  readonly coreHp: number;
  readonly totalKilled: number;
  readonly peakIncomePerSec: number;
  readonly buildingsDestroyed: number;
  readonly pylonsLost: number;
  readonly rootHash: number;
  readonly simVersion: string;
  readonly replayByteLength: number;
  readonly replayR2Key: string;
  readonly submittedAt: number;
}

export interface LeaderboardView {
  readonly challenge: ChallengeDefinition;
  readonly totalEntries: number;
  readonly entries: readonly LeaderboardEntryRecord[];
}

export interface LeaderboardSubmissionInput {
  readonly playerUid: string;
  readonly displayName: string;
  readonly replayBytes: Uint8Array;
  readonly claimedScore?: number;
  readonly submittedAtMs?: number;
}

export type LeaderboardSubmitResult =
  | {
      readonly verified: true;
      readonly improved: boolean;
      readonly rank: number;
      readonly entry: LeaderboardEntryRecord;
    }
  | {
      readonly verified: false;
      readonly reason: CompetitiveVerifyFailureCode | 'invalid_player_identity';
      readonly message: string;
    };

type LeaderboardSqlRow = {
  player_uid: string;
  display_name: string;
  score: number;
  match_status: number;
  final_tick: number;
  core_hp: number;
  total_killed: number;
  peak_income_per_sec: number;
  buildings_destroyed: number;
  pylons_lost: number;
  root_hash: number;
  sim_version: string;
  replay_bytes: number;
  replay_r2_key: string;
  submitted_at: number;
};

type CountSqlRow = {
  cnt: number;
};

function sanitizeDisplayName(raw: string): string | null {
  let stripped = '';
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) {
      stripped += raw[i] ?? '';
    }
  }
  const cleaned = stripped.trim();
  if (cleaned.length === 0 || cleaned.length > MAX_DISPLAY_NAME_LEN) {
    return null;
  }
  return cleaned;
}

function decodeStoredOutcome(raw: number): MatchStatus {
  return raw === MATCH_STATUS_VICTORY ? MATCH_STATUS_VICTORY : MATCH_STATUS_DEFEAT;
}

function mapRowToEntry(row: LeaderboardSqlRow, rank: number): LeaderboardEntryRecord {
  return {
    rank,
    playerUid: row.player_uid,
    displayName: row.display_name,
    score: row.score,
    matchStatus: decodeStoredOutcome(row.match_status),
    finalTick: row.final_tick >>> 0,
    coreHp: row.core_hp,
    totalKilled: row.total_killed >>> 0,
    peakIncomePerSec: row.peak_income_per_sec,
    buildingsDestroyed: row.buildings_destroyed >>> 0,
    pylonsLost: row.pylons_lost >>> 0,
    rootHash: row.root_hash >>> 0,
    simVersion: row.sim_version,
    replayByteLength: row.replay_bytes >>> 0,
    replayR2Key: row.replay_r2_key,
    submittedAt: row.submitted_at,
  };
}

/**
 * Per-challenge SQLite Durable Object (`getByName(challengeId)`) verifying and ranking
 * Daily & Weekly competitive `SWMR` replay submissions with zero active timers (`0 GB-s` idle).
 */
export class LeaderboardDO extends DurableObject<Env> {
  public constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.blockConcurrencyWhile(async () => {
      this.initSchemaSync();
    });
  }

  private initSchemaSync(): void {
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS leaderboard_entries (
        player_uid TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        score INTEGER NOT NULL,
        match_status INTEGER NOT NULL,
        final_tick INTEGER NOT NULL,
        core_hp INTEGER NOT NULL,
        total_killed INTEGER NOT NULL,
        peak_income_per_sec INTEGER NOT NULL,
        buildings_destroyed INTEGER NOT NULL,
        pylons_lost INTEGER NOT NULL,
        root_hash INTEGER NOT NULL,
        sim_version TEXT NOT NULL,
        replay_bytes INTEGER NOT NULL,
        replay_r2_key TEXT NOT NULL,
        submitted_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_leaderboard_rank
        ON leaderboard_entries (
          score DESC,
          final_tick ASC,
          submitted_at ASC,
          player_uid ASC
        );
    `);
  }

  public async submitReplay(
    challengeId: string,
    input: LeaderboardSubmissionInput,
  ): Promise<LeaderboardSubmitResult> {
    if (!isValidChallengeId(challengeId)) {
      throw new RangeError(`Invalid challengeId: "${challengeId}"`);
    }
    if (!PLAYER_UID_RE.test(input.playerUid)) {
      return {
        verified: false,
        reason: 'invalid_player_identity',
        message: 'Invalid playerUid (expected 3..64 [A-Za-z0-9_-] characters)',
      };
    }
    const displayName = sanitizeDisplayName(input.displayName);
    if (displayName === null) {
      return {
        verified: false,
        reason: 'invalid_player_identity',
        message: `Invalid displayName (expected 1..${MAX_DISPLAY_NAME_LEN} printable characters)`,
      };
    }

    const challenge = resolveChallengeDefinition(challengeId);
    const verdict = await verifyCompetitiveReplay(input.replayBytes, {
      challenge,
      ...(input.claimedScore !== undefined
        ? { claimedScore: input.claimedScore }
        : {}),
      resolveSimBundle: resolveWorkerSimBundle,
    });

    if (!verdict.verified) {
      return verdict;
    }

    const submittedAt = input.submittedAtMs ?? Date.now();
    const summary = verdict.summary;
    const finalTickU32 = summary.finalTick >>> 0;
    const rootHashU32 = summary.actualHashes.root >>> 0;
    const rootHashHex = rootHashU32.toString(16).padStart(8, '0');
    const replayR2Key = `replays/${challengeId}/${input.playerUid}-${verdict.score}-t${finalTickU32}-${rootHashHex}.swmr`;

    const preCheck = this.ctx.storage.sql
      .exec<LeaderboardSqlRow>(
        'SELECT * FROM leaderboard_entries WHERE player_uid = ?',
        input.playerUid,
      )
      .toArray()[0];

    const couldImprove =
      preCheck === undefined ||
      verdict.score > preCheck.score ||
      (verdict.score === preCheck.score && finalTickU32 < (preCheck.final_tick >>> 0));

    if (couldImprove) {
      if ('SIM_ARCHIVE_BUCKET' in this.env && this.env.SIM_ARCHIVE_BUCKET !== undefined) {
        await this.env.SIM_ARCHIVE_BUCKET.put(replayR2Key, input.replayBytes, {
          httpMetadata: {
            contentType: 'application/octet-stream',
          },
          customMetadata: {
            challengeId,
            playerUid: input.playerUid,
            simVersion: summary.simVersion,
            score: String(verdict.score),
            rootHash: rootHashHex,
          },
        });
      }
    }

    // Re-evaluate inside synchronous transactionSync after awaiting external R2 I/O
    // (which opens the Durable Object input gate) and guard ON CONFLICT with monotonic WHERE.
    const committedImprovement = this.ctx.storage.transactionSync(() => {
      if (!couldImprove) {
        return false;
      }
      const current = this.ctx.storage.sql
        .exec<LeaderboardSqlRow>(
          'SELECT * FROM leaderboard_entries WHERE player_uid = ?',
          input.playerUid,
        )
        .toArray()[0];
      const stillBetter =
        current === undefined ||
        verdict.score > current.score ||
        (verdict.score === current.score && finalTickU32 < (current.final_tick >>> 0));
      if (!stillBetter) {
        return false;
      }

      this.ctx.storage.sql.exec(
        `INSERT INTO leaderboard_entries (
           player_uid, display_name, score, match_status, final_tick,
           core_hp, total_killed, peak_income_per_sec, buildings_destroyed,
           pylons_lost, root_hash, sim_version, replay_bytes, replay_r2_key, submitted_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(player_uid) DO UPDATE SET
           display_name = excluded.display_name,
           score = excluded.score,
           match_status = excluded.match_status,
           final_tick = excluded.final_tick,
           core_hp = excluded.core_hp,
           total_killed = excluded.total_killed,
           peak_income_per_sec = excluded.peak_income_per_sec,
           buildings_destroyed = excluded.buildings_destroyed,
           pylons_lost = excluded.pylons_lost,
           root_hash = excluded.root_hash,
           sim_version = excluded.sim_version,
           replay_bytes = excluded.replay_bytes,
           replay_r2_key = excluded.replay_r2_key,
           submitted_at = excluded.submitted_at
         WHERE excluded.score > leaderboard_entries.score
            OR (
              excluded.score = leaderboard_entries.score
              AND excluded.final_tick < leaderboard_entries.final_tick
            )`,
        input.playerUid,
        displayName,
        verdict.score,
        summary.matchStatus,
        finalTickU32,
        summary.coreHp,
        summary.totalKilled >>> 0,
        summary.peakIncomePerSec,
        summary.buildingsDestroyed >>> 0,
        summary.pylonsLost >>> 0,
        rootHashU32,
        summary.simVersion,
        input.replayBytes.byteLength,
        replayR2Key,
        submittedAt,
      );
      return true;
    });

    const storedRow = this.ctx.storage.sql
      .exec<LeaderboardSqlRow>(
        'SELECT * FROM leaderboard_entries WHERE player_uid = ?',
        input.playerUid,
      )
      .toArray()[0];

    if (storedRow === undefined) {
      throw new Error('LeaderboardDO failed to read persisted leaderboard entry');
    }

    const rank = this.computeRankSync(storedRow);
    return {
      verified: true,
      improved: committedImprovement,
      rank,
      entry: mapRowToEntry(storedRow, rank),
    };
  }

  public async getLeaderboard(
    challengeId: string,
    rawLimit: number = DEFAULT_LEADERBOARD_LIMIT,
  ): Promise<LeaderboardView> {
    const challenge = resolveChallengeDefinition(challengeId);
    const limit = Math.max(
      1,
      Math.min(MAX_LEADERBOARD_LIMIT, Math.trunc(rawLimit) || DEFAULT_LEADERBOARD_LIMIT),
    );

    const totalRow = this.ctx.storage.sql
      .exec<CountSqlRow>('SELECT COUNT(*) AS cnt FROM leaderboard_entries')
      .toArray()[0];
    const rows = this.ctx.storage.sql
      .exec<LeaderboardSqlRow>(
        `SELECT * FROM leaderboard_entries
         ORDER BY score DESC, final_tick ASC, submitted_at ASC, player_uid ASC
         LIMIT ?`,
        limit,
      )
      .toArray();

    return {
      challenge,
      totalEntries: totalRow?.cnt ?? 0,
      entries: rows.map((row, idx) => mapRowToEntry(row, idx + 1)),
    };
  }

  private computeRankSync(row: LeaderboardSqlRow): number {
    const ahead = this.ctx.storage.sql
      .exec<CountSqlRow>(
        `SELECT COUNT(*) AS cnt
         FROM leaderboard_entries
         WHERE score > ?
            OR (score = ? AND final_tick < ?)
            OR (score = ? AND final_tick = ? AND submitted_at < ?)
            OR (score = ? AND final_tick = ? AND submitted_at = ? AND player_uid < ?)`,
        row.score,
        row.score,
        row.final_tick,
        row.score,
        row.final_tick,
        row.submitted_at,
        row.score,
        row.final_tick,
        row.submitted_at,
        row.player_uid,
      )
      .toArray()[0];
    return (ahead?.cnt ?? 0) + 1;
  }
}
