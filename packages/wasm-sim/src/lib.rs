pub mod arena;
pub mod hash;
pub mod prng;
pub mod spatial;

use std::sync::{Mutex, OnceLock};

use crate::arena::{
    ArenaCommand, ArenaConfig, ArenaSim, MAX_ENTITY_COUNT, MAX_GRID_DIM, SNAPSHOT_HEADER_BYTES,
};

pub const WASM_ABI_VERSION: u32 = 1;

const ERR_INVALID_HANDLE: i32 = -1;
const ERR_INVALID_CONFIG: i32 = -2;
const ERR_INVALID_SNAPSHOT: i32 = -3;
const ERR_INVALID_COMMAND_COUNT: i32 = -4;
const ERR_NOT_INITIALIZED: i32 = -5;

const MAX_COMMANDS_PER_STEP: usize = 65_536;
const MAX_SNAPSHOT_BYTES: usize =
    SNAPSHOT_HEADER_BYTES + MAX_ENTITY_COUNT * 16 + MAX_GRID_DIM * MAX_GRID_DIM;
const CMD_STRIDE_I32: usize = 4;

struct WasmArenaSlot {
    sim: ArenaSim,
    cmd_words: Vec<i32>,
    parsed_cmds: Vec<ArenaCommand>,
    snap_buf: Vec<u8>,
    digest_words: [u32; 6],
}

impl WasmArenaSlot {
    fn new() -> Self {
        Self {
            sim: ArenaSim::new(),
            cmd_words: Vec::new(),
            parsed_cmds: Vec::new(),
            snap_buf: Vec::new(),
            digest_words: [0; 6],
        }
    }
}

fn registry() -> &'static Mutex<Vec<Option<Box<WasmArenaSlot>>>> {
    static REGISTRY: OnceLock<Mutex<Vec<Option<Box<WasmArenaSlot>>>>> = OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(Vec::new()))
}

fn with_slot<R>(handle: u32, f: impl FnOnce(&mut WasmArenaSlot) -> R) -> Option<R> {
    if handle == 0 {
        return None;
    }
    let idx = (handle - 1) as usize;
    let mut table = registry().lock().ok()?;
    let slot = table.get_mut(idx)?.as_deref_mut()?;
    Some(f(slot))
}

#[unsafe(no_mangle)]
pub extern "C" fn arena_abi_version() -> u32 {
    WASM_ABI_VERSION
}

#[unsafe(no_mangle)]
pub extern "C" fn arena_create() -> u32 {
    let Ok(mut table) = registry().lock() else {
        return 0;
    };
    for (idx, entry) in table.iter_mut().enumerate() {
        if entry.is_none() {
            *entry = Some(Box::new(WasmArenaSlot::new()));
            return (idx + 1) as u32;
        }
    }
    table.push(Some(Box::new(WasmArenaSlot::new())));
    table.len() as u32
}

#[unsafe(no_mangle)]
pub extern "C" fn arena_destroy(handle: u32) -> i32 {
    if handle == 0 {
        return ERR_INVALID_HANDLE;
    }
    let idx = (handle - 1) as usize;
    let Ok(mut table) = registry().lock() else {
        return ERR_INVALID_HANDLE;
    };
    let Some(entry) = table.get_mut(idx) else {
        return ERR_INVALID_HANDLE;
    };
    if entry.is_none() {
        return ERR_INVALID_HANDLE;
    }
    *entry = None;
    0
}

