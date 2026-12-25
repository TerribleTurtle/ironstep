import { runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_IP_HASH_SALT_PREFIX,
  parseSocketAttachment,
} from '../room/roomHelpers.ts';
import {
  ensureRoomMetaLobbyColumnsSync,
  ensureRoomSchema,
  readRoomDesyncSync,
  upsertRoomDesyncSync,
} from '../room/roomSchema.ts';
import { createCloudflareSqlPort } from './cloudflareSqlPort.ts';
import { hashClientIp } from './index.ts';

const CUSTOM_LABELS = ['alpha', 'beta', 'gamma', 'delta', 'omega'] as const;

describe('@terribleturtles/ironstep/cloudflare generic SQLite schema & helpers', () => {
  it('migrates legacy single-row room_desync tables in place without losing active desync diagnostics', async () => {
    const stub = env.ROOM_DO.getByName('engine-schema-migration-test');

    await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      const sqlPort = createCloudflareSqlPort(sql);

      // Simulate a pre-Wave-2 hibernated DO table with legacy game-specific column names
      sql.exec(`
        CREATE TABLE room_desync (
          id INTEGER PRIMARY KEY CHECK(id = 1),
          branch_id INTEGER NOT NULL,
          tick INTEGER NOT NULL,
          slot_a INTEGER NOT NULL,
          slot_b INTEGER NOT NULL,
          subsystem TEXT NOT NULL,
          units_a INTEGER NOT NULL,
          buildings_a INTEGER NOT NULL,
          economy_a INTEGER NOT NULL,
          rng_a INTEGER NOT NULL,
          flow_a INTEGER NOT NULL,
          root_a INTEGER NOT NULL,
          units_b INTEGER NOT NULL,
          buildings_b INTEGER NOT NULL,
          economy_b INTEGER NOT NULL,
          rng_b INTEGER NOT NULL,
          flow_b INTEGER NOT NULL,
          root_b INTEGER NOT NULL
        );
      `);
      sql.exec(
        `INSERT INTO room_desync (
           id, branch_id, tick, slot_a, slot_b, subsystem,
           units_a, buildings_a, economy_a, rng_a, flow_a, root_a,
           units_b, buildings_b, economy_b, rng_b, flow_b, root_b
         ) VALUES (1, 3, 180, 1, 2, 'gamma', 10, 20, 30, 40, 50, 60, 10, 20, 99, 40, 50, 77)`,
      );

      const migrated = readRoomDesyncSync(sqlPort, 3, CUSTOM_LABELS);
      expect(migrated).toEqual({
        branchId: 3,
        tick: 180,
        slotA: 1,
        slotB: 2,
        subsystem: 'gamma',
        hashesA: { root: 60, slots: [10, 20, 30, 40, 50] },
        hashesB: { root: 77, slots: [10, 20, 99, 40, 50] },
      });

      // Subsequent ensureRoomSchema + upsertRoomDesyncSync run cleanly on canonical slot0_a..slot4_b columns
      ensureRoomSchema(sqlPort);
      upsertRoomDesyncSync(sqlPort, {
        branchId: 4,
        tick: 240,
        slotA: 2,
        slotB: 3,
        subsystem: 'omega',
        hashesA: { root: 111, slots: [1, 2, 3, 4, 5] },
        hashesB: { root: 222, slots: [1, 2, 3, 4, 9] },
      });
      expect(readRoomDesyncSync(sqlPort, 4, CUSTOM_LABELS)?.subsystem).toBe('omega');
    });
  });

  it('parameterizes IP-hash salt prefixes and custom maxPlayers socket attachment bounds', async () => {
    const defaultHash = await hashClientIp('203.0.113.42');
    const explicitDefaultHash = await hashClientIp(
      '203.0.113.42',
      DEFAULT_IP_HASH_SALT_PREFIX,
    );
    const appScopedHash = await hashClientIp('203.0.113.42', 'arena-ip:');

    expect(defaultHash).toBe(explicitDefaultHash);
    expect(appScopedHash).not.toBe(defaultHash);

    expect(
      parseSocketAttachment({ slot: 4, playerUid: 'u4', role: 'guest' }, 4),
    ).toEqual({ slot: 4, playerUid: 'u4', role: 'guest' });
    expect(
      parseSocketAttachment({ slot: 5, playerUid: 'u5', role: 'guest' }, 4),
    ).toBeNull();
  });

  it('migrates pre-existing room_meta tables in place to include waiting-room columns', async () => {
    const stub = env.ROOM_DO.getByName('engine-schema-lobby-migration-test');

    await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      const sqlPort = createCloudflareSqlPort(sql);
      sql.exec(`
        CREATE TABLE room_meta (
          id INTEGER PRIMARY KEY CHECK(id = 1),
          sim_version TEXT NOT NULL,
          seed INTEGER NOT NULL,
          config_blob BLOB NOT NULL,
          branch_id INTEGER NOT NULL,
          current_tick INTEGER NOT NULL,
          paused INTEGER NOT NULL,
          paused_by_slot INTEGER NOT NULL DEFAULT 0,
          match_status INTEGER NOT NULL DEFAULT 0,
          sandbox_continue INTEGER NOT NULL DEFAULT 0,
          pending_commands_blob BLOB DEFAULT NULL
        );
      `);
      sql.exec(
        `INSERT INTO room_meta (
           id, sim_version, seed, config_blob, branch_id, current_tick, paused
         ) VALUES (1, '0.4.0', 999, X'0102', 2, 120, 1)`,
      );

      ensureRoomMetaLobbyColumnsSync(sqlPort);
      // Idempotent second call
      ensureRoomMetaLobbyColumnsSync(sqlPort);

      const row = sql
        .exec<{
          in_lobby: number;
          lobby_ready_mask: number;
          lobby_launch_at_ms: number;
          tick_dirty: number;
          current_tick: number;
        }>(
          'SELECT in_lobby, lobby_ready_mask, lobby_launch_at_ms, tick_dirty, current_tick FROM room_meta WHERE id = 1',
        )
        .one();
      expect(row).toEqual({
        in_lobby: 0,
        lobby_ready_mask: 0,
        lobby_launch_at_ms: 0,
        tick_dirty: 0,
        current_tick: 120,
      });
    });
  });

  it('commits QuotaDO.lastPrunedUtcDay only after transactionSync succeeds so rolled-back prunes retry on the next write', async () => {
    const quotaStub = env.QUOTA_DO.getByName('engine-quota-prune-rollback-test');
    const nowMs = Date.UTC(2026, 11, 25, 12, 0, 0);

    await runInDurableObject(quotaStub, async (instance, state) => {
      const sql = state.storage.sql;
      sql.exec('DROP TABLE ip_daily_creates');
      sql.exec(`
        CREATE TABLE ip_daily_creates (
          utc_day TEXT NOT NULL,
          ip_hash TEXT NOT NULL,
          rooms_created INTEGER NOT NULL DEFAULT 0 CHECK(rooms_created < 2),
          PRIMARY KEY (utc_day, ip_hash)
        );
      `);
      sql.exec(
        `INSERT INTO quota_daily (utc_day, direct_requests, ws_messages, rooms_created)
         VALUES ('2026-12-20', 5, 0, 1)`,
      );
      sql.exec(
        `INSERT INTO ip_daily_creates (utc_day, ip_hash, rooms_created)
         VALUES ('2026-12-25', 'boom-ip', 1)`,
      );

      // 'boom-ip' hits CHECK(rooms_created < 2) AFTER prune deletes '2026-12-20' inside transactionSync
      await expect(
        instance.recordRoomCreated('boom-ip', nowMs),
      ).rejects.toThrow();

      // Expired row survived the rolled-back transaction
      const afterAbort = sql
        .exec<{ utc_day: string }>('SELECT utc_day FROM quota_daily ORDER BY utc_day ASC')
        .toArray()
        .map((r) => r.utc_day);
      expect(afterAbort).toEqual(['2026-12-20']);

      // Next write for 'clean-ip' on the SAME utcDay must still prune '2026-12-20'!
      await instance.recordRoomCreated('clean-ip', nowMs);

      const afterRetry = sql
        .exec<{ utc_day: string }>('SELECT utc_day FROM quota_daily ORDER BY utc_day ASC')
        .toArray()
        .map((r) => r.utc_day);
      expect(afterRetry).toEqual(['2026-12-25']);
    });
  });
});
