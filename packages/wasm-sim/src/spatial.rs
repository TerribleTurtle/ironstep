use crate::hash::{FNV1A_OFFSET_BASIS, fnv1a_bytes, fnv1a_u32, fnv1a_u32_slice};

pub const Q10_SHIFT: u32 = 10;
pub const Q10_SCALE: i32 = 1024;

pub const COST_OPEN: u8 = 1;
pub const COST_OBSTACLE: u8 = 24;
pub const COST_WALL: u8 = 55;
pub const COST_IMPASSABLE: u8 = 255;
pub const CORNER_BLOCK_COST: u8 = COST_OBSTACLE;
pub const INTEGRATION_UNREACHABLE: u32 = 0xffff_ffff;
pub const DIR_NONE: u8 = 255;

pub const DIR8_DX: [i32; 8] = [0, 1, 0, -1, 1, 1, -1, -1];
pub const DIR8_DY: [i32; 8] = [-1, 0, 1, 0, -1, 1, 1, -1];
pub const DIR8_STEP_COST: [u32; 8] = [10, 10, 10, 10, 14, 14, 14, 14];
pub const DIR8_VX_Q10: [i32; 8] = [0, 1024, 0, -1024, 724, 724, -724, -724];
pub const DIR8_VY_Q10: [i32; 8] = [-1024, 0, 1024, 0, -724, 724, 724, -724];

#[inline]
pub fn clamp_int(value: i32, min: i32, max: i32) -> i32 {
    if value < min {
        min
    } else if value > max {
        max
    } else {
        value
    }
}

/// Multi-goal octile Dijkstra flow field matching `@terribleturtles/ironstep/spatial` `FlowField`.
pub struct FlowField {
    pub width: usize,
    pub height: usize,
    pub size: usize,
    pub corner_block_cost: u8,
    pub cost_field: Vec<u8>,
    pub integration_field: Vec<u32>,
    pub flow_dir: Vec<u8>,

    heap_cost: Vec<u32>,
    heap_cell: Vec<i32>,
    heap_pos: Vec<i32>,
    heap_size: usize,
}

impl FlowField {
    pub fn new(width: usize, height: usize) -> Self {
        let size = width * height;
        Self {
            width,
            height,
            size,
            corner_block_cost: CORNER_BLOCK_COST,
            cost_field: vec![COST_OPEN; size],
            integration_field: vec![INTEGRATION_UNREACHABLE; size],
            flow_dir: vec![DIR_NONE; size],
            heap_cost: vec![0; size],
            heap_cell: vec![0; size],
            heap_pos: vec![-1; size],
            heap_size: 0,
        }
    }

    #[inline]
    pub fn sample_vector_q10(&self, x: i32, y: i32) -> Option<(i32, i32)> {
        if x < 0 || x >= self.width as i32 || y < 0 || y >= self.height as i32 {
            return None;
        }
        let dir = self.flow_dir[(y as usize) * self.width + (x as usize)];
        if dir == DIR_NONE || dir > 7 {
            return None;
        }
        let idx = usize::from(dir);
        Some((DIR8_VX_Q10[idx], DIR8_VY_Q10[idx]))
    }

    pub fn compute(&mut self, goal_cells: &[usize]) {
        let width = self.width;
        let height = self.height;
        let w_i32 = width as i32;
        let h_i32 = height as i32;
        let corner_block_cost = self.corner_block_cost;

        self.integration_field.fill(INTEGRATION_UNREACHABLE);
        self.flow_dir.fill(DIR_NONE);
        self.heap_pos.fill(-1);
        self.heap_size = 0;

        for &cell in goal_cells {
            if cell >= self.size {
                continue;
            }
            if self.cost_field[cell] == COST_IMPASSABLE {
                continue;
            }
            if self.integration_field[cell] != 0 {
                self.integration_field[cell] = 0;
                self.push_or_decrease(cell as i32, 0);
            }
        }

        while self.heap_size > 0 {
            let cur_cell = self.pop_min_cell() as usize;
            let cur_cost = self.integration_field[cur_cell];
            if cur_cost == INTEGRATION_UNREACHABLE {
                continue;
            }

            let cx = (cur_cell % width) as i32;
            let cy = (cur_cell / width) as i32;
            let row_offset = (cy as usize) * width;

            for dir in 0..8usize {
                let nx = cx + DIR8_DX[dir];
                let ny = cy + DIR8_DY[dir];
                if nx < 0 || nx >= w_i32 || ny < 0 || ny >= h_i32 {
                    continue;
                }

                let nx_u = nx as usize;
                let ny_u = ny as usize;
                let n_cell = ny_u * width + nx_u;
                let raw_tile_cost = self.cost_field[n_cell];
                if raw_tile_cost == COST_IMPASSABLE {
                    continue;
                }
                let tile_cost = if raw_tile_cost == 0 {
                    COST_OPEN
                } else {
                    raw_tile_cost
                };

                if dir >= 4 {
                    let flank_x = self.cost_field[row_offset + nx_u];
                    let flank_y = self.cost_field[ny_u * width + (cx as usize)];
                    if flank_x >= corner_block_cost || flank_y >= corner_block_cost {
                        continue;
                    }
                }

                let edge_cost = u64::from(tile_cost) * u64::from(DIR8_STEP_COST[dir]);
                let next_cost_u64 = u64::from(cur_cost) + edge_cost;
                if next_cost_u64 >= u64::from(INTEGRATION_UNREACHABLE) {
                    continue;
                }
                let next_cost = next_cost_u64 as u32;

                if next_cost < self.integration_field[n_cell] {
                    self.integration_field[n_cell] = next_cost;
                    self.push_or_decrease(n_cell as i32, next_cost);
                }
            }
        }

        self.compute_directions();
    }

