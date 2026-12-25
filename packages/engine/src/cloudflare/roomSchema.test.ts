import { runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { parseSocketAttachment } from '../room/roomHelpers.ts';
import {
  ensureRoomMetaLobbyColumnsSync,
  ensureRoomSchema,
  readRoomDesyncSync,
  upsertRoomDesyncSync,
} from '../room/roomSchema.ts';
import { createCloudflareSqlPort } from './cloudflareSqlPort.ts';
import {
  DEFAULT_IP_HASH_SALT_PREFIX,
  hashClientIp,
} from './index.ts';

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
          current_tick: number;
        }>(
          'SELECT in_lobby, lobby_ready_mask, lobby_launch_at_ms, current_tick FROM room_meta WHERE id = 1',
        )
        .one();
      expect(row).toEqual({
        in_lobby: 0,
        lobby_ready_mask: 0,
        lobby_launch_at_ms: 0,
        current_tick: 120,
      });
    });
  });
});
