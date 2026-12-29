use std::collections::BTreeMap;
use std::env;
use std::fmt::Write as _;
use std::fs;
use std::path::PathBuf;

const TUNING_REL_PATH: &str = "../src/game/sim/tidebreakTuning.json";

const EXPECTED_KEYS: &[(&str, &str)] = &[
    ("coreMaxHp", "CORE_MAX_HP"),
    ("coreHalfTiles", "CORE_HALF_TILES"),
    ("wallCostPerTile", "WALL_COST_PER_TILE"),
    ("wallRefundPerTile", "WALL_REFUND_PER_TILE"),
    ("spawnerCost", "SPAWNER_COST"),
    ("spawnerMaxHp", "SPAWNER_MAX_HP"),
    ("turretCost", "TURRET_COST"),
    ("turretMaxHp", "TURRET_MAX_HP"),
    ("turretRangeTiles", "TURRET_RANGE_TILES"),
    ("turretDamage", "TURRET_DAMAGE"),
    ("turretCooldownTicks", "TURRET_COOLDOWN_TICKS"),
    ("turretMaxTargets", "TURRET_MAX_TARGETS"),
    ("bombCost", "BOMB_COST"),
    ("bombKillRadiusTiles", "BOMB_KILL_RADIUS_TILES"),
    ("bombPushRadiusTiles", "BOMB_PUSH_RADIUS_TILES"),
    ("bombDamage", "BOMB_DAMAGE"),
    ("lureCost", "LURE_COST"),
    ("lureMaxHp", "LURE_MAX_HP"),
    ("lureRangeTiles", "LURE_RANGE_TILES"),
    ("lureFeedRadiusTiles", "LURE_FEED_RADIUS_TILES"),
    ("beaconOrbitRadiusTiles", "BEACON_ORBIT_RADIUS_TILES"),
    ("beaconInnerRadiusTiles", "BEACON_INNER_RADIUS_TILES"),
    ("passiveFluxIntervalTicks", "PASSIVE_FLUX_INTERVAL_TICKS"),
    ("passiveFluxAmount", "PASSIVE_FLUX_AMOUNT"),
    ("hiveCount", "HIVE_COUNT"),
    ("hiveMaxHp", "HIVE_MAX_HP"),
    ("hiveKillReward", "HIVE_KILL_REWARD"),
    ("enemyKillReward", "ENEMY_KILL_REWARD"),
    ("startingResources", "STARTING_RESOURCES"),
    ("friendlyHp", "FRIENDLY_HP"),
    ("friendlySpeedQ10", "FRIENDLY_SPEED_Q10"),
    ("friendlyDamage", "FRIENDLY_DAMAGE"),
    ("enemySwarmerHp", "ENEMY_SWARMER_HP"),
    ("enemySwarmerSpeedQ10", "ENEMY_SWARMER_SPEED_Q10"),
    ("enemySwarmerDamage", "ENEMY_SWARMER_DAMAGE"),
    ("enemyBreacherHp", "ENEMY_BREACHER_HP"),
    ("enemyBreacherSpeedQ10", "ENEMY_BREACHER_SPEED_Q10"),
    ("enemyBreacherDamage", "ENEMY_BREACHER_DAMAGE"),
    ("enemyWallDamage", "ENEMY_WALL_DAMAGE"),
    ("breacherWallDamage", "BREACHER_WALL_DAMAGE"),
    ("maxStepDeltaQ10", "MAX_STEP_DELTA_Q10"),
    ("spawnIntervalTicks", "SPAWN_INTERVAL_TICKS"),
    ("wavePeriodTicks", "WAVE_PERIOD_TICKS"),
    ("friendlyCapPct", "FRIENDLY_CAP_PCT"),
    ("initialFriendlyPct", "INITIAL_FRIENDLY_PCT"),
];

const POSITIVE_KEYS: &[&str] = &[
    "coreHalfTiles",
    "turretMaxTargets",
    "passiveFluxIntervalTicks",
    "hiveCount",
    "spawnIntervalTicks",
    "wavePeriodTicks",
];

