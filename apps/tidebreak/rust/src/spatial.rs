use crate::util::{FNV1A_OFFSET_BASIS, fnv1a_bytes, fnv1a_u32, fnv1a_u32_slice};

pub const Q10_SHIFT: u32 = 10;
pub const Q10_SCALE: i32 = 1024;
pub const Q10_HALF: i32 = 512;
pub const COST_OPEN: u8 = 1;
pub const COST_OBSTACLE: u8 = 24;
pub const COST_WALL: u8 = 55;
pub const COST_IMPASSABLE: u8 = 255;
pub const INTEGRATION_UNREACHABLE: u32 = 0xffff_ffff;
pub const DIR_NONE: u8 = 255;

const FLAG_DIRTY: u8 = 0x01;
const FLAG_INVALID: u8 = 0x02;
const FLAG_DIR_TOUCHED: u8 = 0x04;
const FLAG_GOAL: u8 = 0x08;
const FLAG_GOAL_SEEN: u8 = 0x10;

const DIR8_DX: [i32; 8] = [0, 1, 0, -1, 1, 1, -1, -1];
const DIR8_DY: [i32; 8] = [-1, 0, 1, 0, -1, 1, 1, -1];
const DIR8_STEP_COST: [u32; 8] = [10, 10, 10, 10, 14, 14, 14, 14];
const DIR8_VX_Q10: [i32; 8] = [0, 1024, 0, -1024, 724, 724, -724, -724];
const DIR8_VY_Q10: [i32; 8] = [-1024, 0, 1024, 0, -724, 724, 724, -724];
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
pub fn clamp_int(v: i32, lo: i32, hi: i32) -> i32 {
    v.max(lo).min(hi)
}

#[inline]
pub fn mul_q10(a: i32, b: i32) -> i32 {
    ((i64::from(a) * i64::from(b)) / i64::from(Q10_SCALE)) as i32
}

