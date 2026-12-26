pub mod sim;
pub mod spatial;
pub mod util;

use std::sync::{Mutex, OnceLock};

use crate::sim::{
    MAX_GRID_SIZE, MAX_PACKED_RENDER_UNITS, MAX_UNIT_CAP, TidebreakCommand, TidebreakSim,
    UNIT_STRIDE_I32, ViewportRect, compute_snapshot_bytes,
};

pub const TIDEBREAK_WASM_ABI_VERSION: u32 = 1;
const MAX_COMMANDS: usize = 65_536;
const MAX_SNAPSHOT_BYTES: usize = compute_snapshot_bytes(MAX_GRID_SIZE, MAX_UNIT_CAP);

struct WasmSlot {
    sim: TidebreakSim,
    cmd_words: Vec<i32>,
    parsed_cmds: Vec<TidebreakCommand>,
    snap_buf: Vec<u8>,
    render_words: Vec<i32>,
    hud_words: [i32; 22],
    digest_words: [u32; 6],
}

impl WasmSlot {
    fn new() -> Self {
        Self {
            sim: TidebreakSim::new(),
            cmd_words: Vec::new(),
            parsed_cmds: Vec::new(),
            snap_buf: Vec::new(),
            render_words: Vec::new(),
            hud_words: [0; 22],
            digest_words: [0; 6],
        }
    }
}

fn registry() -> &'static Mutex<Vec<Option<Box<WasmSlot>>>> {
    static REG: OnceLock<Mutex<Vec<Option<Box<WasmSlot>>>>> = OnceLock::new();
    REG.get_or_init(|| Mutex::new(Vec::new()))
}

fn with_slot<R>(handle: u32, f: impl FnOnce(&mut WasmSlot) -> R) -> Option<R> {
    if handle == 0 {
        return None;
    }
    let mut table = registry().lock().ok()?;
    Some(f(table.get_mut((handle - 1) as usize)?.as_deref_mut()?))
}

#[unsafe(no_mangle)]
pub extern "C" fn tidebreak_abi_version() -> u32 {
    TIDEBREAK_WASM_ABI_VERSION
}

#[unsafe(no_mangle)]
pub extern "C" fn tidebreak_create() -> u32 {
    let Ok(mut table) = registry().lock() else {
        return 0;
    };
    for (idx, entry) in table.iter_mut().enumerate() {
        if entry.is_none() {
            *entry = Some(Box::new(WasmSlot::new()));
            return (idx + 1) as u32;
        }
    }
    table.push(Some(Box::new(WasmSlot::new())));
    table.len() as u32
}

