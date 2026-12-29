use ironstep_wasm_core::hash::{
    FNV1A_OFFSET_BASIS, StateDigest, fnv1a_i32, fnv1a_i32_slice, fnv1a_u32,
};
use ironstep_wasm_core::prng::Prng;
use ironstep_wasm_core::spatial::{
    COST_OPEN, COST_WALL, FlowField, Q10_SCALE, SpatialGrid, clamp_int,
};

pub const SNAPSHOT_HEADER_BYTES: usize = 48;

pub const ARENA_MATCH_ACTIVE: u8 = 0;
pub const ARENA_MATCH_COMPLETE: u8 = 1;

pub const ARENA_CMD_IMPULSE: i32 = 1;
pub const ARENA_CMD_TOGGLE_WALL: i32 = 2;
pub const ARENA_CMD_FINISH: i32 = 3;

pub const MAX_ENTITY_COUNT: usize = 65_535;
pub const MAX_GRID_DIM: usize = 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ArenaConfig {
    pub tick_hz: u8,
    pub player_count: u8,
    pub entity_count: u16,
    pub grid_width: u16,
    pub grid_height: u16,
    pub enable_spatial: bool,
}

impl ArenaConfig {
    pub fn validate(&self) -> Result<(), &'static str> {
        if self.tick_hz != 20 && self.tick_hz != 30 && self.tick_hz != 60 {
            return Err("invalid tick_hz");
        }
        if self.grid_width == 0
            || self.grid_height == 0
            || usize::from(self.grid_width) > MAX_GRID_DIM
            || usize::from(self.grid_height) > MAX_GRID_DIM
        {
            return Err("invalid grid dimensions");
        }
        if usize::from(self.entity_count) > MAX_ENTITY_COUNT {
            return Err("entity_count out of range");
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ArenaCommand {
    pub player_id: i32,
    pub kind: i32,
    pub arg_a: i32,
    pub arg_b: i32,
}

/// Pure deterministic Rust port of `BenchmarkArenaSim` (`packages/engine/benchmarks/chaosHarness.ts`).
pub struct ArenaSim {
    initialized: bool,
    seed: u32,
    cfg: ArenaConfig,
    tick: u32,
    branch_id: u32,
    status: u8,
    wall_toggle_count: u32,

    pos_x: Vec<i32>,
    pos_y: Vec<i32>,
    vel_x: Vec<i32>,
    vel_y: Vec<i32>,
    player_score: [i32; 4],

    flow_field: Option<FlowField>,
    spatial_grid: Option<SpatialGrid>,
    wall_mask: Vec<u8>,
    flow_dirty: bool,
    goal_cell_index: usize,
}

impl Default for ArenaSim {
    fn default() -> Self {
        Self::new()
    }
}

impl ArenaSim {
    pub fn new() -> Self {
        Self {
            initialized: false,
            seed: 1,
            cfg: ArenaConfig {
                tick_hz: 20,
                player_count: 2,
                entity_count: 0,
                grid_width: 1,
                grid_height: 1,
                enable_spatial: false,
            },
            tick: 0,
            branch_id: 0,
            status: ARENA_MATCH_ACTIVE,
            wall_toggle_count: 0,
            pos_x: Vec::new(),
            pos_y: Vec::new(),
            vel_x: Vec::new(),
            vel_y: Vec::new(),
            player_score: [0; 4],
            flow_field: None,
            spatial_grid: None,
            wall_mask: Vec::new(),
            flow_dirty: false,
            goal_cell_index: 0,
        }
    }

    pub fn is_initialized(&self) -> bool {
        self.initialized
    }

    pub fn max_snapshot_bytes(&self) -> usize {
        let wall_bytes = if self.cfg.enable_spatial {
            usize::from(self.cfg.grid_width) * usize::from(self.cfg.grid_height)
        } else {
            0
        };
        SNAPSHOT_HEADER_BYTES + usize::from(self.cfg.entity_count) * 16 + wall_bytes
    }

    pub fn init(&mut self, seed: u32, cfg: ArenaConfig) -> Result<(), &'static str> {
        cfg.validate()?;
        self.initialized = true;
        self.seed = seed;
        self.cfg = cfg;
        self.tick = 0;
        self.branch_id = 0;
        self.status = ARENA_MATCH_ACTIVE;
        self.wall_toggle_count = 0;
        self.player_score = [0; 4];

        let n = usize::from(cfg.entity_count);
        self.pos_x.resize(n, 0);
        self.pos_y.resize(n, 0);
        self.vel_x.resize(n, 0);
        self.vel_y.resize(n, 0);

        let mut rng = Prng::new(seed);
        let max_x = i32::from(cfg.grid_width).saturating_sub(1).max(2) * Q10_SCALE;
        let max_y = i32::from(cfg.grid_height).saturating_sub(1).max(2) * Q10_SCALE;
        for i in 0..n {
            self.pos_x[i] = rng.next_range(Q10_SCALE, max_x);
            self.pos_y[i] = rng.next_range(Q10_SCALE, max_y);
            self.vel_x[i] = rng.next_range(-64, 65);
            self.vel_y[i] = rng.next_range(-64, 65);
        }

        if cfg.enable_spatial {
            let gw = usize::from(cfg.grid_width);
            let gh = usize::from(cfg.grid_height);
            let cells = gw * gh;
            self.wall_mask = vec![0; cells];
            self.flow_field = Some(FlowField::new(gw, gh));
            self.spatial_grid = Some(SpatialGrid::new(gw, gh, n.max(1)));
            self.goal_cell_index = (gh >> 1) * gw + (gw >> 1);
            self.rebuild_flow_field();
        } else {
            self.wall_mask.clear();
            self.flow_field = None;
            self.spatial_grid = None;
            self.flow_dirty = false;
            self.goal_cell_index = 0;
        }

        Ok(())
    }

    fn rebuild_flow_field(&mut self) {
        if let Some(ff) = self.flow_field.as_mut() {
            for (dst, &wall) in ff.cost_field.iter_mut().zip(self.wall_mask.iter()) {
                *dst = if wall == 1 { COST_WALL } else { COST_OPEN };
            }
            ff.compute(&[self.goal_cell_index]);
            self.flow_dirty = false;
        }
    }

    pub fn seed_obstacle_mask(&mut self, obstacle_percent: i32) {
        if self.flow_field.is_none() {
            return;
        }
        let pct = clamp_int(obstacle_percent, 0, 100);
        let mut rng = Prng::new(self.seed ^ 0x4f42_5354);
        let goal = self.goal_cell_index;
        for (i, cell) in self.wall_mask.iter_mut().enumerate() {
            *cell = if i != goal && rng.next_range(0, 100) < pct {
                1
            } else {
                0
            };
        }
        self.rebuild_flow_field();
    }

    pub fn set_branch_id(&mut self, branch_id: u32) {
        self.branch_id = branch_id;
    }

    pub fn tick(&self) -> u32 {
        self.tick
    }

    pub fn step(&mut self, tick: u32, commands: &[ArenaCommand]) {
        self.tick = tick;
        let n = usize::from(self.cfg.entity_count);
        let gw = i32::from(self.cfg.grid_width);
        let gh = i32::from(self.cfg.grid_height);
        let gw_usize = usize::from(self.cfg.grid_width);
        let max_coord_x = (gw - 1).max(1) * Q10_SCALE;
        let max_coord_y = (gh - 1).max(1) * Q10_SCALE;

        for cmd in commands {
            let slot_idx = clamp_int(cmd.player_id.wrapping_sub(1), 0, 3) as usize;
            if cmd.kind == ARENA_CMD_IMPULSE {
                let abs_a = (i64::from(cmd.arg_a)).abs() as i32;
                let abs_b = (i64::from(cmd.arg_b)).abs() as i32;
                self.player_score[slot_idx] = self.player_score[slot_idx]
                    .wrapping_add(abs_a)
                    .wrapping_add(abs_b)
                    .wrapping_add(1);
                if n > 0 {
                    let target_idx = slot_idx % n;
                    self.vel_x[target_idx] =
                        clamp_int(self.vel_x[target_idx].wrapping_add(cmd.arg_a), -512, 512);
                    self.vel_y[target_idx] =
                        clamp_int(self.vel_y[target_idx].wrapping_add(cmd.arg_b), -512, 512);
                }
            } else if cmd.kind == ARENA_CMD_TOGGLE_WALL && self.flow_field.is_some() {
                let cx = clamp_int(cmd.arg_a, 1, (gw - 2).max(1)) as usize;
                let cy = clamp_int(cmd.arg_b, 1, (gh - 2).max(1)) as usize;
                let idx = cy * gw_usize + cx;
                if idx != self.goal_cell_index
                    && let Some(cell) = self.wall_mask.get_mut(idx)
                {
                    *cell = if *cell == 1 { 0 } else { 1 };
                    let next_wall = *cell;
                    if let Some(ff) = self.flow_field.as_mut() {
                        ff.set_cost_cell(idx, if next_wall == 1 { COST_WALL } else { COST_OPEN });
                    }
                    self.wall_toggle_count = self.wall_toggle_count.wrapping_add(1);
                    self.flow_dirty = true;
                }
            } else if cmd.kind == ARENA_CMD_FINISH {
                self.status = ARENA_MATCH_COMPLETE;
            }
        }

        if self.flow_dirty {
            if let Some(ff) = self.flow_field.as_mut() {
                let _ = ff.update_dirty(&[self.goal_cell_index]);
            }
            self.flow_dirty = false;
        }

        if let Some(sg) = self.spatial_grid.as_mut()
            && n > 0
        {
            sg.rebuild(&self.pos_x, &self.pos_y, n);
        }

        let speed_shift: u32 = match self.cfg.tick_hz {
            60 => 5,
            30 => 4,
            _ => 3,
        };
        let max_tile_x = gw - 1;
        let max_tile_y = gh - 1;
        let mut query_out = [0i32; 16];

        let ff = self.flow_field.as_ref();
        let sg = self.spatial_grid.as_ref();
        let pos_x = &mut self.pos_x;
        let pos_y = &mut self.pos_y;
        let vel_x = &mut self.vel_x;
        let vel_y = &mut self.vel_y;

        for i in 0..n {
            let mut vx = vel_x[i];
            let mut vy = vel_y[i];
            let mut px = pos_x[i];
            let mut py = pos_y[i];

            if let Some(flow) = ff {
                let tx = clamp_int(px >> 10, 0, max_tile_x);
                let ty = clamp_int(py >> 10, 0, max_tile_y);
                if let Some((sx, sy)) = flow.sample_vector_q10(tx, ty) {
                    vx = (vx.wrapping_mul(7).wrapping_add(sx >> speed_shift)) >> 3;
                    vy = (vy.wrapping_mul(7).wrapping_add(sy >> speed_shift)) >> 3;
                }
            }

            if let Some(grid) = sg {
                let hits = grid.query_radius(px, py, Q10_SCALE, pos_x, pos_y, &mut query_out);
                if hits > 1 {
                    let other = if query_out[0] == i as i32 {
                        query_out[1]
                    } else {
                        query_out[0]
                    } as usize;
                    let dx = px.wrapping_sub(pos_x[other]);
                    let dy = py.wrapping_sub(pos_y[other]);
                    vx = vx.wrapping_add(if dx >= 0 { 4 } else { -4 });
                    vy = vy.wrapping_add(if dy >= 0 { 4 } else { -4 });
                }
            }

            px = clamp_int(px.wrapping_add(vx), 0, max_coord_x);
            py = clamp_int(py.wrapping_add(vy), 0, max_coord_y);
            if px == 0 || px == max_coord_x {
                vx = vx.wrapping_neg();
            }
            if py == 0 || py == max_coord_y {
                vy = vy.wrapping_neg();
            }

            pos_x[i] = px;
            pos_y[i] = py;
            vel_x[i] = vx;
            vel_y[i] = vy;
        }
    }

    pub fn hash(&self) -> StateDigest {
        let mut h_clock = fnv1a_u32(FNV1A_OFFSET_BASIS, self.tick);
        h_clock = fnv1a_u32(h_clock, self.seed);
        h_clock = fnv1a_u32(h_clock, u32::from(self.status));

        let mut h_actors = fnv1a_i32_slice(&self.pos_x, FNV1A_OFFSET_BASIS);
        h_actors = fnv1a_i32_slice(&self.pos_y, h_actors);
        h_actors = fnv1a_i32_slice(&self.vel_x, h_actors);
        h_actors = fnv1a_i32_slice(&self.vel_y, h_actors);

        let mut h_spatial = fnv1a_u32(FNV1A_OFFSET_BASIS, self.wall_toggle_count);
        if let Some(ff) = &self.flow_field {
            h_spatial = fnv1a_u32(h_spatial, ff.hash());
        }

        let h_scores = fnv1a_i32_slice(&self.player_score, FNV1A_OFFSET_BASIS);

        let mut h_meta = fnv1a_u32(FNV1A_OFFSET_BASIS, u32::from(self.cfg.tick_hz));
        h_meta = fnv1a_u32(h_meta, u32::from(self.cfg.entity_count));
        h_meta = fnv1a_i32(h_meta, i32::from(self.cfg.grid_width));
        h_meta = fnv1a_i32(h_meta, i32::from(self.cfg.grid_height));

        StateDigest::from_slots(h_clock, h_actors, h_spatial, h_scores, h_meta)
    }

    pub fn serialize_into(&self, dest: &mut [u8]) -> Result<usize, &'static str> {
        let wall_bytes = if self.cfg.enable_spatial {
            self.wall_mask.len()
        } else {
            0
        };
        let n = usize::from(self.cfg.entity_count);
        let needed = SNAPSHOT_HEADER_BYTES + n * 16 + wall_bytes;
        if dest.len() < needed {
            return Err("snapshot destination buffer too small");
        }

        dest[0..4].copy_from_slice(&self.seed.to_le_bytes());
        dest[4..8].copy_from_slice(&self.tick.to_le_bytes());
        dest[8..12].copy_from_slice(&self.branch_id.to_le_bytes());
        dest[12] = self.cfg.tick_hz;
        dest[13] = self.cfg.player_count;
        dest[14..16].copy_from_slice(&self.cfg.entity_count.to_le_bytes());
        dest[16..18].copy_from_slice(&self.cfg.grid_width.to_le_bytes());
        dest[18..20].copy_from_slice(&self.cfg.grid_height.to_le_bytes());
        dest[20] = u8::from(self.cfg.enable_spatial);
        dest[21] = self.status;
        dest[22..24].copy_from_slice(&0u16.to_le_bytes());
        dest[24..28].copy_from_slice(&self.wall_toggle_count.to_le_bytes());
        dest[28..32].copy_from_slice(&(wall_bytes as u32).to_le_bytes());
        dest[32..36].copy_from_slice(&self.player_score[0].to_le_bytes());
        dest[36..40].copy_from_slice(&self.player_score[1].to_le_bytes());
        dest[40..44].copy_from_slice(&self.player_score[2].to_le_bytes());
        dest[44..48].copy_from_slice(&self.player_score[3].to_le_bytes());

        let mut offset = SNAPSHOT_HEADER_BYTES;
        for i in 0..n {
            dest[offset..offset + 4].copy_from_slice(&self.pos_x[i].to_le_bytes());
            dest[offset + 4..offset + 8].copy_from_slice(&self.pos_y[i].to_le_bytes());
            dest[offset + 8..offset + 12].copy_from_slice(&self.vel_x[i].to_le_bytes());
            dest[offset + 12..offset + 16].copy_from_slice(&self.vel_y[i].to_le_bytes());
            offset += 16;
        }

        if wall_bytes > 0 {
            dest[offset..offset + wall_bytes].copy_from_slice(&self.wall_mask);
            offset += wall_bytes;
        }

        Ok(offset)
    }