    fn compute_directions(&mut self) {
        let width = self.width;
        let height = self.height;
        let w_i32 = width as i32;
        let h_i32 = height as i32;
        let corner_block_cost = self.corner_block_cost;
        let cost_field = &self.cost_field;
        let integration = &self.integration_field;
        let flow_dir = &mut self.flow_dir;

        for y in 0..height {
            let row_offset = y * width;
            let y_i32 = y as i32;
            for x in 0..width {
                let cell = row_offset + x;
                let cur_int = integration[cell];
                if cost_field[cell] == COST_IMPASSABLE
                    || cur_int == INTEGRATION_UNREACHABLE
                    || cur_int == 0
                {
                    flow_dir[cell] = DIR_NONE;
                    continue;
                }

                let x_i32 = x as i32;
                let mut best_dir = DIR_NONE;
                let mut best_int = cur_int;

                for dir in 0..8usize {
                    let nx = x_i32 + DIR8_DX[dir];
                    let ny = y_i32 + DIR8_DY[dir];
                    if nx < 0 || nx >= w_i32 || ny < 0 || ny >= h_i32 {
                        continue;
                    }
                    let nx_u = nx as usize;
                    let ny_u = ny as usize;
                    if dir >= 4 {
                        let flank_x = cost_field[row_offset + nx_u];
                        let flank_y = cost_field[ny_u * width + x];
                        if flank_x >= corner_block_cost || flank_y >= corner_block_cost {
                            continue;
                        }
                    }

                    let n_int = integration[ny_u * width + nx_u];
                    if n_int < best_int {
                        best_int = n_int;
                        best_dir = dir as u8;
                    }
                }

                flow_dir[cell] = best_dir;
            }
        }
    }

    #[inline]
    fn push_or_decrease(&mut self, cell: i32, cost: u32) {
        let cell_u = cell as usize;
        let existing = self.heap_pos[cell_u];
        if existing != -1 {
            let idx = existing as usize;
            self.heap_cost[idx] = cost;
            self.sift_up(idx);
            return;
        }

        let idx = self.heap_size;
        self.heap_size = idx + 1;
        self.heap_cost[idx] = cost;
        self.heap_cell[idx] = cell;
        self.heap_pos[cell_u] = idx as i32;
        self.sift_up(idx);
    }

    #[inline]
    fn pop_min_cell(&mut self) -> i32 {
        let min_cell = self.heap_cell[0];
        self.heap_pos[min_cell as usize] = -1;

        let last_idx = self.heap_size - 1;
        self.heap_size = last_idx;
        if last_idx > 0 {
            let moved_cost = self.heap_cost[last_idx];
            let moved_cell = self.heap_cell[last_idx];
            self.heap_cost[0] = moved_cost;
            self.heap_cell[0] = moved_cell;
            self.heap_pos[moved_cell as usize] = 0;
            self.sift_down(0);
        }

        min_cell
    }

    #[inline]
    fn is_less(&self, idx_a: usize, idx_b: usize) -> bool {
        let cost_a = self.heap_cost[idx_a];
        let cost_b = self.heap_cost[idx_b];
        if cost_a != cost_b {
            return cost_a < cost_b;
        }
        self.heap_cell[idx_a] < self.heap_cell[idx_b]
    }

    #[inline]
    fn swap_heap(&mut self, idx_a: usize, idx_b: usize) {
        let cost_a = self.heap_cost[idx_a];
        let cell_a = self.heap_cell[idx_a];
        let cost_b = self.heap_cost[idx_b];
        let cell_b = self.heap_cell[idx_b];

        self.heap_cost[idx_a] = cost_b;
        self.heap_cell[idx_a] = cell_b;
        self.heap_pos[cell_b as usize] = idx_a as i32;

        self.heap_cost[idx_b] = cost_a;
        self.heap_cell[idx_b] = cell_a;
        self.heap_pos[cell_a as usize] = idx_b as i32;
    }

    #[inline]
    fn sift_up(&mut self, mut idx: usize) {
        while idx > 0 {
            let parent = (idx - 1) >> 1;
            if !self.is_less(idx, parent) {
                break;
            }
            self.swap_heap(idx, parent);
            idx = parent;
        }
    }