#[unsafe(no_mangle)]
pub extern "C" fn arena_init(
    handle: u32,
    seed: u32,
    tick_hz: u32,
    player_count: u32,
    entity_count: u32,
    grid_width: u32,
    grid_height: u32,
    enable_spatial: u32,
) -> i32 {
    let Ok(tick_hz_u8) = u8::try_from(tick_hz) else {
        return ERR_INVALID_CONFIG;
    };
    let Ok(player_count_u8) = u8::try_from(player_count) else {
        return ERR_INVALID_CONFIG;
    };
    let Ok(entity_count_u16) = u16::try_from(entity_count) else {
        return ERR_INVALID_CONFIG;
    };
    let Ok(grid_width_u16) = u16::try_from(grid_width) else {
        return ERR_INVALID_CONFIG;
    };
    let Ok(grid_height_u16) = u16::try_from(grid_height) else {
        return ERR_INVALID_CONFIG;
    };
    let cfg = ArenaConfig {
        tick_hz: tick_hz_u8,
        player_count: player_count_u8,
        entity_count: entity_count_u16,
        grid_width: grid_width_u16,
        grid_height: grid_height_u16,
        enable_spatial: enable_spatial != 0,
    };

    with_slot(handle, |slot| match slot.sim.init(seed, cfg) {
        Ok(()) => {
            let max_bytes = slot.sim.max_snapshot_bytes();
            if slot.snap_buf.len() < max_bytes {
                slot.snap_buf.resize(max_bytes, 0);
            }
            0
        }
        Err(_) => ERR_INVALID_CONFIG,
    })
    .unwrap_or(ERR_INVALID_HANDLE)
}

#[unsafe(no_mangle)]
pub extern "C" fn arena_seed_obstacles(handle: u32, obstacle_percent: i32) -> i32 {
    with_slot(handle, |slot| {
        slot.sim.seed_obstacle_mask(obstacle_percent);
        0
    })
    .unwrap_or(ERR_INVALID_HANDLE)
}

#[unsafe(no_mangle)]
pub extern "C" fn arena_set_branch_id(handle: u32, branch_id: u32) -> i32 {
    with_slot(handle, |slot| {
        slot.sim.set_branch_id(branch_id);
        0
    })
    .unwrap_or(ERR_INVALID_HANDLE)
}

#[unsafe(no_mangle)]
pub extern "C" fn arena_get_tick(handle: u32) -> u32 {
    with_slot(handle, |slot| slot.sim.tick()).unwrap_or(0)
}

#[unsafe(no_mangle)]
pub extern "C" fn arena_max_snapshot_bytes(handle: u32) -> u32 {
    with_slot(handle, |slot| slot.sim.max_snapshot_bytes() as u32).unwrap_or(0)
}

#[unsafe(no_mangle)]
pub extern "C" fn arena_cmd_buf_ptr(handle: u32, min_commands: u32) -> *mut i32 {
    let count = min_commands as usize;
    if count > MAX_COMMANDS_PER_STEP {
        return std::ptr::null_mut();
    }
    let words = count * CMD_STRIDE_I32;
    with_slot(handle, |slot| {
        if slot.cmd_words.len() < words {
            slot.cmd_words.resize(words, 0);
        }
        slot.cmd_words.as_mut_ptr()
    })
    .unwrap_or(std::ptr::null_mut())
}

#[unsafe(no_mangle)]
pub extern "C" fn arena_step(handle: u32, tick: u32, cmd_count: u32) -> i32 {
    let count = cmd_count as usize;
    if count > MAX_COMMANDS_PER_STEP {
        return ERR_INVALID_COMMAND_COUNT;
    }
    with_slot(handle, |slot| {
        if !slot.sim.is_initialized() {
            return ERR_NOT_INITIALIZED;
        }
        let needed_words = count * CMD_STRIDE_I32;
        if slot.cmd_words.len() < needed_words {
            return ERR_INVALID_COMMAND_COUNT;
        }
        slot.parsed_cmds.clear();
        slot.parsed_cmds.reserve(count);
        for i in 0..count {
            let base = i * CMD_STRIDE_I32;
            slot.parsed_cmds.push(ArenaCommand {
                player_id: slot.cmd_words[base],
                kind: slot.cmd_words[base + 1],
                arg_a: slot.cmd_words[base + 2],
                arg_b: slot.cmd_words[base + 3],
            });
        }
        slot.sim.step(tick, &slot.parsed_cmds);
        0
    })
    .unwrap_or(ERR_INVALID_HANDLE)
}

#[unsafe(no_mangle)]
pub extern "C" fn arena_hash(handle: u32) -> *const u32 {
    with_slot(handle, |slot| {
        slot.digest_words = slot.sim.hash().to_words();
        slot.digest_words.as_ptr()
    })
    .unwrap_or(std::ptr::null())
}