    pub fn deserialize_in_place(&mut self, src: &[u8]) -> Result<(), &'static str> {
        if src.len() < SNAPSHOT_HEADER_BYTES {
            return Err("snapshot buffer too short");
        }

        let seed = read_u32_le(src, 0);
        let tick = read_u32_le(src, 4);
        let branch_id = read_u32_le(src, 8);
        let tick_hz = src[12];
        let player_count = src[13];
        let entity_count = read_u16_le(src, 14);
        let grid_width = read_u16_le(src, 16);
        let grid_height = read_u16_le(src, 18);
        let enable_spatial = src[20] == 1;
        let status_raw = src[21];
        let wall_toggle_count = read_u32_le(src, 24);
        let wall_bytes = read_u32_le(src, 28) as usize;

        let next_cfg = ArenaConfig {
            tick_hz,
            player_count,
            entity_count,
            grid_width,
            grid_height,
            enable_spatial,
        };
        next_cfg.validate()?;

        let expected_wall_bytes = if enable_spatial {
            usize::from(grid_width) * usize::from(grid_height)
        } else {
            0
        };
        if enable_spatial && wall_bytes != 0 && wall_bytes != expected_wall_bytes {
            return Err("snapshot wall_bytes mismatch");
        }

        let n = usize::from(entity_count);
        let expected_total = SNAPSHOT_HEADER_BYTES
            .checked_add(n.checked_mul(16).ok_or("snapshot size overflow")?)
            .and_then(|v| v.checked_add(if enable_spatial { wall_bytes } else { 0 }))
            .ok_or("snapshot size overflow")?;
        if src.len() < expected_total {
            return Err("snapshot payload truncated");
        }

