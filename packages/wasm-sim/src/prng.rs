#[inline]
fn splitmix32_step(state: u32) -> u32 {
    let mut t = state;
    t = (t ^ (t >> 16)).wrapping_mul(0x85eb_ca6b);
    t = (t ^ (t >> 13)).wrapping_mul(0xc2b2_ae35);
    t ^ (t >> 16)
}

/// Deterministic 32-bit xoshiro128** PRNG seeded with SplitMix32,
/// matching `@terribleturtles/ironstep/sim` `Prng` bit-for-bit.
#[derive(Clone, Debug)]
pub struct Prng {
    s0: u32,
    s1: u32,
    s2: u32,
    s3: u32,
}

impl Prng {
    pub fn new(seed: u32) -> Self {
        let mut z = seed;
        z = z.wrapping_add(0x9e37_79b9);
        let mut s0 = splitmix32_step(z);
        z = z.wrapping_add(0x9e37_79b9);
        let s1 = splitmix32_step(z);
        z = z.wrapping_add(0x9e37_79b9);
        let s2 = splitmix32_step(z);
        z = z.wrapping_add(0x9e37_79b9);
        let s3 = splitmix32_step(z);
        if (s0 | s1 | s2 | s3) == 0 {
            s0 = 0x9e37_79b9;
        }
        Self { s0, s1, s2, s3 }
    }

    #[inline]
    pub fn next_u32(&mut self) -> u32 {
        let result = self.s1.wrapping_mul(5).rotate_left(7).wrapping_mul(9);
        let t = self.s1 << 9;

        self.s2 ^= self.s0;
        self.s3 ^= self.s1;
        self.s1 ^= self.s2;
        self.s0 ^= self.s3;

        self.s2 ^= t;
        self.s3 = self.s3.rotate_left(11);
        result
    }

    #[inline]
    pub fn next_int(&mut self, bound: u64) -> u32 {
        debug_assert!((1..=0x1_0000_0000).contains(&bound));
        if bound == 1 {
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
    pub fn next_range(&mut self, min_inclusive: i32, max_inclusive: i32) -> i32 {
        debug_assert!(max_inclusive >= min_inclusive);
        let span = (i64::from(max_inclusive) - i64::from(min_inclusive) + 1) as u64;
        (i64::from(min_inclusive) + i64::from(self.next_int(span))) as i32
    }
}
