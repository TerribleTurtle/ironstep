use crate::hash::{FNV1A_OFFSET_BASIS, fnv1a_bytes, fnv1a_u32, fnv1a_u32_slice};

pub const Q10_SHIFT: u32 = 10;
pub const Q10_SCALE: i32 = 1024;
pub const Q10_HALF: i32 = 512;

pub const COST_OPEN: u8 = 1;
pub const COST_OBSTACLE: u8 = 24;
pub const COST_WALL: u8 = 55;
pub const COST_IMPASSABLE: u8 = 255;
pub const CORNER_BLOCK_COST: u8 = COST_OBSTACLE;
pub const INTEGRATION_UNREACHABLE: u32 = 0xffff_ffff;
pub const DIR_NONE: u8 = 255;

const FLAG_DIRTY: u8 = 0x01;
const FLAG_INVALID: u8 = 0x02;
const FLAG_DIR_TOUCHED: u8 = 0x04;
const FLAG_GOAL: u8 = 0x08;
const FLAG_GOAL_SEEN: u8 = 0x10;

pub const DIR8_DX: [i32; 8] = [0, 1, 0, -1, 1, 1, -1, -1];
pub const DIR8_DY: [i32; 8] = [-1, 0, 1, 0, -1, 1, 1, -1];
pub const DIR8_STEP_COST: [u32; 8] = [10, 10, 10, 10, 14, 14, 14, 14];
pub const DIR8_VX_Q10: [i32; 8] = [0, 1024, 0, -1024, 724, 724, -724, -724];
pub const DIR8_VY_Q10: [i32; 8] = [-1024, 0, 1024, 0, -724, 724, 724, -724];

const QSIN: [i16; 65] = [
    0, 25, 50, 75, 100, 125, 150, 175, 200, 224, 249, 273, 297, 321, 345, 369, 392, 415, 438, 460,
    483, 505, 526, 548, 569, 590, 610, 630, 650, 669, 688, 706, 724, 742, 759, 775, 792, 807, 822,
    837, 851, 865, 878, 891, 903, 915, 926, 936, 946, 955, 964, 972, 980, 987, 993, 999, 1004,
    1009, 1013, 1016, 1019, 1021, 1023, 1024, 1024,
];

#[inline]
pub fn sin_q10(angle: usize) -> i32 {
    let a = angle & 255;
    if a < 64 {
        i32::from(QSIN[a])
    } else if a < 128 {
        i32::from(QSIN[128 - a])
    } else if a < 192 {
        -i32::from(QSIN[a - 128])
    } else {
        -i32::from(QSIN[256 - a])
    }
}

#[inline]
pub fn cos_q10(angle: usize) -> i32 {
    sin_q10((angle + 64) & 255)
}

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