struct JsonParser<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> JsonParser<'a> {
    fn new(src: &'a str) -> Self {
        Self {
            bytes: src.as_bytes(),
            pos: 0,
        }
    }

    fn skip_ws(&mut self) {
        while self.pos < self.bytes.len()
            && matches!(self.bytes[self.pos], b' ' | b'\n' | b'\r' | b'\t')
        {
            self.pos += 1;
        }
    }

    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }

    fn expect_byte(&mut self, expected: u8) -> Result<(), String> {
        self.skip_ws();
        match self.peek() {
            Some(b) if b == expected => {
                self.pos += 1;
                Ok(())
            }
            Some(b) => Err(format!(
                "expected '{}' at byte {}, found '{}'",
                expected as char, self.pos, b as char
            )),
            None => Err(format!(
                "expected '{}' at byte {}, reached EOF",
                expected as char, self.pos
            )),
        }
    }

    fn parse_key(&mut self) -> Result<String, String> {
        self.expect_byte(b'"')?;
        let start = self.pos;
        while self.pos < self.bytes.len() {
            let b = self.bytes[self.pos];
            if b == b'"' {
                let key = std::str::from_utf8(&self.bytes[start..self.pos])
                    .map_err(|e| format!("invalid UTF-8 key: {e}"))?
                    .to_owned();
                self.pos += 1;
                return Ok(key);
            }
            if !b.is_ascii_alphanumeric() && b != b'_' {
                return Err(format!(
                    "unsupported character '{}' in tuning key at byte {}",
                    b as char, self.pos
                ));
            }
            self.pos += 1;
        }
        Err("unterminated string key in tuning JSON".to_owned())
    }

    fn parse_i32(&mut self) -> Result<i32, String> {
        self.skip_ws();
        let start = self.pos;
        if self.peek() == Some(b'-') {
            self.pos += 1;
        }
        let digits_start = self.pos;
        while self.pos < self.bytes.len() && self.bytes[self.pos].is_ascii_digit() {
            self.pos += 1;
        }
        if self.pos == digits_start {
            return Err(format!("expected integer value at byte {}", self.pos));
        }
        if matches!(self.peek(), Some(b'.' | b'e' | b'E')) {
            return Err(format!("non-integer numeric literal at byte {}", self.pos));
        }
        let raw = std::str::from_utf8(&self.bytes[start..self.pos])
            .map_err(|e| format!("invalid integer UTF-8: {e}"))?;
        if (raw.starts_with('0') && raw.len() > 1) || (raw.starts_with("-0") && raw.len() > 2) {
            return Err(format!("leading zeros not allowed in JSON integer: {raw}"));
        }
        raw.parse::<i32>()
            .map_err(|e| format!("integer '{raw}' out of i32 range: {e}"))
    }

    fn parse_flat_i32_object(&mut self) -> Result<BTreeMap<String, i32>, String> {
        let mut map = BTreeMap::new();
        self.expect_byte(b'{')?;
        self.skip_ws();
        if self.peek() == Some(b'}') {
            self.pos += 1;
            self.skip_ws();
            if self.pos != self.bytes.len() {
                return Err(format!(
                    "trailing content after JSON object at byte {}",
                    self.pos
                ));
            }
            return Ok(map);
        }

        loop {
            let key = self.parse_key()?;
            self.expect_byte(b':')?;
            let value = self.parse_i32()?;
            if map.insert(key.clone(), value).is_some() {
                return Err(format!("duplicate key '{key}' in {TUNING_REL_PATH}"));
            }
            self.skip_ws();
            match self.peek() {
                Some(b',') => {
                    self.pos += 1;
                }
                Some(b'}') => {
                    self.pos += 1;
                    break;
                }
                Some(b) => {
                    return Err(format!(
                        "expected ',' or '}}' at byte {}, found '{}'",
                        self.pos, b as char
                    ));
                }
                None => return Err("unexpected EOF while parsing tuning JSON object".to_owned()),
            }
        }

        self.skip_ws();
        if self.pos != self.bytes.len() {
            return Err(format!(
                "trailing content after JSON object at byte {}",
                self.pos
            ));
        }
        Ok(map)
    }
}

fn main() {
    println!("cargo:rerun-if-changed={TUNING_REL_PATH}");

    let manifest_dir =
        PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR not set"));
    let json_path = manifest_dir.join(TUNING_REL_PATH);
    let raw = fs::read_to_string(&json_path)
        .unwrap_or_else(|e| panic!("failed to read {}: {e}", json_path.display()));

    let parsed = JsonParser::new(&raw)
        .parse_flat_i32_object()
        .unwrap_or_else(|e| panic!("failed to parse {}: {e}", json_path.display()));

    let expected_lookup: BTreeMap<&str, &str> = EXPECTED_KEYS.iter().copied().collect();
    for key in parsed.keys() {
        if !expected_lookup.contains_key(key.as_str()) {
            panic!("unknown tuning key '{key}' in {TUNING_REL_PATH}");
        }
    }

    let mut out =
        String::from("// @generated by apps/tidebreak/rust/build.rs from tidebreakTuning.json\n");
    for &(json_key, const_name) in EXPECTED_KEYS {
        let Some(&value) = parsed.get(json_key) else {
            panic!("missing required tuning key '{json_key}' in {TUNING_REL_PATH}");
        };
        if POSITIVE_KEYS.contains(&json_key) && value <= 0 {
            panic!("tuning key '{json_key}' must be > 0, got {value}");
        }
        if matches!(json_key, "friendlyCapPct" | "initialFriendlyPct")
            && !(0..=100).contains(&value)
        {
            panic!("tuning key '{json_key}' must be in 0..=100, got {value}");
        }
        writeln!(out, "pub const {const_name}: i32 = {value};").expect("write to String failed");
    }
    writeln!(
        out,
        "pub const TURRET_RANGE_Q10: i32 = TURRET_RANGE_TILES * 1024;"
    )
    .expect("write to String failed");

    let out_dir = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR not set"));
    let dest = out_dir.join("tidebreak_tuning.rs");
    fs::write(&dest, out).unwrap_or_else(|e| panic!("failed to write {}: {e}", dest.display()));
}
