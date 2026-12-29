use crate::hash::{FNV1A_OFFSET_BASIS, fnv1a_u32_slice};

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
    s: [u32; 4],
}

impl Prng {
    pub fn new(seed: u32) -> Self {
        let mut prng = Self { s: [1, 0, 0, 0] };
        prng.reseed(seed);
        prng
    }

    pub fn reseed(&mut self, seed: u32) {
        let mut z = seed;
        for slot in &mut self.s {
            z = z.wrapping_add(0x9e37_79b9);
            *slot = splitmix32_step(z);
        }
        if (self.s[0] | self.s[1] | self.s[2] | self.s[3]) == 0 {
            self.s[0] = 0x9e37_79b9;
        }
    }

    pub fn state(&self) -> [u32; 4] {
        self.s
    }

    pub fn set_state(&mut self, state: [u32; 4]) -> bool {
        if (state[0] | state[1] | state[2] | state[3]) == 0 {
            return false;
        }
        self.s = state;
        true
    }

    #[inline]
    pub fn next_u32(&mut self) -> u32 {
        let result = self.s[1].wrapping_mul(5).rotate_left(7).wrapping_mul(9);
        let t = self.s[1] << 9;

        self.s[2] ^= self.s[0];
        self.s[3] ^= self.s[1];
        self.s[1] ^= self.s[2];
        self.s[0] ^= self.s[3];

        self.s[2] ^= t;
        self.s[3] = self.s[3].rotate_left(11);
        result
    }

    #[inline]
    pub fn next_int(&mut self, bound: u64) -> u32 {
        debug_assert!(bound <= 0x1_0000_0000);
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
    pub fn next_range(&mut self, min_inclusive: i32, max_inclusive: i32) -> i32 {
        debug_assert!(max_inclusive >= min_inclusive);
        let span = (i64::from(max_inclusive) - i64::from(min_inclusive) + 1) as u64;
        (i64::from(min_inclusive) + i64::from(self.next_int(span))) as i32
    }

    pub fn hash(&self) -> u32 {
        fnv1a_u32_slice(&self.s, FNV1A_OFFSET_BASIS)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reseed_state_restore_and_hash_are_deterministic() {
        let mut a = Prng::new(0x5eed_cafe);
        let mut b = Prng::new(1);
        b.reseed(0x5eed_cafe);
        assert_eq!(a.state(), b.state());
        assert_eq!(a.hash(), b.hash());

        for _ in 0..32 {
            assert_eq!(a.next_u32(), b.next_u32());
        }

        let saved = a.state();
        let saved_hash = a.hash();
        let seq_a: Vec<u32> = (0..16).map(|_| a.next_u32()).collect();

        assert!(!b.set_state([0, 0, 0, 0]));
        assert!(b.set_state(saved));
        assert_eq!(b.hash(), saved_hash);
        let seq_b: Vec<u32> = (0..16).map(|_| b.next_u32()).collect();
        assert_eq!(seq_a, seq_b);
    }

    #[test]
    fn next_int_and_next_range_respect_bounds() {
        let mut rng = Prng::new(42);
        assert_eq!(rng.next_int(0), 0);
        assert_eq!(rng.next_int(1), 0);
        assert_eq!(rng.next_range(-7, -7), -7);

        for _ in 0..512 {
            let v = rng.next_int(17);
            assert!(v < 17);
            let r = rng.next_range(-64, 65);
            assert!((-64..=65).contains(&r));
        }
    }
}