#[inline]
pub fn mul_q10(a: i32, b: i32) -> i32 {
    ((i64::from(a) * i64::from(b)) / i64::from(Q10_SCALE)) as i32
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

    dirty_cells: Vec<i32>,
    invalid_queue: Vec<i32>,
    touched_for_dir: Vec<i32>,
    cell_flags: Vec<u8>,
    dirty_count: usize,
    full_dirty: bool,
    has_computed: bool,
    last_goals: Vec<usize>,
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
            dirty_cells: vec![0; size],
            invalid_queue: vec![0; size],
            touched_for_dir: vec![0; size],
            cell_flags: vec![0; size],
            dirty_count: 0,
            full_dirty: false,
            has_computed: false,
            last_goals: Vec::new(),
        }
    }

    #[inline]
    pub fn set_cost_cell(&mut self, cell: usize, cost: u8) {
        if cell >= self.size {
            return;
        }
        let eff = if cost == 0 { COST_OPEN } else { cost };
        if self.cost_field[cell] != eff {
            self.cost_field[cell] = eff;
            self.mark_dirty_cell(cell);
        }
    }

    #[inline]
    pub fn mark_dirty_cell(&mut self, cell: usize) {
        if !self.has_computed || self.full_dirty || cell >= self.size {
            return;
        }
        let flags = self.cell_flags[cell];
        if (flags & FLAG_DIRTY) == 0 {
            self.cell_flags[cell] = flags | FLAG_DIRTY;
            self.dirty_cells[self.dirty_count] = cell as i32;
            self.dirty_count += 1;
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

    #[inline]
    pub fn sample_q10(&self, x: i32, y: i32) -> (i32, i32) {
        self.sample_vector_q10(x, y).unwrap_or((0, 0))
    }

    pub fn compute(&mut self, goal_cells: &[usize]) {
        for &g in &self.last_goals {
            self.cell_flags[g] &= !FLAG_GOAL;
        }
        for i in 0..self.dirty_count {
            let d = self.dirty_cells[i] as usize;
            self.cell_flags[d] &= !FLAG_DIRTY;
        }
        self.dirty_count = 0;
        self.full_dirty = false;
        self.last_goals.clear();

        self.integration_field.fill(INTEGRATION_UNREACHABLE);
        self.flow_dir.fill(DIR_NONE);
        self.heap_pos.fill(-1);
        self.heap_size = 0;

        for &cell in goal_cells {
            if cell >= self.size {
                continue;
            }
            if (self.cell_flags[cell] & FLAG_GOAL) == 0 {
                self.cell_flags[cell] |= FLAG_GOAL;
                self.last_goals.push(cell);
            }
            if self.cost_field[cell] == COST_IMPASSABLE {
                continue;
            }
            if self.integration_field[cell] != 0 {
                self.integration_field[cell] = 0;
                self.push_or_decrease(cell as i32, 0);
            }
        }

        let _ = self.run_dijkstra(false, 0);
        for c in 0..self.size {
            self.compute_direction_for_cell(c);
        }
        self.has_computed = true;
    }

    pub fn update_dirty(&mut self, goals: &[usize]) -> usize {
        if !self.has_computed || !self.goals_match_current(goals) {
            self.compute(goals);
            return self.size;
        }
        if self.full_dirty || self.dirty_count >= (self.size >> 2) {
            self.compute(goals);
            return self.size;
        }
        let dirty_count = self.dirty_count;
        if dirty_count == 0 {
            return 0;
        }

        let (w, h) = (self.width, self.height);
        let (wi, hi) = (w as i32, h as i32);
        let mut inv_head = 0usize;
        let mut inv_tail = 0usize;
        let mut touched_dir_count = 0usize;

        for i in 0..dirty_count {
            let cell = self.dirty_cells[i] as usize;
            Self::mark_dir_3x3(
                w,
                h,
                cell,
                &mut self.cell_flags,
                &mut self.touched_for_dir,
                &mut touched_dir_count,
            );
            let flags = self.cell_flags[cell];
            let is_goal = (flags & FLAG_GOAL) != 0;
            let is_passable = self.cost_field[cell] != COST_IMPASSABLE;
            if is_goal && is_passable {
                self.integration_field[cell] = 0;
            } else if self.integration_field[cell] != INTEGRATION_UNREACHABLE {
                self.integration_field[cell] = INTEGRATION_UNREACHABLE;
                if (flags & FLAG_INVALID) == 0 {
                    self.cell_flags[cell] = flags | FLAG_INVALID;
                    self.invalid_queue[inv_tail] = cell as i32;
                    inv_tail += 1;
                }
            }
        }

        for i in 0..dirty_count {
            let cell = self.dirty_cells[i] as usize;
            let (cx, cy) = ((cell % w) as i32, (cell / w) as i32);
            for dir in 0..8usize {
                let (nx, ny) = (cx + DIR8_DX[dir], cy + DIR8_DY[dir]);
                if nx < 0 || nx >= wi || ny < 0 || ny >= hi {
                    continue;
                }
                let nc = (ny as usize) * w + (nx as usize);
                let ni = self.integration_field[nc];
                if ni == INTEGRATION_UNREACHABLE || ni == 0 {
                    continue;
                }
                if !self.has_valid_support(nc) {
                    self.integration_field[nc] = INTEGRATION_UNREACHABLE;
                    let nf = self.cell_flags[nc];
                    if (nf & FLAG_INVALID) == 0 {
                        self.cell_flags[nc] = nf | FLAG_INVALID;
                        self.invalid_queue[inv_tail] = nc as i32;
                        inv_tail += 1;
                    }
                }
            }
        }

        while inv_head < inv_tail {
            let u = self.invalid_queue[inv_head] as usize;
            inv_head += 1;
            Self::mark_dir_3x3(
                w,
                h,
                u,
                &mut self.cell_flags,
                &mut self.touched_for_dir,
                &mut touched_dir_count,
            );
            let (ux, uy) = ((u % w) as i32, (u / w) as i32);
            for dir in 0..8usize {
                let (nx, ny) = (ux + DIR8_DX[dir], uy + DIR8_DY[dir]);
                if nx < 0 || nx >= wi || ny < 0 || ny >= hi {
                    continue;
                }
                let nc = (ny as usize) * w + (nx as usize);
                let ni = self.integration_field[nc];
                if ni == INTEGRATION_UNREACHABLE || ni == 0 {
                    continue;
                }
                if !self.has_valid_support(nc) {
                    self.integration_field[nc] = INTEGRATION_UNREACHABLE;
                    let nf = self.cell_flags[nc];
                    if (nf & FLAG_INVALID) == 0 {
                        self.cell_flags[nc] = nf | FLAG_INVALID;
                        self.invalid_queue[inv_tail] = nc as i32;
                        inv_tail += 1;
                    }
                }
            }
        }

        self.heap_size = 0;
        for i in 0..dirty_count {
            let cell = self.dirty_cells[i] as usize;
            self.seed_boundary(cell);
        }
        for i in 0..inv_tail {
            let cell = self.invalid_queue[i] as usize;
            self.seed_boundary(cell);
        }

        touched_dir_count = self.run_dijkstra(true, touched_dir_count);

        for i in 0..touched_dir_count {
            let cell = self.touched_for_dir[i] as usize;
            self.compute_direction_for_cell(cell);
            self.cell_flags[cell] &= !FLAG_DIR_TOUCHED;
        }
        for i in 0..dirty_count {
            let cell = self.dirty_cells[i] as usize;
            self.cell_flags[cell] &= !FLAG_DIRTY;
        }
        for i in 0..inv_tail {
            let cell = self.invalid_queue[i] as usize;
            self.cell_flags[cell] &= !FLAG_INVALID;
        }
        self.dirty_count = 0;
        touched_dir_count
    }

    #[inline]
    fn mark_dir_3x3(
        w: usize,
        h: usize,
        cell: usize,
        cell_flags: &mut [u8],
        touched: &mut [i32],
        count: &mut usize,
    ) {
        if (cell_flags[cell] & FLAG_DIR_TOUCHED) == 0 {
            cell_flags[cell] |= FLAG_DIR_TOUCHED;
            touched[*count] = cell as i32;
            *count += 1;
        }
        let (cx, cy) = ((cell % w) as i32, (cell / w) as i32);
        let (wi, hi) = (w as i32, h as i32);
        for dir in 0..8usize {
            let (nx, ny) = (cx + DIR8_DX[dir], cy + DIR8_DY[dir]);
            if nx < 0 || nx >= wi || ny < 0 || ny >= hi {
                continue;
            }
            let nc = (ny as usize) * w + (nx as usize);
            if (cell_flags[nc] & FLAG_DIR_TOUCHED) == 0 {
                cell_flags[nc] |= FLAG_DIR_TOUCHED;
                touched[*count] = nc as i32;
                *count += 1;
            }
        }
    }

    fn seed_boundary(&mut self, cell: usize) {
        let cur_int = self.integration_field[cell];
        if cur_int != INTEGRATION_UNREACHABLE {
            self.push_or_decrease(cell as i32, cur_int);
        }
        let (w, h) = (self.width, self.height);
        let (cx, cy) = ((cell % w) as i32, (cell / w) as i32);
        let (wi, hi) = (w as i32, h as i32);
        for dir in 0..8usize {
            let (nx, ny) = (cx + DIR8_DX[dir], cy + DIR8_DY[dir]);
            if nx < 0 || nx >= wi || ny < 0 || ny >= hi {
                continue;
            }
            let nc = (ny as usize) * w + (nx as usize);
            let ni = self.integration_field[nc];
            if ni != INTEGRATION_UNREACHABLE {
                self.push_or_decrease(nc as i32, ni);
            }
        }
    }

    fn goals_match_current(&mut self, goals: &[usize]) -> bool {
        if goals.len() == 1 && self.last_goals.len() == 1 && goals[0] == self.last_goals[0] {
            return true;
        }
        let mut matched = 0usize;
        let mut all_valid = true;
        for &c in goals {
            if c >= self.size {
                continue;
            }
            let flags = self.cell_flags[c];
            if (flags & FLAG_GOAL) == 0 {
                all_valid = false;
                break;
            }
            if (flags & FLAG_GOAL_SEEN) == 0 {
                self.cell_flags[c] = flags | FLAG_GOAL_SEEN;
                matched += 1;
            }
        }
        for &c in goals {
            if c < self.size {
                self.cell_flags[c] &= !FLAG_GOAL_SEEN;
            }
        }
        all_valid && matched == self.last_goals.len()
    }

    fn has_valid_support(&self, cell: usize) -> bool {
        let raw_cost = self.cost_field[cell];
        if raw_cost == COST_IMPASSABLE {
            return false;
        }
        let cur_int = self.integration_field[cell];
        if cur_int == INTEGRATION_UNREACHABLE {
            return true;
        }
        if cur_int == 0 {
            return (self.cell_flags[cell] & FLAG_GOAL) != 0;
        }
        let (w, h) = (self.width, self.height);
        let (wi, hi) = (w as i32, h as i32);
        let (cx, cy) = ((cell % w) as i32, (cell / w) as i32);
        let row = (cy as usize) * w;
        let corner_block_cost = self.corner_block_cost;
        let tc = if raw_cost == 0 { COST_OPEN } else { raw_cost };
        for dir in 0..8usize {
            let (nx, ny) = (cx + DIR8_DX[dir], cy + DIR8_DY[dir]);
            if nx < 0 || nx >= wi || ny < 0 || ny >= hi {
                continue;
            }
            let (nxu, nyu) = (nx as usize, ny as usize);
            let nc = nyu * w + nxu;
            if self.cost_field[nc] == COST_IMPASSABLE {
                continue;
            }
            let ni = self.integration_field[nc];
            if ni == INTEGRATION_UNREACHABLE || ni >= cur_int {
                continue;
            }
            if dir >= 4
                && (self.cost_field[row + nxu] >= corner_block_cost
                    || self.cost_field[nyu * w + cx as usize] >= corner_block_cost)
            {
                continue;
            }
            let cand = u64::from(ni) + u64::from(tc) * u64::from(DIR8_STEP_COST[dir]);
            if cand == u64::from(cur_int) {
                return true;
            }
        }
        false
    }

    fn run_dijkstra(&mut self, track_dir_touches: bool, initial_touched: usize) -> usize {
        let width = self.width;
        let height = self.height;
        let w_i32 = width as i32;
        let h_i32 = height as i32;
        let corner_block_cost = self.corner_block_cost;
        let mut touched_dir_count = initial_touched;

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
                    if track_dir_touches {
                        Self::mark_dir_3x3(
                            width,
                            height,
                            n_cell,
                            &mut self.cell_flags,
                            &mut self.touched_for_dir,
                            &mut touched_dir_count,
                        );
                    }
                }
            }
        }
        touched_dir_count
    }

    #[inline]
    fn compute_direction_for_cell(&mut self, cell: usize) {
        let width = self.width;
        let height = self.height;
        let w_i32 = width as i32;
        let h_i32 = height as i32;
        let corner_block_cost = self.corner_block_cost;
        let cur_int = self.integration_field[cell];
        if self.cost_field[cell] == COST_IMPASSABLE
            || cur_int == INTEGRATION_UNREACHABLE
            || cur_int == 0
        {
            self.flow_dir[cell] = DIR_NONE;
            return;
        }
        let x = cell % width;
        let y = cell / width;
        let row_offset = y * width;
        let x_i32 = x as i32;
        let y_i32 = y as i32;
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
                let flank_x = self.cost_field[row_offset + nx_u];
                let flank_y = self.cost_field[ny_u * width + x];
                if flank_x >= corner_block_cost || flank_y >= corner_block_cost {
                    continue;
                }
            }

            let n_int = self.integration_field[ny_u * width + nx_u];
            if n_int < best_int {
                best_int = n_int;
                best_dir = dir as u8;
            }
        }

        self.flow_dir[cell] = best_dir;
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
        fnv1a_bytes(&self.flow_dir, h)
    }
}