    #[inline]
    fn sift_down(&mut self, mut idx: usize) {
        let size = self.heap_size;
        loop {
            let left = (idx << 1) + 1;
            if left >= size {
                break;
            }
            let right = left + 1;
            let mut smallest = left;
            if right < size && self.is_less(right, left) {
                smallest = right;
            }
            if !self.is_less(smallest, idx) {
                break;
            }
            self.swap_heap(idx, smallest);
            idx = smallest;
        }
    }

    pub fn hash(&self) -> u32 {
        let mut h = FNV1A_OFFSET_BASIS;
        h = fnv1a_u32(h, self.width as u32);
        h = fnv1a_u32(h, self.height as u32);
        h = fnv1a_bytes(&self.cost_field, h);
        h = fnv1a_u32_slice(&self.integration_field, h);
        h = fnv1a_bytes(&self.flow_dir, h);
        h
    }
}

/// 0-GC uniform spatial grid built via counting sort + exclusive prefix sum,
/// matching `@terribleturtles/ironstep/spatial` `SpatialGrid`.
pub struct SpatialGrid {
    pub width: usize,
    pub height: usize,
    pub cell_count: usize,
    pub cell_shift: u32,

    unit_cell: Vec<i32>,
    cell_counts: Vec<i32>,
    cell_start: Vec<i32>,
    cell_cursor: Vec<i32>,
    sorted_unit_ids: Vec<i32>,
}

impl SpatialGrid {
    pub fn new(width: usize, height: usize, max_units: usize) -> Self {
        let cell_count = width * height;
        Self {
            width,
            height,
            cell_count,
            cell_shift: Q10_SHIFT,
            unit_cell: vec![0; max_units],
            cell_counts: vec![0; cell_count],
            cell_start: vec![0; cell_count + 1],
            cell_cursor: vec![0; cell_count],
            sorted_unit_ids: vec![0; max_units],
        }
    }

    pub fn rebuild(&mut self, pos_x: &[i32], pos_y: &[i32], active_count: usize) {
        let width = self.width;
        let max_cx = (width - 1) as i32;
        let max_cy = (self.height - 1) as i32;
        let shift = self.cell_shift;

        self.cell_counts.fill(0);

        for i in 0..active_count {
            let cx = clamp_int(pos_x[i] >> shift, 0, max_cx) as usize;
            let cy = clamp_int(pos_y[i] >> shift, 0, max_cy) as usize;
            let cell = cy * width + cx;
            self.unit_cell[i] = cell as i32;
            self.cell_counts[cell] += 1;
        }

        let mut running: i32 = 0;
        for c in 0..self.cell_count {
            self.cell_start[c] = running;
            self.cell_cursor[c] = running;
            running += self.cell_counts[c];
        }
        self.cell_start[self.cell_count] = running;

        for i in 0..active_count {
            let cell = self.unit_cell[i] as usize;
            let dst = self.cell_cursor[cell] as usize;
            self.sorted_unit_ids[dst] = i as i32;
            self.cell_cursor[cell] = (dst + 1) as i32;
        }
    }

    #[inline]
    pub fn query_radius(
        &self,
        center_x: i32,
        center_y: i32,
        radius_q10: i32,
        pos_x: &[i32],
        pos_y: &[i32],
        out_unit_ids: &mut [i32],
    ) -> usize {
        if radius_q10 < 0 || out_unit_ids.is_empty() {
            return 0;
        }

        let shift = self.cell_shift;
        let width = self.width;
        let max_cx_bound = (width - 1) as i32;
        let max_cy_bound = (self.height - 1) as i32;
        let min_cx =
            clamp_int(center_x.wrapping_sub(radius_q10) >> shift, 0, max_cx_bound) as usize;
        let max_cx =
            clamp_int(center_x.wrapping_add(radius_q10) >> shift, 0, max_cx_bound) as usize;
        let min_cy =
            clamp_int(center_y.wrapping_sub(radius_q10) >> shift, 0, max_cy_bound) as usize;
        let max_cy =
            clamp_int(center_y.wrapping_add(radius_q10) >> shift, 0, max_cy_bound) as usize;

        let r64 = i64::from(radius_q10);
        let radius_sq = r64 * r64;
        let limit = out_unit_ids.len();
        let cx64 = i64::from(center_x);
        let cy64 = i64::from(center_y);
        let mut found = 0usize;

        for cy in min_cy..=max_cy {
            let row_offset = cy * width;
            for cx in min_cx..=max_cx {
                let cell = row_offset + cx;
                let start = self.cell_start[cell] as usize;
                let end = self.cell_start[cell + 1] as usize;
                for &uid_i32 in &self.sorted_unit_ids[start..end] {
                    let uid = uid_i32 as usize;
                    let dx = i64::from(pos_x[uid]) - cx64;
                    let dy = i64::from(pos_y[uid]) - cy64;
                    if dx * dx + dy * dy <= radius_sq {
                        out_unit_ids[found] = uid_i32;
                        found += 1;
                        if found >= limit {
                            return found;
                        }
                    }
                }
            }
        }

        found
    }
}