pub struct FlowField {
    pub width: usize,
    pub height: usize,
    pub cost_field: Vec<u8>,
    integration: Vec<u32>,
    flow_dir: Vec<u8>,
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
    pub fn new(w: usize, h: usize) -> Self {
        let size = w * h;
        Self {
            width: w,
            height: h,
            cost_field: vec![COST_OPEN; size],
            integration: vec![INTEGRATION_UNREACHABLE; size],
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
        if cell >= self.cost_field.len() {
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
        if !self.has_computed || self.full_dirty || cell >= self.cost_field.len() {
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
    pub fn sample_q10(&self, x: i32, y: i32) -> (i32, i32) {
        if x < 0 || x >= self.width as i32 || y < 0 || y >= self.height as i32 {
            return (0, 0);
        }
        let d = self.flow_dir[(y as usize) * self.width + (x as usize)];
        if d > 7 {
            (0, 0)
        } else {
            (DIR8_VX_Q10[usize::from(d)], DIR8_VY_Q10[usize::from(d)])
        }
    }

    pub fn compute(&mut self, goals: &[usize]) {
        let (w, h) = (self.width, self.height);
        let size = w * h;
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

        self.integration.fill(INTEGRATION_UNREACHABLE);
        self.flow_dir.fill(DIR_NONE);
        self.heap_pos.fill(-1);
        self.heap_size = 0;

        for &c in goals {
            if c >= size {
                continue;
            }
            if (self.cell_flags[c] & FLAG_GOAL) == 0 {
                self.cell_flags[c] |= FLAG_GOAL;
                self.last_goals.push(c);
            }
            if self.cost_field[c] != COST_IMPASSABLE && self.integration[c] != 0 {
                self.integration[c] = 0;
                self.push(c as i32, 0);
            }
        }

        let _ = self.run_dijkstra(false, 0);
        for c in 0..size {
            self.compute_direction_for_cell(c);
        }
        self.has_computed = true;
    }

    pub fn update_dirty(&mut self, goals: &[usize]) -> usize {
        let size = self.width * self.height;
        if !self.has_computed || !self.goals_match_current(goals) {
            self.compute(goals);
            return size;
        }
        if self.full_dirty || self.dirty_count >= (size >> 2) {
            self.compute(goals);
            return size;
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
                self.integration[cell] = 0;
            } else if self.integration[cell] != INTEGRATION_UNREACHABLE {
                self.integration[cell] = INTEGRATION_UNREACHABLE;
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
                let ni = self.integration[nc];
                if ni == INTEGRATION_UNREACHABLE || ni == 0 {
                    continue;
                }
                if !self.has_valid_support(nc) {
                    self.integration[nc] = INTEGRATION_UNREACHABLE;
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
                let ni = self.integration[nc];
                if ni == INTEGRATION_UNREACHABLE || ni == 0 {
                    continue;
                }
                if !self.has_valid_support(nc) {
                    self.integration[nc] = INTEGRATION_UNREACHABLE;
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
        let cur_int = self.integration[cell];
        if cur_int != INTEGRATION_UNREACHABLE {
            self.push(cell as i32, cur_int);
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
            let ni = self.integration[nc];
            if ni != INTEGRATION_UNREACHABLE {
                self.push(nc as i32, ni);
            }
        }
    }

    fn goals_match_current(&mut self, goals: &[usize]) -> bool {
        if goals.len() == 1 && self.last_goals.len() == 1 && goals[0] == self.last_goals[0] {
            return true;
        }
        let size = self.cost_field.len();
        let mut matched = 0usize;
        let mut all_valid = true;
        for &c in goals {
            if c >= size {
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
            if c < size {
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
        let cur_int = self.integration[cell];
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
            let ni = self.integration[nc];
            if ni == INTEGRATION_UNREACHABLE || ni >= cur_int {
                continue;
            }
            if dir >= 4
                && (self.cost_field[row + nxu] >= COST_OBSTACLE
                    || self.cost_field[nyu * w + cx as usize] >= COST_OBSTACLE)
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
        let (w, h) = (self.width, self.height);
        let (wi, hi) = (w as i32, h as i32);
        let mut touched_dir_count = initial_touched;

        while self.heap_size > 0 {
            let cur = self.pop() as usize;
            let cur_cost = self.integration[cur];
            if cur_cost == INTEGRATION_UNREACHABLE {
                continue;
            }
            let (cx, cy) = ((cur % w) as i32, (cur / w) as i32);
            let row = (cy as usize) * w;
            for dir in 0..8usize {
                let (nx, ny) = (cx + DIR8_DX[dir], cy + DIR8_DY[dir]);
                if nx < 0 || nx >= wi || ny < 0 || ny >= hi {
                    continue;
                }
                let (nxu, nyu) = (nx as usize, ny as usize);
                let nc = nyu * w + nxu;
                let rc = self.cost_field[nc];
                if rc == COST_IMPASSABLE {
                    continue;
                }
                if dir >= 4
                    && (self.cost_field[row + nxu] >= COST_OBSTACLE
                        || self.cost_field[nyu * w + cx as usize] >= COST_OBSTACLE)
                {
                    continue;
                }
                let tc = if rc == 0 { COST_OPEN } else { rc };
                let next = u64::from(cur_cost) + u64::from(tc) * u64::from(DIR8_STEP_COST[dir]);
                if next < u64::from(INTEGRATION_UNREACHABLE) && (next as u32) < self.integration[nc]
                {
                    self.integration[nc] = next as u32;
                    self.push(nc as i32, next as u32);
                    if track_dir_touches {
                        Self::mark_dir_3x3(
                            w,
                            h,
                            nc,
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
    fn compute_direction_for_cell(&mut self, c: usize) {
        let (w, h) = (self.width, self.height);
        let (wi, hi) = (w as i32, h as i32);
        let ci = self.integration[c];
        if self.cost_field[c] == COST_IMPASSABLE || ci == INTEGRATION_UNREACHABLE || ci == 0 {
            self.flow_dir[c] = DIR_NONE;
            return;
        }
        let x = c % w;
        let y = c / w;
        let row = y * w;
        let (mut best_d, mut best_i) = (DIR_NONE, ci);
        for dir in 0..8usize {
            let (nx, ny) = (x as i32 + DIR8_DX[dir], y as i32 + DIR8_DY[dir]);
            if nx < 0 || nx >= wi || ny < 0 || ny >= hi {
                continue;
            }
            let (nxu, nyu) = (nx as usize, ny as usize);
            if dir >= 4
                && (self.cost_field[row + nxu] >= COST_OBSTACLE
                    || self.cost_field[nyu * w + x] >= COST_OBSTACLE)
            {
                continue;
            }
            let ni = self.integration[nyu * w + nxu];
            if ni < best_i {
                best_i = ni;
                best_d = dir as u8;
            }
        }
        self.flow_dir[c] = best_d;
    }

    fn push(&mut self, cell: i32, cost: u32) {
        let cu = cell as usize;
        let idx = if self.heap_pos[cu] != -1 {
            let i = self.heap_pos[cu] as usize;
            self.heap_cost[i] = cost;
            i
        } else {
            let i = self.heap_size;
            self.heap_size = i + 1;
            self.heap_cost[i] = cost;
            self.heap_cell[i] = cell;
            self.heap_pos[cu] = i as i32;
            i
        };
        let mut i = idx;
        while i > 0 {
            let p = (i - 1) >> 1;
            if !self.less(i, p) {
                break;
            }
            self.swap(i, p);
            i = p;
        }
    }

    fn pop(&mut self) -> i32 {
        let min_c = self.heap_cell[0];
        self.heap_pos[min_c as usize] = -1;
        let last = self.heap_size - 1;
        self.heap_size = last;
        if last > 0 {
            self.heap_cost[0] = self.heap_cost[last];
            self.heap_cell[0] = self.heap_cell[last];
            self.heap_pos[self.heap_cell[0] as usize] = 0;
            let mut i = 0;
            loop {
                let l = (i << 1) + 1;
                if l >= last {
                    break;
                }
                let s = if l + 1 < last && self.less(l + 1, l) {
                    l + 1
                } else {
                    l
                };
                if !self.less(s, i) {
                    break;
                }
                self.swap(i, s);
                i = s;
            }
        }
        min_c
    }

    #[inline]
    fn less(&self, a: usize, b: usize) -> bool {
        (self.heap_cost[a], self.heap_cell[a]) < (self.heap_cost[b], self.heap_cell[b])
    }

    #[inline]
    fn swap(&mut self, a: usize, b: usize) {
        self.heap_cost.swap(a, b);
        self.heap_cell.swap(a, b);
        self.heap_pos[self.heap_cell[a] as usize] = a as i32;
        self.heap_pos[self.heap_cell[b] as usize] = b as i32;
    }

    pub fn hash(&self) -> u32 {
        let mut h = FNV1A_OFFSET_BASIS;
        h = fnv1a_u32(h, self.width as u32);
        h = fnv1a_u32(h, self.height as u32);
        h = fnv1a_bytes(&self.cost_field, h);
        h = fnv1a_u32_slice(&self.integration, h);
        fnv1a_bytes(&self.flow_dir, h)
    }
}

pub struct SpatialGrid {
    pub width: usize,
    pub height: usize,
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
    pub fn new(w: usize, h: usize, max_units: usize) -> Self {
        let cc = w * h;
        Self {
            width: w,
            height: h,
            unit_cell: vec![0; max_units],
            cell_counts: vec![0; cc],
            cell_start: vec![0; cc + 1],
            cell_cursor: vec![0; cc],
            sorted_unit_ids: vec![0; max_units],
            touched_cells: vec![0; cc.min(max_units)],
            sparse_threshold: cc >> 3,
            touched_count: 0,
            last_was_dense: false,
        }
    }

    pub fn rebuild(&mut self, pos_x: &[i32], pos_y: &[i32], active: usize) {
        let (w, mx, my) = (
            self.width,
            (self.width - 1) as i32,
            (self.height - 1) as i32,
        );
        if active <= self.sparse_threshold {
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
            for i in 0..active {
                let cell = clamp_int(pos_y[i] >> Q10_SHIFT, 0, my) as usize * w
                    + clamp_int(pos_x[i] >> Q10_SHIFT, 0, mx) as usize;
                self.unit_cell[i] = cell as i32;
                let prev = self.cell_counts[cell];
                if prev == 0 {
                    self.touched_cells[next_touched] = cell as i32;
                    next_touched += 1;
                }
                self.cell_counts[cell] = prev + 1;
            }
            self.touched_count = next_touched;
            let mut run = 0i32;
            for t in 0..next_touched {
                let c = self.touched_cells[t] as usize;
                self.cell_start[c] = run;
                self.cell_cursor[c] = run;
                run += self.cell_counts[c];
            }
            self.cell_start[self.cell_counts.len()] = run;
        } else {
            if self.last_was_dense {
                self.cell_counts.fill(0);
            } else {
                for t in 0..self.touched_count {
                    self.cell_counts[self.touched_cells[t] as usize] = 0;
                }
            }
            for i in 0..active {
                let cell = clamp_int(pos_y[i] >> Q10_SHIFT, 0, my) as usize * w
                    + clamp_int(pos_x[i] >> Q10_SHIFT, 0, mx) as usize;
                self.unit_cell[i] = cell as i32;
                self.cell_counts[cell] += 1;
            }
            let mut run = 0i32;
            for c in 0..self.cell_counts.len() {
                self.cell_start[c] = run;
                self.cell_cursor[c] = run;
                run += self.cell_counts[c];
            }
            self.cell_start[self.cell_counts.len()] = run;
            self.last_was_dense = true;
        }
        for i in 0..active {
            let cell = self.unit_cell[i] as usize;
            let dst = self.cell_cursor[cell] as usize;
            self.sorted_unit_ids[dst] = i as i32;
            self.cell_cursor[cell] = (dst + 1) as i32;
        }
    }

    pub fn query_radius(
        &self,
        cx: i32,
        cy: i32,
        r_q10: i32,
        px: &[i32],
        py: &[i32],
        out: &mut [i32],
    ) -> usize {
        if r_q10 < 0 || out.is_empty() {
            return 0;
        }
        let (w, mx, my) = (
            self.width,
            (self.width - 1) as i32,
            (self.height - 1) as i32,
        );
        let min_x = clamp_int(cx.wrapping_sub(r_q10) >> Q10_SHIFT, 0, mx) as usize;
        let max_x = clamp_int(cx.wrapping_add(r_q10) >> Q10_SHIFT, 0, mx) as usize;
        let min_y = clamp_int(cy.wrapping_sub(r_q10) >> Q10_SHIFT, 0, my) as usize;
        let max_y = clamp_int(cy.wrapping_add(r_q10) >> Q10_SHIFT, 0, my) as usize;
        let r_sq = i64::from(r_q10) * i64::from(r_q10);
        let mut found = 0usize;
        for y in min_y..=max_y {
            let row = y * w;
            for x in min_x..=max_x {
                let cell = row + x;
                let s = self.cell_start[cell] as usize;
                let e = self.cell_cursor[cell] as usize;
                for &uid in &self.sorted_unit_ids[s..e] {
                    let dx = i64::from(px[uid as usize]) - i64::from(cx);
                    let dy = i64::from(py[uid as usize]) - i64::from(cy);
                    if dx * dx + dy * dy <= r_sq {
                        out[found] = uid;
                        found += 1;
                        if found >= out.len() {
                            return found;
                        }
                    }
                }
            }
        }
        found
    }
}