/// 0-GC uniform spatial grid built via hybrid sparse/dense counting sort,
/// matching `@terribleturtles/ironstep/spatial` `SpatialGrid`.
pub struct SpatialGrid {
    pub width: usize,
    pub height: usize,
    pub cell_count: usize,
    pub cell_shift: u32,

    unit_cell: Vec<i32>,
    cell_counts: Vec<i32>,
    pub cell_start: Vec<i32>,
    pub cell_cursor: Vec<i32>,
    pub sorted_unit_ids: Vec<i32>,
    touched_cells: Vec<i32>,
    sparse_threshold: usize,
    touched_count: usize,
    last_was_dense: bool,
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
            touched_cells: vec![0; cell_count.min(max_units)],
            sparse_threshold: cell_count >> 3,
            touched_count: 0,
            last_was_dense: false,
        }
    }

    pub fn rebuild(&mut self, pos_x: &[i32], pos_y: &[i32], active_count: usize) {
        let width = self.width;
        let max_cx = (width - 1) as i32;
        let max_cy = (self.height - 1) as i32;
        let shift = self.cell_shift;

        if active_count <= self.sparse_threshold {
            if self.last_was_dense {
                self.cell_counts.fill(0);
                self.cell_start.fill(0);
                self.cell_cursor.fill(0);
                self.last_was_dense = false;
            } else {
                for t in 0..self.touched_count {
                    let c = self.touched_cells[t] as usize;
                    self.cell_counts[c] = 0;
                    self.cell_start[c] = 0;
                    self.cell_cursor[c] = 0;
                }
            }

            let mut next_touched = 0usize;
            for i in 0..active_count {
                let cx = clamp_int(pos_x[i] >> shift, 0, max_cx) as usize;
                let cy = clamp_int(pos_y[i] >> shift, 0, max_cy) as usize;
                let cell = cy * width + cx;
                self.unit_cell[i] = cell as i32;
                let prev = self.cell_counts[cell];
                if prev == 0 {
                    self.touched_cells[next_touched] = cell as i32;
                    next_touched += 1;
                }
                self.cell_counts[cell] = prev + 1;
            }
            self.touched_count = next_touched;

            let mut running: i32 = 0;
            for t in 0..next_touched {
                let c = self.touched_cells[t] as usize;
                self.cell_start[c] = running;
                self.cell_cursor[c] = running;
                running += self.cell_counts[c];
            }
            self.cell_start[self.cell_count] = running;
        } else {
            if self.last_was_dense {
                self.cell_counts.fill(0);
            } else {
                for t in 0..self.touched_count {
                    self.cell_counts[self.touched_cells[t] as usize] = 0;
                }
            }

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
            self.last_was_dense = true;
        }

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
                let end = self.cell_cursor[cell] as usize;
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn q10_trig_clamp_and_mul() {
        assert_eq!(sin_q10(0), 0);
        assert_eq!(sin_q10(64), Q10_SCALE);
        assert_eq!(sin_q10(128), 0);
        assert_eq!(sin_q10(192), -Q10_SCALE);
        assert_eq!(sin_q10(256), 0);

        assert_eq!(cos_q10(0), Q10_SCALE);
        assert_eq!(cos_q10(64), 0);
        assert_eq!(cos_q10(128), -Q10_SCALE);
        assert_eq!(cos_q10(192), 0);

        assert_eq!(clamp_int(-10, 0, 5), 0);
        assert_eq!(clamp_int(3, 0, 5), 3);
        assert_eq!(clamp_int(99, 0, 5), 5);

        assert_eq!(mul_q10(Q10_SCALE, 250), 250);
        assert_eq!(mul_q10(-Q10_HALF, 200), -100);
        assert_eq!(mul_q10(1024 * 100, 1024 * 100), 10_240_000);
    }

    #[test]
    fn flow_field_incremental_update_dirty_matches_full_compute_bit_for_bit() {
        let (w, h) = (16usize, 16usize);
        let goal = 8 * w + 8;
        let mut inc = FlowField::new(w, h);
        let mut full = FlowField::new(w, h);

        inc.compute(&[goal]);
        full.compute(&[goal]);
        assert_eq!(inc.hash(), full.hash());
        assert_eq!(inc.sample_vector_q10(8, 8), None);
        assert_eq!(inc.sample_q10(8, 8), (0, 0));
        assert_eq!(inc.sample_vector_q10(-1, 0), None);
        assert_eq!(inc.sample_q10(-1, 0), (0, 0));
        assert_eq!(inc.sample_q10(7, 8), (Q10_SCALE, 0));

        // Add walls incrementally and compare against full recompute
        for y in 4..12 {
            let cell = y * w + 6;
            inc.set_cost_cell(cell, COST_IMPASSABLE);
            full.cost_field[cell] = COST_IMPASSABLE;
        }
        inc.set_cost_cell(5 * w + 10, COST_WALL);
        full.cost_field[5 * w + 10] = COST_WALL;

        assert!(inc.update_dirty(&[goal]) > 0);
        full.compute(&[goal]);
        assert_eq!(inc.integration_field, full.integration_field);
        assert_eq!(inc.flow_dir, full.flow_dir);
        assert_eq!(inc.hash(), full.hash());

        // Breach part of the wall incrementally and compare again
        for y in 7..10 {
            let cell = y * w + 6;
            inc.set_cost_cell(cell, COST_OPEN);
            full.cost_field[cell] = COST_OPEN;
        }
        assert!(inc.update_dirty(&[goal]) > 0);
        full.compute(&[goal]);
        assert_eq!(inc.integration_field, full.integration_field);
        assert_eq!(inc.flow_dir, full.flow_dir);
        assert_eq!(inc.hash(), full.hash());
    }

    #[test]
    fn spatial_grid_sparse_and_dense_rebuilds_and_radius_query() {
        let mut grid = SpatialGrid::new(16, 16, 64);
        // 16*16 = 256 cells -> sparse_threshold = 32
        let mut px = Vec::with_capacity(64);
        let mut py = Vec::with_capacity(64);
        for i in 0..64i32 {
            px.push(((i % 16) * Q10_SCALE) + Q10_HALF);
            py.push(((i / 16) * Q10_SCALE) + Q10_HALF);
        }

        // Sparse rebuild (10 <= 32)
        grid.rebuild(&px, &py, 10);
        let mut out = [0i32; 16];
        let n_sparse = grid.query_radius(
            2 * Q10_SCALE + Q10_HALF,
            Q10_HALF,
            Q10_SCALE,
            &px,
            &py,
            &mut out,
        );
        let mut sparse_hits = out[..n_sparse].to_vec();
        sparse_hits.sort_unstable();
        assert_eq!(sparse_hits, vec![1, 2, 3]);

        // Dense rebuild (64 > 32)
        grid.rebuild(&px, &py, 64);
        let n_dense = grid.query_radius(
            2 * Q10_SCALE + Q10_HALF,
            Q10_SCALE + Q10_HALF,
            Q10_SCALE,
            &px,
            &py,
            &mut out,
        );
        let mut dense_hits = out[..n_dense].to_vec();
        dense_hits.sort_unstable();
        assert_eq!(dense_hits, vec![2, 17, 18, 19, 34]);

        // Transition back from dense to sparse (4 <= 32)
        grid.rebuild(&px, &py, 4);
        let n_back = grid.query_radius(
            2 * Q10_SCALE + Q10_HALF,
            Q10_SCALE + Q10_HALF,
            Q10_SCALE,
            &px,
            &py,
            &mut out,
        );
        assert_eq!(&out[..n_back], &[2]);

        // Output cap and negative radius guards
        let mut small = [0i32; 2];
        assert_eq!(
            grid.query_radius(
                Q10_SCALE + Q10_HALF,
                Q10_HALF,
                Q10_SCALE,
                &px,
                &py,
                &mut small
            ),
            2
        );
        assert_eq!(grid.query_radius(0, 0, -1, &px, &py, &mut small), 0);
    }
}
