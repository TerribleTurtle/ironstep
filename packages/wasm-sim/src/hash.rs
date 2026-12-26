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