#[unsafe(no_mangle)]
pub extern "C" fn tidebreak_destroy(handle: u32) -> i32 {
    if handle == 0 {
        return -1;
    }
    let Ok(mut table) = registry().lock() else {
        return -1;
    };
    match table.get_mut((handle - 1) as usize) {
        Some(slot) if slot.is_some() => {
            *slot = None;
            0
        }
        _ => -1,
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn tidebreak_init(
    handle: u32,
    seed: u32,
    tick_hz: u32,
    grid_size: u32,
    max_units: u32,
    initial_units: u32,
) -> i32 {
    with_slot(handle, |s| {
        if s.sim
            .init(
                seed,
                tick_hz,
                grid_size as usize,
                max_units as usize,
                initial_units as usize,
            )
            .is_err()
        {
            return -2;
        }
        let sb = s.sim.max_snapshot_bytes();
        if s.snap_buf.len() < sb {
            s.snap_buf.resize(sb, 0);
        }
        let rw = (max_units as usize).min(MAX_PACKED_RENDER_UNITS) * UNIT_STRIDE_I32;
        if s.render_words.len() < rw {
            s.render_words.resize(rw, 0);
        }
        0
    })
    .unwrap_or(-1)
}

#[unsafe(no_mangle)]
pub extern "C" fn tidebreak_set_branch_id(handle: u32, branch_id: u32) -> i32 {
    with_slot(handle, |s| {
        s.sim.branch_id = branch_id;
        0
    })
    .unwrap_or(-1)
}

#[unsafe(no_mangle)]
pub extern "C" fn tidebreak_get_tick(handle: u32) -> u32 {
    with_slot(handle, |s| s.sim.tick).unwrap_or(0)
}

#[unsafe(no_mangle)]
pub extern "C" fn tidebreak_max_snapshot_bytes(handle: u32) -> u32 {
    with_slot(handle, |s| s.sim.max_snapshot_bytes() as u32).unwrap_or(0)
}

#[unsafe(no_mangle)]
pub extern "C" fn tidebreak_cmd_buf_ptr(handle: u32, min_cmds: u32) -> *mut i32 {
    if (min_cmds as usize) > MAX_COMMANDS {
        return std::ptr::null_mut();
    }
    let words = (min_cmds as usize) * 4;
    with_slot(handle, |s| {
        if s.cmd_words.len() < words {
            s.cmd_words.resize(words, 0);
        }
        s.cmd_words.as_mut_ptr()
    })
    .unwrap_or(std::ptr::null_mut())
}

#[unsafe(no_mangle)]
pub extern "C" fn tidebreak_step(handle: u32, tick: u32, cmd_count: u32) -> i32 {
    let n = cmd_count as usize;
    if n > MAX_COMMANDS {
        return -4;
    }
    with_slot(handle, |s| {
        if !s.sim.is_initialized() {
            return -5;
        }
        if s.cmd_words.len() < n * 4 {
            return -4;
        }
        s.parsed_cmds.clear();
        for i in 0..n {
            let b = i * 4;
            s.parsed_cmds.push(TidebreakCommand {
                kind: s.cmd_words[b],
                arg_a: s.cmd_words[b + 1],
                arg_b: s.cmd_words[b + 2],
                arg_c: s.cmd_words[b + 3],
            });
        }
        s.sim.step(tick, &s.parsed_cmds);
        0
    })
    .unwrap_or(-1)
}

#[unsafe(no_mangle)]
pub extern "C" fn tidebreak_hash(handle: u32) -> *const u32 {
    with_slot(handle, |s| {
        s.digest_words = s.sim.hash().to_words();
        s.digest_words.as_ptr()
    })
    .unwrap_or(std::ptr::null())
}

#[unsafe(no_mangle)]
pub extern "C" fn tidebreak_snap_buf_ptr(handle: u32, min_bytes: u32) -> *mut u8 {
    let n = min_bytes as usize;
    if n > MAX_SNAPSHOT_BYTES {
        return std::ptr::null_mut();
    }
    with_slot(handle, |s| {
        if s.snap_buf.len() < n {
            s.snap_buf.resize(n, 0);
        }
        s.snap_buf.as_mut_ptr()
    })
    .unwrap_or(std::ptr::null_mut())
}

#[unsafe(no_mangle)]
pub extern "C" fn tidebreak_serialize(handle: u32) -> i32 {
    with_slot(handle, |s| {
        if !s.sim.is_initialized() {
            return -5;
        }
        let max_b = s.sim.max_snapshot_bytes();
        if s.snap_buf.len() < max_b {
            s.snap_buf.resize(max_b, 0);
        }
        s.sim
            .serialize_into(&mut s.snap_buf)
            .ok()
            .and_then(|w| i32::try_from(w).ok())
            .unwrap_or(-3)
    })
    .unwrap_or(-1)
}

#[unsafe(no_mangle)]
pub extern "C" fn tidebreak_deserialize(handle: u32, byte_len: u32) -> i32 {
    let len = byte_len as usize;
    with_slot(handle, |s| {
        if s.snap_buf.len() < len || s.sim.deserialize_in_place(&s.snap_buf[..len]).is_err() {
            return -3;
        }
        let rw = s.sim.max_units.min(MAX_PACKED_RENDER_UNITS) * UNIT_STRIDE_I32;
        if s.render_words.len() < rw {
            s.render_words.resize(rw, 0);
        }
        0
    })
    .unwrap_or(-1)
}

#[unsafe(no_mangle)]
pub extern "C" fn tidebreak_pack_render_frame(
    handle: u32,
    min_x: i32,
    min_y: i32,
    max_x: i32,
    max_y: i32,
    max_out: u32,
) -> i32 {
    with_slot(handle, |s| {
        if !s.sim.is_initialized() {
            return -5;
        }
        let cap = (max_out as usize).min(MAX_PACKED_RENDER_UNITS);
        if s.render_words.len() < cap * UNIT_STRIDE_I32 {
            s.render_words.resize(cap * UNIT_STRIDE_I32, 0);
        }
        s.sim.pack_render_frame(
            ViewportRect {
                min_x,
                min_y,
                max_x,
                max_y,
            },
            cap,
            &mut s.render_words,
            &mut s.hud_words,
        ) as i32
    })
    .unwrap_or(-1)
}

#[unsafe(no_mangle)]
pub extern "C" fn tidebreak_render_buf_ptr(handle: u32) -> *const i32 {
    with_slot(handle, |s| s.render_words.as_ptr()).unwrap_or(std::ptr::null())
}

#[unsafe(no_mangle)]
pub extern "C" fn tidebreak_hud_words_ptr(handle: u32) -> *const i32 {
    with_slot(handle, |s| s.hud_words.as_ptr()).unwrap_or(std::ptr::null())
}

#[unsafe(no_mangle)]
pub extern "C" fn tidebreak_structs_ptr(handle: u32) -> *const i32 {
    with_slot(handle, |s| s.sim.structs.as_ptr()).unwrap_or(std::ptr::null())
}

#[unsafe(no_mangle)]
pub extern "C" fn tidebreak_struct_count(handle: u32) -> u32 {
    with_slot(handle, |s| s.sim.structure_count as u32).unwrap_or(0)
}

#[unsafe(no_mangle)]
pub extern "C" fn tidebreak_fx_buf_ptr(handle: u32) -> *const i32 {
    with_slot(handle, |s| s.sim.fx_buf.as_ptr()).unwrap_or(std::ptr::null())
}

#[unsafe(no_mangle)]
pub extern "C" fn tidebreak_fx_count(handle: u32) -> u32 {
    with_slot(handle, |s| s.sim.fx_count as u32).unwrap_or(0)
}

#[unsafe(no_mangle)]
pub extern "C" fn tidebreak_grid_ptr(handle: u32) -> *const u8 {
    with_slot(handle, |s| s.sim.grid.as_ptr()).unwrap_or(std::ptr::null())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wasm_abi_lifecycle_and_pack_frame() {
        assert_eq!(tidebreak_abi_version(), TIDEBREAK_WASM_ABI_VERSION);
        let h = tidebreak_create();
        assert!(h > 0);
        assert_eq!(tidebreak_step(h, 1, 0), -5);
        assert_eq!(tidebreak_init(h, 123, 20, 48, 200, 200), 0);
        assert_eq!(tidebreak_step(h, 1, 0), 0);
        assert_eq!(tidebreak_get_tick(h), 1);
        assert!(tidebreak_pack_render_frame(h, 0, 0, 48 * 1024, 48 * 1024, 200) > 0);
        let snap_len = tidebreak_serialize(h);
        assert!(snap_len > 0);
        assert_eq!(tidebreak_deserialize(h, snap_len as u32), 0);
        assert_eq!(tidebreak_destroy(h), 0);
    }
}