#[unsafe(no_mangle)]
pub extern "C" fn arena_snap_buf_ptr(handle: u32, min_bytes: u32) -> *mut u8 {
    let needed = min_bytes as usize;
    if needed > MAX_SNAPSHOT_BYTES {
        return std::ptr::null_mut();
    }
    with_slot(handle, |slot| {
        if slot.snap_buf.len() < needed {
            slot.snap_buf.resize(needed, 0);
        }
        slot.snap_buf.as_mut_ptr()
    })
    .unwrap_or(std::ptr::null_mut())
}

#[unsafe(no_mangle)]
pub extern "C" fn arena_serialize(handle: u32) -> i32 {
    with_slot(handle, |slot| {
        if !slot.sim.is_initialized() {
            return ERR_NOT_INITIALIZED;
        }
        let max_bytes = slot.sim.max_snapshot_bytes();
        if slot.snap_buf.len() < max_bytes {
            slot.snap_buf.resize(max_bytes, 0);
        }
        match slot.sim.serialize_into(&mut slot.snap_buf) {
            Ok(written) => i32::try_from(written).unwrap_or(ERR_INVALID_SNAPSHOT),
            Err(_) => ERR_INVALID_SNAPSHOT,
        }
    })
    .unwrap_or(ERR_INVALID_HANDLE)
}

#[unsafe(no_mangle)]
pub extern "C" fn arena_deserialize(handle: u32, byte_len: u32) -> i32 {
    let len = byte_len as usize;
    with_slot(handle, |slot| {
        if slot.snap_buf.len() < len {
            return ERR_INVALID_SNAPSHOT;
        }
        match slot.sim.deserialize_in_place(&slot.snap_buf[..len]) {
            Ok(()) => 0,
            Err(_) => ERR_INVALID_SNAPSHOT,
        }
    })
    .unwrap_or(ERR_INVALID_HANDLE)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn abi_lifecycle_and_error_guards() {
        assert_eq!(arena_abi_version(), WASM_ABI_VERSION);
        assert_eq!(arena_destroy(0), ERR_INVALID_HANDLE);
        assert_eq!(arena_step(999_999, 1, 0), ERR_INVALID_HANDLE);

        let handle = arena_create();
        assert!(handle > 0);
        // Pre-init step/serialize return ERR_NOT_INITIALIZED without trapping or deadlocking
        assert_eq!(arena_step(handle, 1, 0), ERR_NOT_INITIALIZED);
        assert_eq!(arena_serialize(handle), ERR_NOT_INITIALIZED);
        assert!(arena_snap_buf_ptr(handle, (MAX_SNAPSHOT_BYTES as u32) + 1).is_null());

        assert_eq!(
            arena_init(handle, 42, 25, 2, 16, 16, 16, 1),
            ERR_INVALID_CONFIG
        );
        assert_eq!(arena_init(handle, 42, 20, 2, 16, 16, 16, 1), 0);
        assert_eq!(arena_seed_obstacles(handle, 12), 0);
        assert_eq!(arena_step(handle, 1, 0), 0);
        assert_eq!(arena_get_tick(handle), 1);

        // 1x1, 1x2, and 2x1 spatial grids must not panic on ARENA_CMD_TOGGLE_WALL
        for (gw, gh) in [(1u32, 1u32), (1, 2), (2, 1)] {
            let edge = arena_create();
            assert_eq!(arena_init(edge, 7, 20, 2, 4, gw, gh, 1), 0);
            let cmd_ptr = arena_cmd_buf_ptr(edge, 1);
            assert!(!cmd_ptr.is_null());
            // SAFETY: cmd_ptr points to at least 4 i32 words allocated in edge's cmd_words.
            unsafe {
                *cmd_ptr = 1;
                *cmd_ptr.add(1) = crate::arena::ARENA_CMD_TOGGLE_WALL;
                *cmd_ptr.add(2) = 1;
                *cmd_ptr.add(3) = 1;
            }
            assert_eq!(arena_step(edge, 1, 1), 0);
            assert_eq!(arena_destroy(edge), 0);
        }

        let written = arena_serialize(handle);
        assert_eq!(written as u32, arena_max_snapshot_bytes(handle));
        assert_eq!(arena_deserialize(handle, written as u32), 0);
        assert_eq!(arena_destroy(handle), 0);
        assert_eq!(arena_destroy(handle), ERR_INVALID_HANDLE);
    }
}
