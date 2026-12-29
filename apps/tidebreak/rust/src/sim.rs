use ironstep_wasm_core::hash::{
    FNV1A_OFFSET_BASIS, StateDigest, fnv1a_bytes, fnv1a_i32, fnv1a_i32_slice, fnv1a_u32,
};
use ironstep_wasm_core::prng::Prng;
use ironstep_wasm_core::spatial::{
    COST_IMPASSABLE, COST_OPEN, COST_WALL, FlowField, Q10_HALF, Q10_SCALE, Q10_SHIFT, SpatialGrid,
    clamp_int, cos_q10, mul_q10, sin_q10,
};

mod tuning {
    include!(concat!(env!("OUT_DIR"), "/tidebreak_tuning.rs"));
}

pub const MIN_GRID_SIZE: usize = 32;
pub const MAX_GRID_SIZE: usize = 512;
pub const MIN_UNIT_CAP: usize = 16;
pub const MAX_UNIT_CAP: usize = 100_000;
pub const MAX_STRUCTURES: usize = 128;
pub const STRUCT_STRIDE: usize = 6;
pub const UNIT_EXTRA_STRIDE: usize = 8;
pub const MAX_FX_EVENTS: usize = 64;
pub const MAX_PACKED_RENDER_UNITS: usize = 65_536;
pub const UNIT_STRIDE_I32: usize = 6;
pub const FX_STRIDE_I32: usize = 6;

const TILE_EMPTY: u8 = 0;
const TILE_WALL_MAX_HP: u8 = 180;
const TILE_CORE: u8 = 254;
const TILE_HIVE: u8 = 255;

const TEAM_FRIENDLY: i32 = 0;
const TEAM_ENEMY: i32 = 1;
const UNIT_SWARMER: i32 = 0;
const UNIT_BREACHER: i32 = 1;
const STRUCT_SPAWNER: i32 = 1;
const STRUCT_TURRET: i32 = 2;
const STRUCT_HIVE: i32 = 3;
const STRUCT_LURE: i32 = 4;
const MATCH_ACTIVE: u32 = 0;
const MATCH_VICTORY: u32 = 1;
const MATCH_DEFEAT: u32 = 2;

const CMD_PAINT_WALL: i32 = 1;
const CMD_ERASE_WALL: i32 = 2;
const CMD_SET_BEACON: i32 = 3;
const CMD_PLACE_SPAWNER: i32 = 4;
const CMD_PLACE_TURRET: i32 = 5;
const CMD_DROP_BOMB: i32 = 6;
const CMD_DROP_LURE: i32 = 7;
const FX_TURRET_PULSE: i32 = 1;
const FX_BOMB_BLAST: i32 = 2;
const FX_SPAWN_PULSE: i32 = 3;
const FX_LURE_DROP: i32 = 4;

const SNAPSHOT_MAGIC: u32 = 0x4b42_4454;
const SNAPSHOT_VERSION: u32 = 1;
const SNAPSHOT_HEADER_BYTES: usize = 104;

const UE_PREV_X: usize = 0;
const UE_PREV_Y: usize = 1;
const UE_VX: usize = 2;
const UE_VY: usize = 3;
const UE_HP: usize = 4;
const UE_MAX_HP: usize = 5;
const UE_META: usize = 6;
const UE_FLASH: usize = 7;

const ST_KT: usize = 0;
const ST_X: usize = 1;
const ST_Y: usize = 2;
const ST_HP: usize = 3;
const ST_MAX_HP: usize = 4;
const ST_CD: usize = 5;

#[inline]
const fn is_wall(v: u8) -> bool {
    v > TILE_EMPTY && v <= TILE_WALL_MAX_HP
}

#[derive(Clone, Copy, Debug)]
pub struct ViewportRect {
    pub min_x: i32,
    pub min_y: i32,
    pub max_x: i32,
    pub max_y: i32,
}

#[derive(Clone, Copy, Debug)]
pub struct TidebreakCommand {
    pub kind: i32,
    pub arg_a: i32,
    pub arg_b: i32,
    pub arg_c: i32,
}

pub const fn compute_snapshot_bytes(grid_size: usize, unit_count: usize) -> usize {
    SNAPSHOT_HEADER_BYTES + grid_size * grid_size + MAX_STRUCTURES * 24 + unit_count * 40
}

pub struct TidebreakSim {
    initialized: bool,
    pub grid_size: usize,
    pub max_units: usize,
    pub tick_hz: u32,
    pub seed: u32,
    pub tick: u32,
    pub branch_id: u32,
    prng: Prng,

    pub active_units: usize,
    pub friendly_units: usize,
    pub enemy_units: usize,
    pub structure_count: usize,
    pub core_hp: i32,
    pub core_max_hp: i32,
    pub resources: i32,
    pub wave: u32,
    pub kills: u32,
    pub wall_count: u32,
    pub match_status: u32,
    pub beacon_x: i32,
    pub beacon_y: i32,
    pub world_version: u32,
    pub terrain_version: u32,
    pub rebuilt_flow_this_tick: bool,

    pub grid: Vec<u8>,
    enemy_flow: FlowField,
    friendly_flow: FlowField,
    spatial_grid: SpatialGrid,
    enemy_flow_dirty: bool,
    friendly_flow_dirty: bool,

    pos_x: Vec<i32>,
    pos_y: Vec<i32>,
    unit_extra: Vec<i32>,
    pub structs: [i32; MAX_STRUCTURES * STRUCT_STRIDE],

    turret_query_out: [i32; tuning::TURRET_MAX_TARGETS as usize],
    pub fx_buf: Vec<i32>,
    pub fx_count: usize,
}

impl Default for TidebreakSim {
    fn default() -> Self {
        Self::new()
    }
}

impl TidebreakSim {
    pub fn new() -> Self {
        Self {
            initialized: false,
            grid_size: 32,
            max_units: 32,
            tick_hz: 20,
            seed: 1,
            tick: 0,
            branch_id: 0,
            prng: Prng::new(1),
            active_units: 0,
            friendly_units: 0,
            enemy_units: 0,
            structure_count: 0,
            core_hp: tuning::CORE_MAX_HP,
            core_max_hp: tuning::CORE_MAX_HP,
            resources: tuning::STARTING_RESOURCES,
            wave: 1,
            kills: 0,
            wall_count: 0,
            match_status: MATCH_ACTIVE,
            beacon_x: 0,
            beacon_y: 0,
            world_version: 1,
            terrain_version: 1,
            rebuilt_flow_this_tick: false,
            grid: Vec::new(),
            enemy_flow: FlowField::new(32, 32),
            friendly_flow: FlowField::new(32, 32),
            spatial_grid: SpatialGrid::new(32, 32, 32),
            enemy_flow_dirty: false,
            friendly_flow_dirty: false,
            pos_x: Vec::new(),
            pos_y: Vec::new(),
            unit_extra: Vec::new(),
            structs: [0; MAX_STRUCTURES * STRUCT_STRIDE],
            turret_query_out: [0; tuning::TURRET_MAX_TARGETS as usize],
            fx_buf: vec![0; MAX_FX_EVENTS * FX_STRIDE_I32],
            fx_count: 0,
        }
    }

    pub fn is_initialized(&self) -> bool {
        self.initialized
    }

