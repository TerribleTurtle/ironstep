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
        let (wi, hi) = (w as i32, h as i32);
        self.integration.fill(INTEGRATION_UNREACHABLE);
        self.flow_dir.fill(DIR_NONE);
        self.heap_pos.fill(-1);
        self.heap_size = 0;

        for &c in goals {
            if c < w * h && self.cost_field[c] != COST_IMPASSABLE && self.integration[c] != 0 {
                self.integration[c] = 0;
                self.push(c as i32, 0);
            }
        }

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
                }
            }
        }

        for y in 0..h {
            let row = y * w;
            for x in 0..w {
                let c = row + x;
                let ci = self.integration[c];
                if self.cost_field[c] == COST_IMPASSABLE || ci == INTEGRATION_UNREACHABLE || ci == 0
                {
                    self.flow_dir[c] = DIR_NONE;
                    continue;
                }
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
        }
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
    cell_cursor: Vec<i32>,
    pub sorted_unit_ids: Vec<i32>,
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
        }
    }

    pub fn rebuild(&mut self, pos_x: &[i32], pos_y: &[i32], active: usize) {
        let (w, mx, my) = (
            self.width,
            (self.width - 1) as i32,
            (self.height - 1) as i32,
        );
        self.cell_counts.fill(0);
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
                let s = self.cell_start[row + x] as usize;
                let e = self.cell_start[row + x + 1] as usize;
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
