pub const FNV1A_OFFSET_BASIS: u32 = 0x811c_9dc5;
pub const FNV1A_PRIME: u32 = 0x0100_0193;

#[inline]
pub fn fnv1a_u8(h: u32, b: u8) -> u32 {
    (h ^ u32::from(b)).wrapping_mul(FNV1A_PRIME)
}

#[inline]
pub fn fnv1a_u32(h: u32, v: u32) -> u32 {
    let b = v.to_le_bytes();
    fnv1a_u8(fnv1a_u8(fnv1a_u8(fnv1a_u8(h, b[0]), b[1]), b[2]), b[3])
}

#[inline]
pub fn fnv1a_i32(h: u32, v: i32) -> u32 {
    fnv1a_u32(h, v as u32)
}

pub fn fnv1a_bytes(bytes: &[u8], mut h: u32) -> u32 {
    for &b in bytes {
        h = (h ^ u32::from(b)).wrapping_mul(FNV1A_PRIME);
    }
    h
}

pub fn fnv1a_u32_slice(values: &[u32], mut h: u32) -> u32 {
    for &v in values {
        h = fnv1a_u32(h, v);
    }
    h
}

pub fn fnv1a_i32_slice(values: &[i32], mut h: u32) -> u32 {
    for &v in values {
        h = fnv1a_i32(h, v);
    }
    h
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StateDigest {
    pub root: u32,
    pub slots: [u32; 5],
}

impl StateDigest {
    pub fn from_slots(s0: u32, s1: u32, s2: u32, s3: u32, s4: u32) -> Self {
        let mut r = FNV1A_OFFSET_BASIS;
        for w in [s0, s1, s2, s3, s4] {
            r = fnv1a_u32(r, w);
        }
        Self {
            root: r,
            slots: [s0, s1, s2, s3, s4],
        }
    }

    pub fn to_words(self) -> [u32; 6] {
        [
            self.root,
            self.slots[0],
            self.slots[1],
            self.slots[2],
            self.slots[3],
            self.slots[4],
        ]
    }
}

#[inline]
fn splitmix32(mut t: u32) -> u32 {
    t = (t ^ (t >> 16)).wrapping_mul(0x85eb_ca6b);
    t = (t ^ (t >> 13)).wrapping_mul(0xc2b2_ae35);
    t ^ (t >> 16)
}

#[derive(Clone, Debug)]
pub struct Prng {
    s: [u32; 4],
}

impl Prng {
    pub fn new(seed: u32) -> Self {
        let mut p = Self { s: [1, 0, 0, 0] };
        p.reseed(seed);
        p
    }

    pub fn reseed(&mut self, mut z: u32) {
        for slot in &mut self.s {
            z = z.wrapping_add(0x9e37_79b9);
            *slot = splitmix32(z);
        }
        if (self.s[0] | self.s[1] | self.s[2] | self.s[3]) == 0 {
            self.s[0] = 0x9e37_79b9;
        }
    }

    pub fn state(&self) -> [u32; 4] {
        self.s
    }

    pub fn set_state(&mut self, s: [u32; 4]) -> bool {
        if (s[0] | s[1] | s[2] | s[3]) == 0 {
            return false;
        }
        self.s = s;
        true
    }

    #[inline]
    pub fn next_u32(&mut self) -> u32 {
        let res = self.s[1].wrapping_mul(5).rotate_left(7).wrapping_mul(9);
        let t = self.s[1] << 9;
        self.s[2] ^= self.s[0];
        self.s[3] ^= self.s[1];
        self.s[1] ^= self.s[2];
        self.s[0] ^= self.s[3];
        self.s[2] ^= t;
        self.s[3] = self.s[3].rotate_left(11);
        res
    }

    #[inline]
    pub fn next_int(&mut self, bound: u64) -> u32 {
        if bound <= 1 {
            return 0;
        }
        let threshold = ((0x1_0000_0000u64 - bound) % bound) as u32;
        loop {
            let r = self.next_u32();
            if r >= threshold {
                return (u64::from(r) % bound) as u32;
            }
        }
    }

    #[inline]
    pub fn next_range(&mut self, lo: i32, hi: i32) -> i32 {
        let span = (i64::from(hi) - i64::from(lo) + 1) as u64;
        (i64::from(lo) + i64::from(self.next_int(span))) as i32
    }

    pub fn hash(&self) -> u32 {
        fnv1a_u32_slice(&self.s, FNV1A_OFFSET_BASIS)
    }
}