    pub fn max_snapshot_bytes(&self) -> usize {
        compute_snapshot_bytes(self.grid_size, self.max_units)
    }

    fn allocate_buffers(&mut self, grid_size: usize, max_units: usize) {
        let cells = grid_size * grid_size;
        if self.grid.len() != cells {
            self.grid.resize(cells, TILE_EMPTY);
            self.enemy_flow = FlowField::new(grid_size, grid_size);
            self.friendly_flow = FlowField::new(grid_size, grid_size);
        }
        if self.pos_x.len() != max_units {
            self.pos_x.resize(max_units, 0);
            self.pos_y.resize(max_units, 0);
            self.unit_extra.resize(max_units * UNIT_EXTRA_STRIDE, 0);
        }
        if self.spatial_grid.width != grid_size
            || self.spatial_grid.height != grid_size
            || self.spatial_grid.sorted_unit_ids.len() != max_units
        {
            self.spatial_grid = SpatialGrid::new(grid_size, grid_size, max_units);
        }
    }

    pub fn init(
        &mut self,
        seed: u32,
        tick_hz: u32,
        grid_size: usize,
        max_units: usize,
        initial_units: usize,
    ) -> Result<(), &'static str> {
        if !(20..=60).contains(&tick_hz)
            || !(MIN_GRID_SIZE..=MAX_GRID_SIZE).contains(&grid_size)
            || !(MIN_UNIT_CAP..=MAX_UNIT_CAP).contains(&max_units)
            || initial_units > max_units
        {
            return Err("invalid config");
        }
        self.grid_size = grid_size;
        self.max_units = max_units;
        self.tick_hz = tick_hz;
        self.seed = seed;
        self.tick = 0;
        self.branch_id = 0;
        self.prng.reseed(seed);
        self.allocate_buffers(grid_size, max_units);
        self.grid.fill(TILE_EMPTY);
        self.structs.fill(0);
        self.active_units = 0;
        self.friendly_units = 0;
        self.enemy_units = 0;
        self.structure_count = 0;
        self.core_hp = tuning::CORE_MAX_HP;
        self.core_max_hp = tuning::CORE_MAX_HP;
        self.resources = tuning::STARTING_RESOURCES;
        self.wave = 1;
        self.kills = 0;
        self.wall_count = 0;
        self.match_status = MATCH_ACTIVE;
        self.world_version = 1;
        self.terrain_version = 1;
        self.rebuilt_flow_this_tick = false;
        self.fx_count = 0;

        let g = grid_size as i32;
        let (cx, cy) = (g >> 1, g >> 1);
        for dy in -tuning::CORE_HALF_TILES..tuning::CORE_HALF_TILES {
            for dx in -tuning::CORE_HALF_TILES..tuning::CORE_HALF_TILES {
                let cell = clamp_int(cy + dy, 1, g - 2) as usize * grid_size
                    + clamp_int(cx + dx, 1, g - 2) as usize;
                self.grid[cell] = TILE_CORE;
            }
        }

        let sp = clamp_int(g / 28, 4, 16);
        let tu = clamp_int(g / 20, 6, 22);
        for (x, y) in [
            (cx - sp, cy - sp),
            (cx + sp, cy - sp),
            (cx - sp, cy + sp),
            (cx + sp, cy + sp),
        ] {
            self.add_struct(STRUCT_SPAWNER, TEAM_FRIENDLY, x, y, tuning::SPAWNER_MAX_HP);
        }
        for (x, y) in [(cx - tu, cy), (cx + tu, cy), (cx, cy - tu), (cx, cy + tu)] {
            self.add_struct(STRUCT_TURRET, TEAM_FRIENDLY, x, y, tuning::TURRET_MAX_HP);
        }

        let br = clamp_int(g / 14, 8, 34);
        let bs = clamp_int(g / 40, 2, 10);
        for s in -bs..=bs {
            for (x, y) in [
                (cx + s, cy - br),
                (cx + s, cy + br),
                (cx - br, cy + s),
                (cx + br, cy + s),
            ] {
                if x > 0 && x < g - 1 && y > 0 && y < g - 1 {
                    let c = y as usize * grid_size + x as usize;
                    if self.grid[c] == TILE_EMPTY {
                        self.grid[c] = TILE_WALL_MAX_HP;
                        self.wall_count += 1;
                    }
                }
            }
        }

        let hr = clamp_int((g * 38) / 100, 10, (g >> 1) - 6);
        for i in 0..(tuning::HIVE_COUNT as usize) {
            let ang = (i * 42 + 12) & 255;
            let hx = clamp_int(cx + (cos_q10(ang) * hr) / Q10_SCALE, 4, g - 5);
            let hy = clamp_int(cy + (sin_q10(ang) * hr) / Q10_SCALE, 4, g - 5);
            self.add_struct(STRUCT_HIVE, TEAM_ENEMY, hx, hy, tuning::HIVE_MAX_HP);
            for dy in -1..=1 {
                for dx in -1..=1 {
                    self.grid[(hy + dy) as usize * grid_size + (hx + dx) as usize] = TILE_HIVE;
                }
            }
        }

        self.beacon_x = clamp_int(cx + g / 8, 3, g - 4);
        self.beacon_y = clamp_int(cy - g / 10, 3, g - 4);

        let init_f = (initial_units * (tuning::INITIAL_FRIENDLY_PCT as usize)) / 100;
        let init_e = initial_units - init_f;
        let sf = clamp_int(g / 7, 4, 48);
        let se = clamp_int(g / 9, 4, 40);
        let max_c = (g - 1) * Q10_SCALE - 1;

        for i in 0..init_f {
            let sb = (i & 3) * STRUCT_STRIDE;
            let (sx, sy) = (self.structs[sb + ST_X], self.structs[sb + ST_Y]);
            let ang = self.prng.next_int(256) as usize;
            let dist = (self.prng.next_int((sf + 1) as u64) as i32
                + self.prng.next_int((sf + 1) as u64) as i32)
                >> 1;
            let ux = clamp_int(
                sx * Q10_SCALE + cos_q10(ang) * dist + self.prng.next_int(1024) as i32 - Q10_HALF,
                Q10_SCALE,
                max_c,
            );
            let uy = clamp_int(
                sy * Q10_SCALE + sin_q10(ang) * dist + self.prng.next_int(1024) as i32 - Q10_HALF,
                Q10_SCALE,
                max_c,
            );
            self.spawn_unit(TEAM_FRIENDLY, UNIT_SWARMER, ux, uy, i & 3);
        }
        for i in 0..init_e {
            let h_idx = 8 + (i % (tuning::HIVE_COUNT as usize));
            let sb = h_idx * STRUCT_STRIDE;
            let (hx, hy) = (self.structs[sb + ST_X], self.structs[sb + ST_Y]);
            let ang = self.prng.next_int(256) as usize;
            let dist = (self.prng.next_int((se + 1) as u64) as i32
                + self.prng.next_int((se + 1) as u64) as i32)
                >> 1;
            let ux = clamp_int(
                hx * Q10_SCALE + cos_q10(ang) * dist + self.prng.next_int(1024) as i32 - Q10_HALF,
                Q10_SCALE,
                max_c,
            );
            let uy = clamp_int(
                hy * Q10_SCALE + sin_q10(ang) * dist + self.prng.next_int(1024) as i32 - Q10_HALF,
                Q10_SCALE,
                max_c,
            );
            self.spawn_unit(
                TEAM_ENEMY,
                if i.is_multiple_of(7) {
                    UNIT_BREACHER
                } else {
                    UNIT_SWARMER
                },
                ux,
                uy,
                h_idx,
            );
        }

