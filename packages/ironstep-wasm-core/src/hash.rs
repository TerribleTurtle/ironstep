pub const FNV1A_OFFSET_BASIS: u32 = 0x811c_9dc5;
pub const FNV1A_PRIME: u32 = 0x0100_0193;

#[inline]
pub fn fnv1a_u8(hash: u32, byte: u8) -> u32 {
    (hash ^ u32::from(byte)).wrapping_mul(FNV1A_PRIME)
}

#[inline]
pub fn fnv1a_u32(hash: u32, value: u32) -> u32 {
    let bytes = value.to_le_bytes();
    let h = fnv1a_u8(hash, bytes[0]);
    let h = fnv1a_u8(h, bytes[1]);
    let h = fnv1a_u8(h, bytes[2]);
    fnv1a_u8(h, bytes[3])
}

#[inline]
pub fn fnv1a_i32(hash: u32, value: i32) -> u32 {
    fnv1a_u32(hash, value as u32)
}

#[inline]
pub fn fnv1a_bytes(bytes: &[u8], seed: u32) -> u32 {
    let mut h = seed;
    for &b in bytes {
        h = (h ^ u32::from(b)).wrapping_mul(FNV1A_PRIME);
    }
    h
}

#[inline]
pub fn fnv1a_u32_slice(values: &[u32], seed: u32) -> u32 {
    let mut h = seed;
    for &v in values {
        h = fnv1a_u32(h, v);
    }
    h
}

#[inline]
pub fn fnv1a_i32_slice(values: &[i32], seed: u32) -> u32 {
    let mut h = seed;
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
        let mut root = FNV1A_OFFSET_BASIS;
        root = fnv1a_u32(root, s0);
        root = fnv1a_u32(root, s1);
        root = fnv1a_u32(root, s2);
        root = fnv1a_u32(root, s3);
        root = fnv1a_u32(root, s4);
        Self {
            root,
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fnv1a_matches_standard_vectors_and_slice_helpers() {
        // Standard 32-bit FNV-1a test vectors
        assert_eq!(fnv1a_bytes(b"", FNV1A_OFFSET_BASIS), FNV1A_OFFSET_BASIS);
        assert_eq!(fnv1a_bytes(b"foobar", FNV1A_OFFSET_BASIS), 0xbf9c_f968);

        let u32_vals = [0x1234_5678u32, 0xdead_beef, 0];
        let mut expected = FNV1A_OFFSET_BASIS;
        for v in u32_vals {
            expected = fnv1a_bytes(&v.to_le_bytes(), expected);
        }
        assert_eq!(fnv1a_u32_slice(&u32_vals, FNV1A_OFFSET_BASIS), expected);

        let i32_vals = [-1i32, 0, 42, i32::MIN, i32::MAX];
        let mut expected_i = FNV1A_OFFSET_BASIS;
        for v in i32_vals {
            expected_i = fnv1a_i32(expected_i, v);
        }
        assert_eq!(fnv1a_i32_slice(&i32_vals, FNV1A_OFFSET_BASIS), expected_i);
    }

    #[test]
    fn state_digest_root_and_words() {
        let digest = StateDigest::from_slots(1, 2, 3, 4, 5);
        let expected_root = fnv1a_u32_slice(&[1, 2, 3, 4, 5], FNV1A_OFFSET_BASIS);
        assert_eq!(digest.root, expected_root);
        assert_eq!(digest.slots, [1, 2, 3, 4, 5]);
        assert_eq!(digest.to_words(), [expected_root, 1, 2, 3, 4, 5]);
    }
}