        let same_shape = self.initialized
            && self.pos_x.len() == n
            && self.cfg.grid_width == grid_width
            && self.cfg.grid_height == grid_height
            && self.cfg.enable_spatial == enable_spatial;

        if !same_shape {
            self.init(seed, next_cfg)?;
        }

        self.seed = seed;
        self.tick = tick;
        self.branch_id = branch_id;
        self.cfg = next_cfg;
        self.status = if status_raw == ARENA_MATCH_COMPLETE {
            ARENA_MATCH_COMPLETE
        } else {
            ARENA_MATCH_ACTIVE
        };
        self.wall_toggle_count = wall_toggle_count;
        self.player_score[0] = read_i32_le(src, 32);
        self.player_score[1] = read_i32_le(src, 36);
        self.player_score[2] = read_i32_le(src, 40);
        self.player_score[3] = read_i32_le(src, 44);

        let mut offset = SNAPSHOT_HEADER_BYTES;
        for i in 0..n {
            self.pos_x[i] = read_i32_le(src, offset);
            self.pos_y[i] = read_i32_le(src, offset + 4);
            self.vel_x[i] = read_i32_le(src, offset + 8);
            self.vel_y[i] = read_i32_le(src, offset + 12);
            offset += 16;
        }

        if enable_spatial && wall_bytes > 0 {
            let slice = &src[offset..offset + wall_bytes];
            let changed = !same_shape || self.wall_mask.as_slice() != slice;
            if changed {
                self.wall_mask.copy_from_slice(slice);
                self.rebuild_flow_field();
            }
        }