        self.sync_flow_costs();
        self.rebuild_flows(true, true, true);
        self.initialized = true;
        Ok(())
    }

    fn add_struct(&mut self, kind: i32, team: i32, x: i32, y: i32, max_hp: i32) {
        if self.structure_count >= MAX_STRUCTURES {
            return;
        }
        let b = self.structure_count * STRUCT_STRIDE;
        self.structure_count += 1;
        self.structs[b + ST_KT] = (kind & 0xff) | ((team & 0xff) << 8);
        self.structs[b + ST_X] = x;
        self.structs[b + ST_Y] = y;
        self.structs[b + ST_HP] = max_hp;
        self.structs[b + ST_MAX_HP] = max_hp;
        self.structs[b + ST_CD] = 0;
    }

    fn spawn_unit(&mut self, team: i32, kind: i32, x: i32, y: i32, home: usize) {
        if self.active_units >= self.max_units {
            return;
        }
        let idx = self.active_units;
        self.active_units = idx + 1;
        if team == TEAM_FRIENDLY {
            self.friendly_units += 1;
        } else {
            self.enemy_units += 1;
        }
        let hp = if team == TEAM_FRIENDLY {
            tuning::FRIENDLY_HP
        } else if kind == UNIT_BREACHER {
            tuning::ENEMY_BREACHER_HP
        } else {
            tuning::ENEMY_SWARMER_HP
        };
        self.pos_x[idx] = x;
        self.pos_y[idx] = y;
        let e = idx * UNIT_EXTRA_STRIDE;
        self.unit_extra[e + UE_PREV_X] = x;
        self.unit_extra[e + UE_PREV_Y] = y;
        self.unit_extra[e + UE_VX] = 0;
        self.unit_extra[e + UE_VY] = 0;
        self.unit_extra[e + UE_HP] = hp;
        self.unit_extra[e + UE_MAX_HP] = hp;
        self.unit_extra[e + UE_META] = (team & 0x3) | ((kind & 0xf) << 2);
        self.unit_extra[e + UE_FLASH] = ((home as i32) & 0xff) << 8;
    }

    fn sync_flow_costs(&mut self) {
        for i in 0..(self.grid_size * self.grid_size) {
            if is_wall(self.grid[i]) {
                self.enemy_flow.cost_field[i] = COST_WALL;
                self.friendly_flow.cost_field[i] = COST_IMPASSABLE;
            } else {
                self.enemy_flow.cost_field[i] = COST_OPEN;
                self.friendly_flow.cost_field[i] = COST_OPEN;
            }
        }
    }

    fn rebuild_flows(&mut self, enemy: bool, friendly: bool, force_full: bool) {
        let g = self.grid_size;
        let center = (g >> 1) * g + (g >> 1);
        if enemy {
            if force_full {
                self.enemy_flow.compute(&[center]);
            } else {
                let _ = self.enemy_flow.update_dirty(&[center]);
            }
            self.enemy_flow_dirty = false;
        }
        if friendly {
            let cell = clamp_int(self.beacon_y, 1, g as i32 - 2) as usize * g
                + clamp_int(self.beacon_x, 1, g as i32 - 2) as usize;
            let goal = if self.friendly_flow.cost_field[cell] != COST_IMPASSABLE {
                cell
            } else {
                center
            };
            if force_full {
                self.friendly_flow.compute(&[goal]);
            } else {
                let _ = self.friendly_flow.update_dirty(&[goal]);
            }
            self.friendly_flow_dirty = false;
        }
    }

    fn apply_commands(&mut self, commands: &[TidebreakCommand]) {
        let (g, gu) = (self.grid_size as i32, self.grid_size);
        let (mut terrain_ch, mut world_ch) = (false, false);
        for &cmd in commands {
            let (tx, ty, r) = (
                clamp_int(cmd.arg_a, 1, g - 2),
                clamp_int(cmd.arg_b, 1, g - 2),
                clamp_int(cmd.arg_c, 1, 6),
            );
            if cmd.kind == CMD_PAINT_WALL || cmd.kind == CMD_ERASE_WALL {
                let paint = cmd.kind == CMD_PAINT_WALL;
                for dy in -r..=r {
                    let py = ty + dy;
                    if py <= 0 || py >= g - 1 {
                        continue;
                    }
                    for dx in -r..=r {
                        if dx * dx + dy * dy > r * r {
                            continue;
                        }
                        let px = tx + dx;
                        if px <= 0 || px >= g - 1 {
                            continue;
                        }
                        let cell = py as usize * gu + px as usize;
                        let cur = self.grid[cell];
                        if paint
                            && cur == TILE_EMPTY
                            && self.resources >= tuning::WALL_COST_PER_TILE
                        {
                            self.grid[cell] = TILE_WALL_MAX_HP;
                            self.enemy_flow.set_cost_cell(cell, COST_WALL);
                            self.friendly_flow.set_cost_cell(cell, COST_IMPASSABLE);
                            self.resources -= tuning::WALL_COST_PER_TILE;
                            self.wall_count += 1;
                            terrain_ch = true;
                        } else if !paint && is_wall(cur) {
                            self.grid[cell] = TILE_EMPTY;
                            self.enemy_flow.set_cost_cell(cell, COST_OPEN);
                            self.friendly_flow.set_cost_cell(cell, COST_OPEN);
                            self.resources += tuning::WALL_REFUND_PER_TILE;
                            self.wall_count -= 1;
                            terrain_ch = true;
                        }
                    }
                }
            } else if cmd.kind == CMD_SET_BEACON {
                self.beacon_x = tx;
                self.beacon_y = ty;
                self.friendly_flow_dirty = true;
                world_ch = true;
            } else if cmd.kind == CMD_PLACE_SPAWNER || cmd.kind == CMD_PLACE_TURRET {
                let sp = cmd.kind == CMD_PLACE_SPAWNER;
                let cost = if sp {
                    tuning::SPAWNER_COST
                } else {
                    tuning::TURRET_COST
                };
                let cell = ty as usize * gu + tx as usize;
                if self.structure_count < MAX_STRUCTURES
                    && self.resources >= cost
                    && self.grid[cell] == TILE_EMPTY
                {
                    self.resources -= cost;
                    self.add_struct(
                        if sp { STRUCT_SPAWNER } else { STRUCT_TURRET },
                        TEAM_FRIENDLY,
                        tx,
                        ty,
                        if sp {
                            tuning::SPAWNER_MAX_HP
                        } else {
                            tuning::TURRET_MAX_HP
                        },
                    );
                    world_ch = true;
                }
            } else if cmd.kind == CMD_DROP_BOMB {
                if self.resources >= tuning::BOMB_COST {
                    self.resources -= tuning::BOMB_COST;
                    let bxq = (tx << Q10_SHIFT) + Q10_HALF;
                    let byq = (ty << Q10_SHIFT) + Q10_HALF;
                    let push_q = tuning::BOMB_PUSH_RADIUS_TILES * Q10_SCALE;
                    let push_r2: i32 = (tuning::BOMB_PUSH_RADIUS_TILES * 64)
                        * (tuning::BOMB_PUSH_RADIUS_TILES * 64);
                    let kill_r2: i32 = (tuning::BOMB_KILL_RADIUS_TILES * 64)
                        * (tuning::BOMB_KILL_RADIUS_TILES * 64);
                    let mut blasted: i32 = 0;
                    for u in 0..self.active_units {
                        let ue = u * UNIT_EXTRA_STRIDE;
                        let uhp = self.unit_extra[ue + UE_HP];
                        if uhp <= 0 {
                            continue;
                        }
                        let dx = self.pos_x[u] - bxq;
                        let dy = self.pos_y[u] - byq;
                        let adx = if dx < 0 { -dx } else { dx };
                        let ady = if dy < 0 { -dy } else { dy };
                        if adx > push_q || ady > push_q {
                            continue;
                        }
                        let dxs = dx >> 4;
                        let dys = dy >> 4;
                        let d2 = dxs * dxs + dys * dys;
                        if d2 > push_r2 {
                            continue;
                        }
                        if (self.unit_extra[ue + UE_META] & 0x3) == TEAM_ENEMY && d2 <= kill_r2 {
                            self.unit_extra[ue + UE_HP] = uhp - tuning::BOMB_DAMAGE;
                            self.unit_extra[ue + UE_FLASH] =
                                (self.unit_extra[ue + UE_FLASH] & !0xff) | 8;
                            blasted += 1;
                        }
                        let mag_x = 360 - (adx >> 7).min(280);
                        let mag_y = 360 - (ady >> 7).min(280);
                        let kx = if dx > 0 {
                            mag_x
                        } else if dx < 0 {
                            -mag_x
                        } else if (u & 1) == 0 {
                            220
                        } else {
                            -220
                        };
                        let ky = if dy > 0 {
                            mag_y
                        } else if dy < 0 {
                            -mag_y
                        } else if (u & 2) == 0 {
                            220
                        } else {
                            -220
                        };
                        self.unit_extra[ue + UE_VX] =
                            clamp_int(self.unit_extra[ue + UE_VX] + kx, -480, 480);
                        self.unit_extra[ue + UE_VY] =
                            clamp_int(self.unit_extra[ue + UE_VY] + ky, -480, 480);
                    }
                    if self.fx_count < MAX_FX_EVENTS {
                        let fb = self.fx_count * FX_STRIDE_I32;
                        self.fx_buf[fb..fb + 6].copy_from_slice(&[
                            FX_BOMB_BLAST,
                            bxq,
                            byq,
                            push_q,
                            blasted,
                            0,
                        ]);
                        self.fx_count += 1;
                    }
                }
            } else if cmd.kind == CMD_DROP_LURE {
                let cell = ty as usize * gu + tx as usize;
                if self.resources >= tuning::LURE_COST && self.grid[cell] == TILE_EMPTY {
                    let mut reused: Option<usize> = None;
                    for s in 0..self.structure_count {
                        let sb = s * STRUCT_STRIDE;
                        if (self.structs[sb + ST_KT] & 0xff) == STRUCT_LURE
                            && self.structs[sb + ST_HP] <= 0
                        {
                            reused = Some(s);
                            break;
                        }
                    }
                    if reused.is_some() || self.structure_count < MAX_STRUCTURES {
                        self.resources -= tuning::LURE_COST;
                        if let Some(s) = reused {
                            let sb = s * STRUCT_STRIDE;
                            self.structs[sb + ST_KT] =
                                (STRUCT_LURE & 0xff) | ((TEAM_FRIENDLY & 0xff) << 8);
                            self.structs[sb + ST_X] = tx;
                            self.structs[sb + ST_Y] = ty;
                            self.structs[sb + ST_HP] = tuning::LURE_MAX_HP;
                            self.structs[sb + ST_MAX_HP] = tuning::LURE_MAX_HP;
                            self.structs[sb + ST_CD] = 0;
                        } else {
                            self.add_struct(
                                STRUCT_LURE,
                                TEAM_FRIENDLY,
                                tx,
                                ty,
                                tuning::LURE_MAX_HP,
                            );
                        }
                        if self.fx_count < MAX_FX_EVENTS {
                            let fb = self.fx_count * FX_STRIDE_I32;
                            self.fx_buf[fb..fb + 6].copy_from_slice(&[
                                FX_LURE_DROP,
                                (tx << Q10_SHIFT) + Q10_HALF,
                                (ty << Q10_SHIFT) + Q10_HALF,
                                tuning::LURE_RANGE_TILES * Q10_SCALE,
                                0,
                                0,
                            ]);
                            self.fx_count += 1;
                        }
                        world_ch = true;
                    }
                }
            }
        }
        if terrain_ch {
            self.terrain_version = self.terrain_version.wrapping_add(1);
            self.enemy_flow_dirty = true;
            self.friendly_flow_dirty = true;
        }
        if world_ch {
            self.world_version = self.world_version.wrapping_add(1);
        }
    }

    pub fn step(&mut self, tick: u32, commands: &[TidebreakCommand]) {
        self.tick = tick;
        self.fx_count = 0;
        self.rebuilt_flow_this_tick = false;
        if self.match_status != MATCH_ACTIVE {
            return;
        }

        self.apply_commands(commands);
        if self.enemy_flow_dirty || self.friendly_flow_dirty {
            self.rebuild_flows(self.enemy_flow_dirty, self.friendly_flow_dirty, false);
            self.rebuilt_flow_this_tick = true;
        }
        self.wave = 1 + (self.tick / (tuning::WAVE_PERIOD_TICKS as u32));
        if self
            .tick
            .is_multiple_of(tuning::PASSIVE_FLUX_INTERVAL_TICKS as u32)
        {
            self.resources += tuning::PASSIVE_FLUX_AMOUNT;
        }
        self.spatial_grid
            .rebuild(&self.pos_x, &self.pos_y, self.active_units);
        self.step_structures();
        self.step_units();
        self.compact_dead_units();

        if self.core_hp <= 0 {
            self.core_hp = 0;
            self.match_status = MATCH_DEFEAT;
            self.world_version = self.world_version.wrapping_add(1);
            return;
        }
        let hives_alive = (0..self.structure_count)
            .filter(|&s| {
                (self.structs[s * STRUCT_STRIDE + ST_KT] & 0xff) == STRUCT_HIVE
                    && self.structs[s * STRUCT_STRIDE + ST_HP] > 0
            })
            .count();
        if hives_alive == 0 {
            self.match_status = MATCH_VICTORY;
            self.world_version = self.world_version.wrapping_add(1);
        }
    }

    fn step_structures(&mut self) {
        let max_c = (self.grid_size as i32 - 1) * Q10_SCALE - 1;
        let f_cap = (self.max_units * (tuning::FRIENDLY_CAP_PCT as usize)) / 100;
        let e_cap = self.max_units - f_cap;
        let batch = clamp_int((self.max_units / 800) as i32, 2, 96) as usize;
        let spawn_now = self
            .tick
            .is_multiple_of(tuning::SPAWN_INTERVAL_TICKS as u32);

        for s in 0..self.structure_count {
            let b = s * STRUCT_STRIDE;
            if self.structs[b + ST_HP] <= 0 {
                continue;
            }
            let kind = self.structs[b + ST_KT] & 0xff;
            let (sx, sy) = (self.structs[b + ST_X], self.structs[b + ST_Y]);

            if kind == STRUCT_TURRET {
                let cd = self.structs[b + ST_CD] - 1;
                if cd > 0 {
                    self.structs[b + ST_CD] = cd;
                    continue;
                }
                let (cxq, cyq) = ((sx << Q10_SHIFT) + Q10_HALF, (sy << Q10_SHIFT) + Q10_HALF);
                let found = self.spatial_grid.query_radius(
                    cxq,
                    cyq,
                    tuning::TURRET_RANGE_Q10,
                    &self.pos_x,
                    &self.pos_y,
                    &mut self.turret_query_out,
                );
                let (mut hits, mut lx, mut ly) = (0i32, cxq, cyq);
                for k in 0..found {
                    let uid = self.turret_query_out[k] as usize;
                    let e = uid * UNIT_EXTRA_STRIDE;
                    if (self.unit_extra[e + UE_META] & 0x3) != TEAM_ENEMY
                        || self.unit_extra[e + UE_HP] <= 0
                    {
                        continue;
                    }
                    self.unit_extra[e + UE_HP] -= tuning::TURRET_DAMAGE;
                    self.unit_extra[e + UE_FLASH] = (self.unit_extra[e + UE_FLASH] & !0xff) | 4;
                    lx = self.pos_x[uid];
                    ly = self.pos_y[uid];
                    hits += 1;
                }
                if hits > 0 {
                    self.structs[b + ST_CD] = tuning::TURRET_COOLDOWN_TICKS;
                    if self.fx_count < MAX_FX_EVENTS {
                        let fb = self.fx_count * FX_STRIDE_I32;
                        self.fx_buf[fb..fb + 6].copy_from_slice(&[
                            FX_TURRET_PULSE,
                            cxq,
                            cyq,
                            lx,
                            ly,
                            hits,
                        ]);
                        self.fx_count += 1;
                    }
                }
            } else if kind == STRUCT_SPAWNER && spawn_now {
                let mut n = 0;
                while n < batch && self.friendly_units < f_cap && self.active_units < self.max_units
                {
                    let ux = clamp_int(
                        (sx + self.prng.next_range(-2, 2)) * Q10_SCALE
                            + self.prng.next_int(1024) as i32,
                        Q10_SCALE,
                        max_c,
                    );
                    let uy = clamp_int(
                        (sy + self.prng.next_range(-2, 2)) * Q10_SCALE
                            + self.prng.next_int(1024) as i32,
                        Q10_SCALE,
                        max_c,
                    );
                    self.spawn_unit(TEAM_FRIENDLY, UNIT_SWARMER, ux, uy, s);
                    n += 1;
                }
                if n > 0
                    && (self.tick as usize + s * 5).is_multiple_of(20)
                    && self.fx_count < MAX_FX_EVENTS
                {
                    let fb = self.fx_count * FX_STRIDE_I32;
                    self.fx_buf[fb..fb + 6].copy_from_slice(&[
                        FX_SPAWN_PULSE,
                        (sx << Q10_SHIFT) + Q10_HALF,
                        (sy << Q10_SHIFT) + Q10_HALF,
                        n as i32,
                        0,
                        0,
                    ]);
                    self.fx_count += 1;
                }
            } else if kind == STRUCT_HIVE && spawn_now {
                let eb = batch + clamp_int(self.wave as i32 - 1, 0, 24) as usize;
                let mut n = 0;
                while n < eb && self.enemy_units < e_cap && self.active_units < self.max_units {
                    let ux = clamp_int(
                        (sx + self.prng.next_range(-3, 3)) * Q10_SCALE
                            + self.prng.next_int(1024) as i32,
                        Q10_SCALE,
                        max_c,
                    );
                    let uy = clamp_int(
                        (sy + self.prng.next_range(-3, 3)) * Q10_SCALE
                            + self.prng.next_int(1024) as i32,
                        Q10_SCALE,
                        max_c,
                    );
                    let uk = if (self.tick as usize + n).is_multiple_of(6) {
                        UNIT_BREACHER
                    } else {
                        UNIT_SWARMER
                    };
                    self.spawn_unit(TEAM_ENEMY, uk, ux, uy, s);
                    n += 1;
                }
            }
        }
    }

    fn step_units(&mut self) {
        let (g, gi) = (self.grid_size, self.grid_size as i32);
        let (min_c, max_c, cx, cy) = (Q10_SCALE, (gi - 1) * Q10_SCALE - 1, gi >> 1, gi >> 1);
        let (mut terrain_br, mut hive_dead) = (false, false);

        let mut lure_slots = [0usize; 16];
        let mut lure_x = [0i32; 16];
        let mut lure_y = [0i32; 16];
        let mut lure_count = 0usize;
        for s in 0..self.structure_count {
            if lure_count >= 16 {
                break;
            }
            let sb = s * STRUCT_STRIDE;
            if (self.structs[sb + ST_KT] & 0xff) == STRUCT_LURE && self.structs[sb + ST_HP] > 0 {
                lure_slots[lure_count] = s;
                lure_x[lure_count] = self.structs[sb + ST_X];
                lure_y[lure_count] = self.structs[sb + ST_Y];
                lure_count += 1;
            }
        }

        let beacon_orbit_r2 = tuning::BEACON_ORBIT_RADIUS_TILES * tuning::BEACON_ORBIT_RADIUS_TILES;
        let beacon_inner_r2 = tuning::BEACON_INNER_RADIUS_TILES * tuning::BEACON_INNER_RADIUS_TILES;
        let lure_range_r2 = tuning::LURE_RANGE_TILES * tuning::LURE_RANGE_TILES;
        let lure_feed_r2 = tuning::LURE_FEED_RADIUS_TILES * tuning::LURE_FEED_RADIUS_TILES;

        for i in 0..self.active_units {
            let (px, py, e) = (self.pos_x[i], self.pos_y[i], i * UNIT_EXTRA_STRIDE);
            self.unit_extra[e + UE_PREV_X] = px;
            self.unit_extra[e + UE_PREV_Y] = py;
            if self.unit_extra[e + UE_HP] <= 0 {
                continue;
            }

            let meta = self.unit_extra[e + UE_META];
            let (team, kind) = (meta & 0x3, (meta >> 2) & 0xf);
            let fl = self.unit_extra[e + UE_FLASH];
            if (fl & 0xff) > 0 {
                self.unit_extra[e + UE_FLASH] = (fl & !0xff) | ((fl & 0xff) - 1);
            }

            let (tx, ty) = (
                clamp_int(px >> Q10_SHIFT, 0, gi - 1),
                clamp_int(py >> Q10_SHIFT, 0, gi - 1),
            );
            let (mut sx, mut sy) = if team == TEAM_FRIENDLY {
                self.friendly_flow.sample_q10(tx, ty)
            } else {
                self.enemy_flow.sample_q10(tx, ty)
            };

            let (goal_base_x, goal_base_y) = if team == TEAM_FRIENDLY {
                (self.beacon_x, self.beacon_y)
            } else {
                (cx, cy)
            };
            let spread_ang = (i * 7) & 255;
            let goal_x = goal_base_x + (cos_q10(spread_ang) >> 7);
            let goal_y = goal_base_y + (sin_q10(spread_ang) >> 7);
            let rdx = goal_x - tx;
            let rdy = goal_y - ty;
            let arx = if rdx < 0 { -rdx } else { rdx };
            let ary = if rdy < 0 { -rdy } else { rdy };
            let (r_max, r_min) = if arx > ary { (arx, ary) } else { (ary, arx) };
            let r_len = r_max + ((r_min * 3) >> 3);
            if r_len > 2 {
                let rad_x = (rdx * Q10_SCALE) / r_len;
                let rad_y = (rdy * Q10_SCALE) / r_len;
                let dot = (sx * rad_x + sy * rad_y) >> Q10_SHIFT;
                if dot >= 450 {
                    let step_x = if rad_x > 256 {
                        1
                    } else if rad_x < -256 {
                        -1
                    } else {
                        0
                    };
                    let step_y = if rad_y > 256 {
                        1
                    } else if rad_y < -256 {
                        -1
                    } else {
                        0
                    };
                    let p1x = clamp_int(tx + step_x, 0, gi - 1) as usize;
                    let p1y = clamp_int(ty + step_y, 0, gi - 1) as usize;
                    let p2x = clamp_int(tx + step_x * 2, 0, gi - 1) as usize;
                    let p2y = clamp_int(ty + step_y * 2, 0, gi - 1) as usize;
                    if !is_wall(self.grid[p1y * g + p1x]) && !is_wall(self.grid[p2y * g + p2x]) {
                        sx = rad_x;
                        sy = rad_y;
                    }
                }
            }

            if team == TEAM_FRIENDLY {
                let bdx = tx - self.beacon_x;
                let bdy = ty - self.beacon_y;
                let bd2 = bdx * bdx + bdy * bdy;
                if bd2 <= beacon_orbit_r2 {
                    sx = (-bdy).wrapping_mul(64);
                    sy = bdx.wrapping_mul(64);
                    if bd2 < beacon_inner_r2 {
                        if bdx == 0 && bdy == 0 {
                            let oa = (i * 19) & 255;
                            sx = sx.wrapping_add(cos_q10(oa) >> 1);
                            sy = sy.wrapping_add(sin_q10(oa) >> 1);
                        } else {
                            sx = sx.wrapping_add(bdx.wrapping_mul(110));
                            sy = sy.wrapping_add(bdy.wrapping_mul(110));
                        }
                    }
                }
            } else if lure_count > 0 {
                let mut best_idx: isize = -1;
                let mut best_d2: i32 = lure_range_r2 + 1;
                for l in 0..lure_count {
                    let slot = lure_slots[l];
                    if self.structs[slot * STRUCT_STRIDE + ST_HP] <= 0 {
                        continue;
                    }
                    let ldx = lure_x[l] - tx;
                    let ldy = lure_y[l] - ty;
                    let d2 = ldx * ldx + ldy * ldy;
                    if d2 < best_d2 {
                        best_d2 = d2;
                        best_idx = l as isize;
                    }
                }
                if best_idx >= 0 {
                    let bi = best_idx as usize;
                    let ldx = lure_x[bi] - tx;
                    let ldy = lure_y[bi] - ty;
                    if best_d2 <= lure_feed_r2 {
                        sx = (-ldy).wrapping_mul(96).wrapping_add(ldx.wrapping_mul(32));
                        sy = ldx.wrapping_mul(96).wrapping_add(ldy.wrapping_mul(32));
                        if ((self.tick.wrapping_add(i as u32)) & 3) == 0 {
                            let sb = lure_slots[bi] * STRUCT_STRIDE;
                            let next_hp = self.structs[sb + ST_HP] - 1;
                            if next_hp <= 0 {
                                self.structs[sb + ST_HP] = 0;
                                hive_dead = true;
                            } else {
                                self.structs[sb + ST_HP] = next_hp;
                            }
                        }
                    } else {
                        sx = clamp_int(ldx.wrapping_mul(48), -1024, 1024);
                        sy = clamp_int(ldy.wrapping_mul(48), -1024, 1024);
                    }
                }
            }

            let w_ang = ((i * 13).wrapping_add((self.tick >> 2) as usize)) & 255;
            sx = sx.wrapping_add(cos_q10(w_ang) >> 2);
            sy = sy.wrapping_add(sin_q10(w_ang) >> 2);

            let cell = ty as usize * g + tx as usize;
            let (start, end) = (
                self.spatial_grid.cell_start[cell] as usize,
                self.spatial_grid.cell_cursor[cell] as usize,
            );
            let (mut sepx, mut sepy, mut engaged, mut checked) = (0i32, 0i32, false, 0usize);

            for k in start..end {
                if checked >= 6 {
                    break;
                }
                let other = self.spatial_grid.sorted_unit_ids[k] as usize;
                if other == i {
                    continue;
                }
                let oe = other * UNIT_EXTRA_STRIDE;
                if self.unit_extra[oe + UE_HP] <= 0 {
                    continue;
                }
                checked += 1;
                if (self.unit_extra[oe + UE_META] & 0x3) != team {
                    let dmg = if team == TEAM_FRIENDLY {
                        tuning::FRIENDLY_DAMAGE
                    } else if kind == UNIT_BREACHER {
                        tuning::ENEMY_BREACHER_DAMAGE
                    } else {
                        tuning::ENEMY_SWARMER_DAMAGE
                    };
                    self.unit_extra[oe + UE_HP] -= dmg;
                    self.unit_extra[oe + UE_FLASH] = (self.unit_extra[oe + UE_FLASH] & !0xff) | 4;
                    engaged = true;
                    break;
                }
                let (dx, dy) = (px - self.pos_x[other], py - self.pos_y[other]);
                sepx = sepx.wrapping_add(if dx > 0 {
                    240
                } else if dx < 0 {
                    -240
                } else if (i & 1) == 0 {
                    120
                } else {
                    -120
                });
                sepy = sepy.wrapping_add(if dy > 0 {
                    240
                } else if dy < 0 {
                    -240
                } else if (i & 2) == 0 {
                    120
                } else {
                    -120
                });
            }

            let base_speed: i32 = if team == TEAM_FRIENDLY {
                tuning::FRIENDLY_SPEED_Q10
            } else if kind == UNIT_BREACHER {
                tuning::ENEMY_BREACHER_SPEED_Q10
            } else {
                tuning::ENEMY_SWARMER_SPEED_Q10
            };
            let jitter = ((((i as u32).wrapping_mul(2_654_435_761) >> 24) & 63) as i32) - 32;
            let speed = base_speed.wrapping_add((base_speed * jitter) >> 8);
            sx = sx.wrapping_add(sepx);
            sy = sy.wrapping_add(sepy);
            let mut vx = mul_q10(self.unit_extra[e + UE_VX], 560).wrapping_add(mul_q10(sx, speed));
            let mut vy = mul_q10(self.unit_extra[e + UE_VY], 560).wrapping_add(mul_q10(sy, speed));
            if engaged {
                vx >>= 1;
                vy >>= 1;
            }
            vx = clamp_int(vx, -tuning::MAX_STEP_DELTA_Q10, tuning::MAX_STEP_DELTA_Q10);
            vy = clamp_int(vy, -tuning::MAX_STEP_DELTA_Q10, tuning::MAX_STEP_DELTA_Q10);

            let (nx, ny) = (
                clamp_int(px.wrapping_add(vx), min_c, max_c),
                clamp_int(py.wrapping_add(vy), min_c, max_c),
            );
            let (ntx, nty) = (nx >> Q10_SHIFT, ny >> Q10_SHIFT);
            let n_cell = nty as usize * g + ntx as usize;
            let dest = self.grid[n_cell];

            if is_wall(dest) {
                if team == TEAM_ENEMY {
                    let rem = i32::from(dest)
                        - if kind == UNIT_BREACHER {
                            tuning::BREACHER_WALL_DAMAGE
                        } else {
                            tuning::ENEMY_WALL_DAMAGE
                        };
                    if rem <= 0 {
                        self.grid[n_cell] = TILE_EMPTY;
                        self.enemy_flow.set_cost_cell(n_cell, COST_OPEN);
                        self.friendly_flow.set_cost_cell(n_cell, COST_OPEN);
                        self.wall_count -= 1;
                        terrain_br = true;
                    } else {
                        self.grid[n_cell] = rem as u8;
                    }
                    self.unit_extra[e + UE_VX] = 0;
                    self.unit_extra[e + UE_VY] = 0;
                } else if !is_wall(self.grid[ty as usize * g + ntx as usize]) {
                    self.pos_x[i] = nx;
                    self.unit_extra[e + UE_VX] = vx;
                    self.unit_extra[e + UE_VY] = 0;
                } else if !is_wall(self.grid[nty as usize * g + tx as usize]) {
                    self.pos_y[i] = ny;
                    self.unit_extra[e + UE_VX] = 0;
                    self.unit_extra[e + UE_VY] = vy;
                } else {
                    self.unit_extra[e + UE_VX] = 0;
                    self.unit_extra[e + UE_VY] = 0;
                }
                continue;
            }

            self.pos_x[i] = nx;
            self.pos_y[i] = ny;
            self.unit_extra[e + UE_VX] = vx;
            self.unit_extra[e + UE_VY] = vy;

            if team == TEAM_ENEMY
                && (dest == TILE_CORE || ((ntx - cx).abs() <= 2 && (nty - cy).abs() <= 2))
            {
                self.core_hp -= if kind == UNIT_BREACHER { 24 } else { 10 };
                self.unit_extra[e + UE_HP] = 0;
            } else if team == TEAM_FRIENDLY && dest == TILE_HIVE {
                for s in 0..self.structure_count {
                    let b = s * STRUCT_STRIDE;
                    if (self.structs[b + ST_KT] & 0xff) != STRUCT_HIVE
                        || self.structs[b + ST_HP] <= 0
                    {
                        continue;
                    }
                    let (hx, hy) = (self.structs[b + ST_X], self.structs[b + ST_Y]);
                    if (ntx - hx).abs() <= 2 && (nty - hy).abs() <= 2 {
                        let next_hp = self.structs[b + ST_HP] - tuning::FRIENDLY_DAMAGE;
                        if next_hp <= 0 {
                            self.structs[b + ST_HP] = 0;
                            self.resources += tuning::HIVE_KILL_REWARD;
                            for dy in -1..=1 {
                                for dx in -1..=1 {
                                    let hc = (hy + dy) as usize * g + (hx + dx) as usize;
                                    if self.grid[hc] == TILE_HIVE {
                                        self.grid[hc] = TILE_EMPTY;
                                        terrain_br = true;
                                    }
                                }
                            }
                            hive_dead = true;
                        } else {
                            self.structs[b + ST_HP] = next_hp;
                        }
                        break;
                    }
                }
            }
        }

        if terrain_br {
            self.terrain_version = self.terrain_version.wrapping_add(1);
            self.rebuild_flows(true, true, false);
            self.rebuilt_flow_this_tick = true;
        }
        if hive_dead {
            self.world_version = self.world_version.wrapping_add(1);
        }
    }

    fn compact_dead_units(&mut self) {
        let mut i = 0usize;
        while i < self.active_units {
            let e = i * UNIT_EXTRA_STRIDE;
            if self.unit_extra[e + UE_HP] > 0 {
                i += 1;
                continue;
            }
            if (self.unit_extra[e + UE_META] & 0x3) == TEAM_FRIENDLY {
                self.friendly_units -= 1;
            } else {
                self.enemy_units -= 1;
                self.kills = self.kills.wrapping_add(1);
                self.resources += tuning::ENEMY_KILL_REWARD;
            }
            let last = self.active_units - 1;
            self.active_units = last;
            if i < last {
                self.pos_x[i] = self.pos_x[last];
                self.pos_y[i] = self.pos_y[last];
                let le = last * UNIT_EXTRA_STRIDE;
                self.unit_extra.copy_within(le..le + UNIT_EXTRA_STRIDE, e);
            }
        }
    }

    pub fn hash(&self) -> StateDigest {
        let mut s0 = FNV1A_OFFSET_BASIS;
        for w in [
            self.tick,
            self.branch_id,
            self.seed,
            self.prng.hash(),
            self.grid_size as u32,
            self.max_units as u32,
            self.tick_hz,
            self.active_units as u32,
            self.structure_count as u32,
        ] {
            s0 = fnv1a_u32(s0, w);
        }
        s0 = fnv1a_i32(s0, self.core_hp);
        s0 = fnv1a_i32(s0, self.core_max_hp);
        s0 = fnv1a_i32(s0, self.resources);
        s0 = fnv1a_u32(s0, self.wave);
        s0 = fnv1a_u32(s0, self.kills);
        s0 = fnv1a_u32(s0, self.match_status);
        s0 = fnv1a_i32(s0, self.beacon_x);
        s0 = fnv1a_i32(s0, self.beacon_y);
        s0 = fnv1a_u32(s0, self.wall_count);
        s0 = fnv1a_u32(s0, self.world_version);
        s0 = fnv1a_u32(s0, self.terrain_version);

        let s1 = fnv1a_bytes(
            &self.grid[..self.grid_size * self.grid_size],
            FNV1A_OFFSET_BASIS,
        );
        let s2 = fnv1a_i32_slice(
            &self.structs[..self.structure_count * STRUCT_STRIDE],
            FNV1A_OFFSET_BASIS,
        );
        let mut s3 = FNV1A_OFFSET_BASIS;
        s3 = fnv1a_i32_slice(&self.pos_x[..self.active_units], s3);
        s3 = fnv1a_i32_slice(&self.pos_y[..self.active_units], s3);
        s3 = fnv1a_i32_slice(
            &self.unit_extra[..self.active_units * UNIT_EXTRA_STRIDE],
            s3,
        );
        let s4 = fnv1a_u32(
            fnv1a_u32(FNV1A_OFFSET_BASIS, self.enemy_flow.hash()),
            self.friendly_flow.hash(),
        );
        StateDigest::from_slots(s0, s1, s2, s3, s4)
    }

    pub fn serialize_into(&self, dest: &mut [u8]) -> Result<usize, &'static str> {
        let cells = self.grid_size * self.grid_size;
        let total = compute_snapshot_bytes(self.grid_size, self.active_units);
        if dest.len() < total {
            return Err("dest too small");
        }
        let ps = self.prng.state();
        let hdr: [u32; 26] = [
            SNAPSHOT_MAGIC,
            SNAPSHOT_VERSION,
            self.tick,
            self.branch_id,
            self.seed,
            ps[0],
            ps[1],
            ps[2],
            ps[3],
            self.grid_size as u32,
            self.max_units as u32,
            self.tick_hz,
            self.active_units as u32,
            self.structure_count as u32,
            self.core_hp as u32,
            self.core_max_hp as u32,
            self.resources as u32,
            self.wave,
            self.kills,
            self.match_status,
            self.beacon_x as u32,
            self.beacon_y as u32,
            self.wall_count,
            self.world_version,
            self.terrain_version,
            0,
        ];
        for (i, &w) in hdr.iter().enumerate() {
            dest[i * 4..i * 4 + 4].copy_from_slice(&w.to_le_bytes());
        }
        let mut off = SNAPSHOT_HEADER_BYTES;
        dest[off..off + cells].copy_from_slice(&self.grid[..cells]);
        off += cells;
        for slice in [
            &self.structs[..],
            &self.pos_x[..self.active_units],
            &self.pos_y[..self.active_units],
            &self.unit_extra[..self.active_units * UNIT_EXTRA_STRIDE],
        ] {
            for &v in slice {
                dest[off..off + 4].copy_from_slice(&v.to_le_bytes());
                off += 4;
            }
        }
        Ok(total)
    }

    pub fn deserialize_in_place(&mut self, src: &[u8]) -> Result<(), &'static str> {
        if src.len() < SNAPSHOT_HEADER_BYTES {
            return Err("too short");
        }
        let ru32 = |o: usize| u32::from_le_bytes([src[o], src[o + 1], src[o + 2], src[o + 3]]);
        if ru32(0) != SNAPSHOT_MAGIC || ru32(4) != SNAPSHOT_VERSION {
            return Err("bad header");
        }
        let (gs, mu, hz, au, sc) = (
            ru32(36) as usize,
            ru32(40) as usize,
            ru32(44),
            ru32(48) as usize,
            ru32(52) as usize,
        );
        if !(MIN_GRID_SIZE..=MAX_GRID_SIZE).contains(&gs)
            || !(MIN_UNIT_CAP..=MAX_UNIT_CAP).contains(&mu)
            || !(20..=60).contains(&hz)
            || au > mu
            || sc > MAX_STRUCTURES
            || ru32(100) != 0
            || src.len() != compute_snapshot_bytes(gs, au)
        {
            return Err("invalid bounds");
        }
        if !self
            .prng
            .set_state([ru32(20), ru32(24), ru32(28), ru32(32)])
        {
            return Err("zero prng");
        }
        self.grid_size = gs;
        self.max_units = mu;
        self.tick_hz = hz;
        self.allocate_buffers(gs, mu);
        self.tick = ru32(8);
        self.branch_id = ru32(12);
        self.seed = ru32(16);
        self.active_units = au;
        self.structure_count = sc;
        self.core_hp = ru32(56) as i32;
        self.core_max_hp = ru32(60) as i32;
        self.resources = ru32(64) as i32;
        self.wave = ru32(68);
        self.kills = ru32(72);
        self.match_status = match ru32(76) {
            MATCH_VICTORY => MATCH_VICTORY,
            MATCH_DEFEAT => MATCH_DEFEAT,
            _ => MATCH_ACTIVE,
        };
        self.beacon_x = ru32(80) as i32;
        self.beacon_y = ru32(84) as i32;
        self.wall_count = ru32(88);
        self.world_version = ru32(92);
        self.terrain_version = ru32(96);

        let cells = gs * gs;
        let mut off = SNAPSHOT_HEADER_BYTES;
        self.grid[..cells].copy_from_slice(&src[off..off + cells]);
        off += cells;
        for slice in [
            &mut self.structs[..],
            &mut self.pos_x[..au],
            &mut self.pos_y[..au],
            &mut self.unit_extra[..au * UNIT_EXTRA_STRIDE],
        ] {
            for slot in slice.iter_mut() {
                *slot = i32::from_le_bytes([src[off], src[off + 1], src[off + 2], src[off + 3]]);
                off += 4;
            }
        }

        let (mut fc, mut ec) = (0usize, 0usize);
        for i in 0..au {
            if (self.unit_extra[i * UNIT_EXTRA_STRIDE + UE_META] & 0x3) == TEAM_FRIENDLY {
                fc += 1;
            } else {
                ec += 1;
            }
        }
        self.friendly_units = fc;
        self.enemy_units = ec;
        self.fx_count = 0;
        self.sync_flow_costs();
        self.rebuild_flows(true, true, true);
        self.initialized = true;
        Ok(())
    }

    pub fn pack_render_frame(
        &self,
        vp: ViewportRect,
        max_out: usize,
        out_units: &mut [i32],
        out_hud: &mut [i32; 22],
    ) -> usize {
        let cap = max_out
            .min(MAX_PACKED_RENDER_UNITS)
            .min(out_units.len() / UNIT_STRIDE_I32);
        let mut visible = 0usize;
        for i in 0..self.active_units {
            if visible >= cap {
                break;
            }
            let (x, y) = (self.pos_x[i], self.pos_y[i]);
            if x < vp.min_x || x > vp.max_x || y < vp.min_y || y > vp.max_y {
                continue;
            }
            let (b, e) = (visible * UNIT_STRIDE_I32, i * UNIT_EXTRA_STRIDE);
            let flash = if (self.unit_extra[e + UE_FLASH] & 0xff) > 0 {
                1
            } else {
                0
            };
            out_units[b] = self.unit_extra[e + UE_PREV_X];
            out_units[b + 1] = self.unit_extra[e + UE_PREV_Y];
            out_units[b + 2] = x;
            out_units[b + 3] = y;
            out_units[b + 4] = (self.unit_extra[e + UE_META] & 0x3f) | (flash << 6);
            out_units[b + 5] = self.unit_extra[e + UE_HP];
            visible += 1;
        }

        let (mut ha, mut ht, mut sp, mut tu) = (0i32, 0i32, 0i32, 0i32);
        for s in 0..self.structure_count {
            let b = s * STRUCT_STRIDE;
            let (k, hp) = (self.structs[b + ST_KT] & 0xff, self.structs[b + ST_HP]);
            if k == STRUCT_HIVE {
                ht += 1;
                if hp > 0 {
                    ha += 1;
                }
            } else if k == STRUCT_SPAWNER && hp > 0 {
                sp += 1;
            } else if k == STRUCT_TURRET && hp > 0 {
                tu += 1;
            }
        }
        *out_hud = [
            self.tick as i32,
            self.grid_size as i32,
            self.max_units as i32,
            self.active_units as i32,
            self.friendly_units as i32,
            self.enemy_units as i32,
            self.core_hp,
            self.core_max_hp,
            self.resources,
            self.wave as i32,
            self.kills as i32,
            ha,
            ht,
            sp,
            tu,
            self.wall_count as i32,
            self.match_status as i32,
            self.beacon_x,
            self.beacon_y,
            self.world_version as i32,
            self.terrain_version as i32,
            i32::from(self.rebuilt_flow_this_tick),
        ];
        visible
    }
}