        Ok(())
    }
}

#[inline]
fn read_u16_le(src: &[u8], offset: usize) -> u16 {
    u16::from_le_bytes([src[offset], src[offset + 1]])
}

#[inline]
fn read_u32_le(src: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes([
        src[offset],
        src[offset + 1],
        src[offset + 2],
        src[offset + 3],
    ])
}

#[inline]
fn read_i32_le(src: &[u8], offset: usize) -> i32 {
    i32::from_le_bytes([
        src[offset],
        src[offset + 1],
        src[offset + 2],
        src[offset + 3],
    ])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replay_twice_and_snapshot_roundtrip_are_bit_exact() {
        let cfg = ArenaConfig {
            tick_hz: 20,
            player_count: 4,
            entity_count: 128,
            grid_width: 32,
            grid_height: 32,
            enable_spatial: true,
        };
        let mut a = ArenaSim::new();
        let mut b = ArenaSim::new();
        a.init(0x5eed_cafe, cfg).unwrap();
        b.init(0x5eed_cafe, cfg).unwrap();
        a.seed_obstacle_mask(12);
        b.seed_obstacle_mask(12);
        assert_eq!(a.hash(), b.hash());

        let mut snap = vec![0u8; a.max_snapshot_bytes()];
        let mut snap_at_100 = Vec::new();
        let mut digest_at_100 = a.hash();

        for tick in 1..=200u32 {
            let cmds = if tick % 17 == 0 {
                vec![ArenaCommand {
                    player_id: ((tick % 4) + 1) as i32,
                    kind: ARENA_CMD_TOGGLE_WALL,
                    arg_a: ((tick * 3) % 28 + 2) as i32,
                    arg_b: ((tick * 5) % 28 + 2) as i32,
                }]
            } else if tick % 5 == 0 {
                vec![ArenaCommand {
                    player_id: ((tick % 4) + 1) as i32,
                    kind: ARENA_CMD_IMPULSE,
                    arg_a: 12,
                    arg_b: -8,
                }]
            } else {
                Vec::new()
            };
            a.step(tick, &cmds);
            b.step(tick, &cmds);
            if tick == 100 {
                let len = a.serialize_into(&mut snap).unwrap();
                snap_at_100 = snap[..len].to_vec();
                digest_at_100 = a.hash();
            }
        }
        assert_eq!(a.hash(), b.hash());

        let mut restored = ArenaSim::new();
        restored.deserialize_in_place(&snap_at_100).unwrap();
        assert_eq!(restored.hash(), digest_at_100);
        for tick in 101..=200u32 {
            let cmds = if tick % 17 == 0 {
                vec![ArenaCommand {
                    player_id: ((tick % 4) + 1) as i32,
                    kind: ARENA_CMD_TOGGLE_WALL,
                    arg_a: ((tick * 3) % 28 + 2) as i32,
                    arg_b: ((tick * 5) % 28 + 2) as i32,
                }]
            } else if tick % 5 == 0 {
                vec![ArenaCommand {
                    player_id: ((tick % 4) + 1) as i32,
                    kind: ARENA_CMD_IMPULSE,
                    arg_a: 12,
                    arg_b: -8,
                }]
            } else {
                Vec::new()
            };
            restored.step(tick, &cmds);
        }
        assert_eq!(restored.hash(), a.hash());
    }
}
