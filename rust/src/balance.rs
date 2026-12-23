//! Load balancing on the caller (SPEC 13.5, PLANUNG 65 step 4e.1): reading `load`, `hw` and
//! `needs`, filtering by `must`, tiers by `should` and by the limit `max`, the expected waiting
//! time `cost`, drawing two weighted by `f`, fixed by key (rendezvous), pauses after failures and
//! whether a call may be repeated. Only data and functions; the same as balance.ts and
//! balance.go, checked with vectors/balance.json.

use crate::cbor::Value;
use blake2::{Blake2s256, Digest};
use std::collections::HashMap;
use std::fmt;

/// A load report is stale after this long and counts as unknown (13.5).
pub const LOAD_STALE_MS: f64 = 30_000.0;
/// Failures in a row that pause a provider, and how long (13.5).
pub const FAILS_TO_PAUSE: u32 = 3;
/// How long a provider stays paused after [`FAILS_TO_PAUSE`] failures in a row (ms, 13.5).
pub const PAUSE_MS: f64 = 30_000.0;
/// How long a provider is avoided after `429`.
pub const AVOID_429_MS: f64 = 5_000.0;
/// Measured durations replace the estimate from this many calls on (PLANUNG L6).
pub const MEASURED_FROM: u32 = 5;
/// Weight of a new duration in the moving average (PLANUNG L6).
pub const EWMA_WEIGHT: f64 = 0.2;
/// Retries at another provider per call (13.5).
pub const MAX_RETRIES: u32 = 2;

/// Resources that can decide the choice.
pub const RESOURCES: [&str; 4] = ["cpu", "gpu", "ram", "net"];

/// `load`, `hw` or `needs` do not have the form of 13.5.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BalanceFormat(pub String);

impl fmt::Display for BalanceFormat {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "balance-format: {}", self.0)
    }
}

impl std::error::Error for BalanceFormat {}

type R<T> = Result<T, BalanceFormat>;

/// One GPU in `hw.gpu` (13.5): VRAM in MB, points (100 = reference) and the supported
/// APIs (`cuda`, `rocm`, `metal`, `vulkan`, `webgpu`).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Gpu {
    pub vram: u64,
    pub score: u64,
    pub api: Vec<String>,
}

/// `hw.cpu` (13.5): number of cores and points per core (100 = reference).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct HwCpu {
    pub cores: Option<u64>,
    pub score: Option<u64>,
}

/// `hw.net` (13.5): the provider's connection upstream and downstream in KB/s.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct HwNet {
    pub up: u64,
    pub down: u64,
}

/// The equipment of a provider.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Hw {
    pub cpu: Option<HwCpu>,
    pub ram: Option<u64>,
    pub gpu: Option<Vec<Gpu>>,
    pub net: Option<HwNet>,
}

/// Free resources of a provider; what a node cannot measure it leaves out (`cpu` optional since
/// 0.63, `ram` and `net` since 0.64; PLANUNG L7, L11).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Load {
    pub cpu: Option<u64>,
    pub ram: Option<u64>,
    pub net: Option<u64>,
    pub open: u64,
    pub max: u64,
    pub gpu: Option<u64>,
    pub vram: Option<u64>,
}

/// CPU part of a requirement (13.5): at least `cores` cores, `score` points per core and
/// `free` percent free CPU.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ReqCpu {
    pub cores: Option<u64>,
    pub score: Option<u64>,
    pub free: Option<u64>,
}

/// GPU part of a requirement (13.5): one GPU with at least `vram` MB VRAM and `score`
/// points that offers one of the APIs in `api`, and `free` percent free GPU. Any GPU
/// requirement also needs proof that there is a GPU.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ReqGpu {
    pub vram: Option<u64>,
    pub score: Option<u64>,
    pub api: Option<Vec<String>>,
    pub free: Option<u64>,
}

/// Network part of a requirement (13.5) in KB/s: `up` is compared with the free
/// bandwidth from `load.net`, `down` with the connection `hw.net.down`.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ReqNet {
    pub up: Option<u64>,
    pub down: Option<u64>,
}

/// The `must` or `should` part of `needs`. `unknown`: keys of a later version, under `must`
/// never met, under `should` skipped (PLANUNG L8).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Requirement {
    pub cpu: Option<ReqCpu>,
    pub ram: Option<u64>,
    pub gpu: Option<ReqGpu>,
    pub net: Option<ReqNet>,
    /// Groups the provider must prove (4e.6, PLANUNG GZ7), always as the AND form: each inner
    /// list means "one of these", all inner lists must hold; `["a", "b"]` is `[["a", "b"]]`.
    pub groups: Option<Vec<Vec<String>>>,
    pub unknown: Vec<String>,
}

/// The needs of a method (`$describe`, 13.5).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Needs {
    pub must: Option<Requirement>,
    pub should: Option<Requirement>,
    pub important: Option<Vec<String>>,
}

/// Moving average of the duration until `DONE` and the number of measurements.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Measured {
    pub ms: f64,
    pub count: u32,
}

/// What the caller knows about a provider; `hw` holds while the connection does (PLANUNG L1).
#[derive(Clone, Debug, Default)]
pub struct Candidate {
    pub id: Vec<u8>,
    pub rtt_ms: f64,
    pub own_open: u64,
    pub load: Option<Load>,
    pub load_age_ms: f64,
    pub hw: Option<Hw>,
    pub measured: Option<Measured>,
    /// `ok`, `paused`, `probe` or `avoid` (from [`Health::state`]); empty counts as `ok`.
    pub state: String,
    /// Groups the provider proves with tokens of a root the caller trusts (4e.6, PLANUNG
    /// GZ3–GZ6), sorted; `None` = cannot be checked. Never what it claims itself.
    pub groups: Option<Vec<String>>,
}

/// A provider left out, with the reason `groups`, `must`, `paused` or `avoid` (groups before
/// must, PLANUNG GZ9).
#[derive(Clone, Debug, PartialEq)]
pub struct Excluded {
    pub id: Vec<u8>,
    pub reason: String,
}

/// A candidate with its tier (0 fits, 1 misses `should`, 2 at its limit `max`), `f`, `d` and `cost`.
#[derive(Clone, Debug)]
pub struct Ranked {
    pub candidate: Candidate,
    pub tier: u8,
    pub f: f64,
    pub d: f64,
    pub cost: f64,
}

// ---------- reading ----------

const MAX_INT: u64 = 9_007_199_254_740_991;

fn bad<T>(what: String) -> R<T> {
    Err(BalanceFormat(what))
}

fn map<'a>(v: &'a Value, what: &str) -> R<Vec<(&'a str, &'a Value)>> {
    let Value::Map(m) = v else {
        return bad(format!("{what}: map expected"));
    };
    let mut out = Vec::new();
    for (k, x) in m {
        let Value::Text(k) = k else {
            return bad(format!("{what}: text keys expected"));
        };
        out.push((k.as_str(), x));
    }
    Ok(out)
}

fn get<'a>(m: &[(&str, &'a Value)], k: &str) -> Option<&'a Value> {
    m.iter().find(|(x, _)| *x == k).map(|(_, v)| *v)
}

fn unknown_keys(m: &[(&str, &Value)], prefix: &str, allowed: &[&str]) -> Vec<String> {
    m.iter()
        .filter(|(k, _)| !allowed.contains(k))
        .map(|(k, _)| format!("{prefix}{k}"))
        .collect()
}

fn uint(v: Option<&Value>, what: &str, max: u64) -> R<u64> {
    match v {
        Some(Value::Int(n)) if *n >= 0 && *n <= max as i128 => Ok(*n as u64),
        _ => bad(format!("{what}: whole number 0–{max} expected")),
    }
}

fn opt(m: &[(&str, &Value)], k: &str, what: &str, max: u64) -> R<Option<u64>> {
    match get(m, k) {
        None => Ok(None),
        Some(v) => uint(Some(v), &format!("{what}.{k}"), max).map(Some),
    }
}

fn strings(v: Option<&Value>, what: &str) -> R<Vec<String>> {
    let Some(Value::Array(a)) = v else {
        return bad(format!("{what}: list of text expected"));
    };
    a.iter()
        .map(|x| match x {
            Value::Text(s) => Ok(s.clone()),
            _ => bad(format!("{what}: list of text expected")),
        })
        .collect()
}

/// Limits of `groups` in a requirement (PLANUNG GZ7).
pub const MAX_GROUPS: usize = 16;
/// At most this many inner lists in `groups`.
pub const MAX_GROUP_LISTS: usize = 8;

/// Group names as in tokens (SPEC 8.3, PLANUNG GZ1): ASCII letters, digits and `_ . : / -`,
/// 1–128 bytes.
pub fn is_group_name(s: &str) -> bool {
    (1..=128).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.:/-".contains(&b))
}

fn group_list(v: &Value, what: &str) -> R<Vec<String>> {
    let Value::Array(a) = v else {
        return bad(format!("{what}: 1–{MAX_GROUPS} group names expected"));
    };
    if a.is_empty() || a.len() > MAX_GROUPS {
        return bad(format!("{what}: 1–{MAX_GROUPS} group names expected"));
    }
    let mut out: Vec<String> = Vec::new();
    for x in a {
        match x {
            Value::Text(s) if is_group_name(s) => {
                if !out.contains(s) {
                    out.push(s.clone());
                }
            }
            _ => {
                return bad(format!(
                    "{what}: group name expected (ASCII letters, digits, _ . : / -, 1–128 bytes)"
                ));
            }
        }
    }
    Ok(out)
}

/// Reads `groups` of a requirement (PLANUNG GZ7): a list of names ("one of") or a list of such
/// lists (each "one of", all must hold); returned always as the list of lists.
pub fn parse_groups(v: &Value, what: &str) -> R<Vec<Vec<String>>> {
    let Value::Array(a) = v else {
        return bad(format!("{what}: list of group names or of lists expected"));
    };
    if a.is_empty() {
        return bad(format!("{what}: list of group names or of lists expected"));
    }
    if a.iter().all(|x| matches!(x, Value::Text(_))) {
        return Ok(vec![group_list(v, what)?]);
    }
    if !a.iter().all(|x| matches!(x, Value::Array(_))) {
        return bad(format!("{what}: names and lists mixed"));
    }
    if a.len() > MAX_GROUP_LISTS {
        return bad(format!("{what}: at most {MAX_GROUP_LISTS} lists"));
    }
    let out = a
        .iter()
        .map(|x| group_list(x, what))
        .collect::<R<Vec<_>>>()?;
    if out.iter().map(Vec::len).sum::<usize>() > MAX_GROUPS {
        return bad(format!("{what}: at most {MAX_GROUPS} group names in all"));
    }
    Ok(out)
}

fn score(n: u64, what: &str) -> R<u64> {
    let x = n / 25;
    if !n.is_multiple_of(25) || x == 0 || x & (x - 1) != 0 {
        return bad(format!("{what}: power of two times 25 expected"));
    }
    Ok(n)
}

/// Reads `hw` (13.5); scores must be powers of two times 25; keys of later versions are read over.
pub fn parse_hw(v: &Value) -> R<Hw> {
    let m = map(v, "hw")?;
    let mut out = Hw::default();
    if let Some(c) = get(&m, "cpu") {
        let cm = map(c, "hw.cpu")?;
        let s = opt(&cm, "score", "hw.cpu", MAX_INT)?;
        if let Some(s) = s {
            score(s, "hw.cpu.score")?;
        }
        out.cpu = Some(HwCpu {
            cores: opt(&cm, "cores", "hw.cpu", MAX_INT)?,
            score: s,
        });
    }
    out.ram = opt(&m, "ram", "hw", MAX_INT)?;
    if let Some(g) = get(&m, "gpu") {
        let Value::Array(list) = g else {
            return bad("hw.gpu: list expected".into());
        };
        let mut gpus = Vec::new();
        for (i, x) in list.iter().enumerate() {
            let what = format!("hw.gpu[{i}]");
            let gm = map(x, &what)?;
            let s = uint(get(&gm, "score"), &format!("{what}.score"), MAX_INT)?;
            score(s, &format!("{what}.score"))?;
            gpus.push(Gpu {
                vram: uint(get(&gm, "vram"), &format!("{what}.vram"), MAX_INT)?,
                score: s,
                api: strings(get(&gm, "api"), &format!("{what}.api"))?,
            });
        }
        out.gpu = Some(gpus);
    }
    if let Some(n) = get(&m, "net") {
        let nm = map(n, "hw.net")?;
        out.net = Some(HwNet {
            up: uint(get(&nm, "up"), "hw.net.up", MAX_INT)?,
            down: uint(get(&nm, "down"), "hw.net.down", MAX_INT)?,
        });
    }
    Ok(out)
}

/// Reads `load` with an optional `hw` (13.5).
pub fn parse_load(v: &Value) -> R<(Load, Option<Hw>)> {
    let m = map(v, "load")?;
    let load = Load {
        ram: opt(&m, "ram", "load", MAX_INT)?,
        net: opt(&m, "net", "load", MAX_INT)?,
        open: uint(get(&m, "open"), "load.open", MAX_INT)?,
        max: uint(get(&m, "max"), "load.max", MAX_INT)?,
        cpu: opt(&m, "cpu", "load", 100)?,
        gpu: opt(&m, "gpu", "load", 100)?,
        vram: opt(&m, "vram", "load", MAX_INT)?,
    };
    let hw = match get(&m, "hw") {
        Some(h) => Some(parse_hw(h)?),
        None => None,
    };
    Ok((load, hw))
}

/// Reads a requirement (`must` or `should` of `needs`, or the default of a balancer, GZ10).
pub fn parse_requirement(v: &Value, what: &str) -> R<Requirement> {
    let m = map(v, what)?;
    let mut out = Requirement {
        unknown: unknown_keys(&m, "", &["cpu", "ram", "gpu", "net", "groups"]),
        ..Default::default()
    };
    if let Some(c) = get(&m, "cpu") {
        let cm = map(c, &format!("{what}.cpu"))?;
        out.unknown
            .extend(unknown_keys(&cm, "cpu.", &["cores", "score", "free"]));
        let w = format!("{what}.cpu");
        out.cpu = Some(ReqCpu {
            cores: opt(&cm, "cores", &w, MAX_INT)?,
            score: opt(&cm, "score", &w, MAX_INT)?,
            free: opt(&cm, "free", &w, 100)?,
        });
    }
    out.ram = opt(&m, "ram", what, MAX_INT)?;
    if let Some(g) = get(&m, "gpu") {
        let w = format!("{what}.gpu");
        let gm = map(g, &w)?;
        out.unknown
            .extend(unknown_keys(&gm, "gpu.", &["vram", "score", "api", "free"]));
        out.gpu = Some(ReqGpu {
            vram: opt(&gm, "vram", &w, MAX_INT)?,
            score: opt(&gm, "score", &w, MAX_INT)?,
            free: opt(&gm, "free", &w, 100)?,
            api: match get(&gm, "api") {
                Some(a) => Some(strings(Some(a), &format!("{w}.api"))?),
                None => None,
            },
        });
    }
    if let Some(n) = get(&m, "net") {
        let w = format!("{what}.net");
        let nm = map(n, &w)?;
        out.unknown
            .extend(unknown_keys(&nm, "net.", &["up", "down"]));
        out.net = Some(ReqNet {
            up: opt(&nm, "up", &w, MAX_INT)?,
            down: opt(&nm, "down", &w, MAX_INT)?,
        });
    }
    if let Some(g) = get(&m, "groups") {
        out.groups = Some(parse_groups(g, &format!("{what}.groups"))?);
    }
    out.unknown.sort();
    Ok(out)
}

/// Reads `needs` from `$describe` (13.5). The form of 0.8, `{cpu, ram, net}` with numbers, means
/// `{"should": {"cpu": {"free": …}, "ram": …, "net": {"up": …}}}`. Resources of later versions in
/// `important` are skipped (PLANUNG L8).
pub fn parse_needs(v: &Value) -> R<Needs> {
    let m = map(v, "needs")?;
    if !m.is_empty()
        && m.iter().all(|(k, x)| {
            matches!(*k, "cpu" | "ram" | "net") && matches!(x, Value::Int(_) | Value::Float(_))
        })
    {
        let mut should = Requirement::default();
        if let Some(c) = opt(&m, "cpu", "needs", 100)? {
            should.cpu = Some(ReqCpu {
                free: Some(c),
                ..Default::default()
            });
        }
        should.ram = opt(&m, "ram", "needs", MAX_INT)?;
        if let Some(n) = opt(&m, "net", "needs", MAX_INT)? {
            should.net = Some(ReqNet {
                up: Some(n),
                down: None,
            });
        }
        return Ok(Needs {
            should: Some(should),
            ..Default::default()
        });
    }
    let mut out = Needs::default();
    if let Some(x) = get(&m, "must") {
        out.must = Some(parse_requirement(x, "needs.must")?);
    }
    if let Some(x) = get(&m, "should") {
        out.should = Some(parse_requirement(x, "needs.should")?);
    }
    if let Some(x) = get(&m, "important") {
        let known: Vec<String> = strings(Some(x), "needs.important")?
            .into_iter()
            .filter(|r| RESOURCES.contains(&r.as_str()))
            .collect();
        if !known.is_empty() {
            out.important = Some(known);
        }
    }
    Ok(out)
}

// ---------- writing ----------

fn text(s: &str) -> Value {
    Value::Text(s.to_string())
}

fn int(n: u64) -> Value {
    Value::Int(n as i128)
}

/// `hw` as a value for `node.load.*` and `admin.config.get` (only the fields that are given).
pub fn hw_value(h: &Hw) -> Value {
    let mut m = Vec::new();
    if let Some(c) = &h.cpu {
        let mut x = Vec::new();
        if let Some(n) = c.cores {
            x.push((text("cores"), int(n)));
        }
        if let Some(n) = c.score {
            x.push((text("score"), int(n)));
        }
        m.push((text("cpu"), Value::Map(x)));
    }
    if let Some(n) = h.ram {
        m.push((text("ram"), int(n)));
    }
    if let Some(g) = &h.gpu {
        let list = g
            .iter()
            .map(|g| {
                Value::Map(vec![
                    (text("vram"), int(g.vram)),
                    (text("score"), int(g.score)),
                    (
                        text("api"),
                        Value::Array(g.api.iter().map(|a| text(a)).collect()),
                    ),
                ])
            })
            .collect();
        m.push((text("gpu"), Value::Array(list)));
    }
    if let Some(n) = &h.net {
        m.push((
            text("net"),
            Value::Map(vec![(text("up"), int(n.up)), (text("down"), int(n.down))]),
        ));
    }
    Value::Map(m)
}

/// `load` as a value, with `hw` if given (13.5).
pub fn load_value(l: &Load, hw: Option<&Hw>) -> Value {
    let mut m = Vec::new();
    for (k, v) in [
        ("cpu", l.cpu),
        ("ram", l.ram),
        ("net", l.net),
        ("open", Some(l.open)),
        ("max", Some(l.max)),
        ("gpu", l.gpu),
        ("vram", l.vram),
    ] {
        if let Some(v) = v {
            m.push((text(k), int(v)));
        }
    }
    if let Some(h) = hw {
        m.push((text("hw"), hw_value(h)));
    }
    Value::Map(m)
}

/// A value as JSON (for `vectors/config.json`): only what `hw_value` produces.
pub fn value_json(v: &Value) -> serde_json::Value {
    match v {
        Value::Int(n) => serde_json::json!(*n as i64),
        Value::Text(s) => serde_json::json!(s),
        Value::Array(a) => serde_json::Value::Array(a.iter().map(value_json).collect()),
        Value::Map(m) => serde_json::Value::Object(
            m.iter()
                .filter_map(|(k, v)| match k {
                    Value::Text(k) => Some((k.clone(), value_json(v))),
                    _ => None,
                })
                .collect(),
        ),
        Value::Bool(b) => serde_json::json!(b),
        _ => serde_json::Value::Null,
    }
}

// ---------- choosing ----------

fn fresh(c: &Candidate) -> Option<&Load> {
    c.load.as_ref().filter(|_| c.load_age_ms <= LOAD_STALE_MS)
}

fn has_gpu(c: &Candidate) -> bool {
    c.hw.as_ref()
        .and_then(|h| h.gpu.as_ref())
        .is_some_and(|g| !g.is_empty())
        || fresh(c).is_some_and(|l| l.gpu.is_some())
}

fn fitting_gpus(c: &Candidate, req: Option<&ReqGpu>) -> Vec<Gpu> {
    let hw_gpus =
        c.hw.as_ref()
            .and_then(|h| h.gpu.clone())
            .unwrap_or_default();
    let known = !hw_gpus.is_empty();
    let list = if known {
        hw_gpus
    } else if fresh(c).is_some_and(|l| l.gpu.is_some()) {
        vec![Gpu {
            vram: 0,
            score: 100,
            api: vec![],
        }]
    } else {
        vec![]
    };
    list.into_iter()
        .filter(|g| match req {
            None => true,
            Some(r) => {
                r.vram.is_none_or(|v| known && g.vram >= v)
                    && r.score.is_none_or(|s| known && g.score >= s)
                    && r.api
                        .as_ref()
                        .is_none_or(|a| known && a.iter().any(|x| g.api.contains(x)))
            }
        })
        .collect()
}

/// Does the provider meet a requirement? Unknown equipment counts as not met, unknown free values
/// as met (13.5, PLANUNG L3). Keys of a later version count as not met when `strict` (under
/// `must`), else they are skipped (`should`, L8).
pub fn meets(c: &Candidate, req: Option<&Requirement>, strict: bool) -> bool {
    let Some(req) = req else { return true };
    if strict && !req.unknown.is_empty() {
        return false;
    }
    if !has_groups(c, Some(req)) {
        return false;
    }
    let load = fresh(c);
    let hw_cpu = c.hw.as_ref().and_then(|h| h.cpu.as_ref());
    if let Some(cpu) = &req.cpu {
        if let Some(n) = cpu.cores
            && !hw_cpu.and_then(|x| x.cores).is_some_and(|x| x >= n)
        {
            return false;
        }
        if let Some(n) = cpu.score
            && !hw_cpu.and_then(|x| x.score).is_some_and(|x| x >= n)
        {
            return false;
        }
        if let (Some(n), Some(free)) = (cpu.free, load.and_then(|l| l.cpu))
            && free < n
        {
            return false;
        }
    }
    if let (Some(n), Some(free)) = (req.ram, load.and_then(|l| l.ram))
        && free < n
    {
        return false;
    }
    if let Some(gpu) = &req.gpu {
        if !has_gpu(c) || fitting_gpus(c, Some(gpu)).is_empty() {
            return false;
        }
        if let (Some(n), Some(free)) = (gpu.free, load.and_then(|l| l.gpu))
            && free < n
        {
            return false;
        }
    }
    if let Some(net) = &req.net {
        if let (Some(n), Some(free)) = (net.up, load.and_then(|l| l.net))
            && free < n
        {
            return false;
        }
        if let Some(n) = net.down
            && !c
                .hw
                .as_ref()
                .and_then(|h| h.net.as_ref())
                .is_some_and(|x| x.down >= n)
        {
            return false;
        }
    }
    true
}

fn asked(needs: &Needs, pick: impl Fn(&Requirement) -> Option<u64>) -> Option<f64> {
    [needs.must.as_ref(), needs.should.as_ref()]
        .into_iter()
        .flatten()
        .filter_map(&pick)
        .filter(|x| *x > 0)
        .map(|x| x as f64)
        .reduce(f64::max)
}

/// `power(r)` of 13.5; unknown values count as 50 % (CPU, GPU) or 0.5 (RAM, net; PLANUNG L2).
pub fn power(r: &str, c: &Candidate, needs: &Needs) -> f64 {
    let load = fresh(c);
    match r {
        "cpu" => {
            let free = load.and_then(|l| l.cpu).unwrap_or(50) as f64;
            let score =
                c.hw.as_ref()
                    .and_then(|h| h.cpu.as_ref())
                    .and_then(|x| x.score)
                    .unwrap_or(100) as f64;
            free / 100.0 * (score / 100.0)
        }
        "gpu" => {
            if !has_gpu(c) {
                return 0.0;
            }
            let gpus = fitting_gpus(c, needs.must.as_ref().and_then(|m| m.gpu.as_ref()));
            let Some(score) = gpus.iter().map(|g| g.score).max() else {
                return 0.0;
            };
            load.and_then(|l| l.gpu).unwrap_or(50) as f64 / 100.0 * (score as f64 / 100.0)
        }
        "ram" => match load.and_then(|l| l.ram) {
            None => 0.5,
            Some(free) => match asked(needs, |q| q.ram) {
                Some(want) => (free as f64 / want).min(1.0),
                None => free as f64 / 8192.0,
            },
        },
        "net" => match load.and_then(|l| l.net) {
            None => 0.5,
            Some(free) => match asked(needs, |q| q.net.as_ref().and_then(|n| n.up)) {
                Some(want) => (free as f64 / want).min(1.0),
                None => free as f64 / 10240.0,
            },
        },
        _ => 0.0,
    }
}

/// The bottleneck `f` over the resources that decide (default `["cpu"]`).
pub fn bottleneck(c: &Candidate, needs: &Needs) -> f64 {
    let default = vec!["cpu".to_string()];
    let important = needs
        .important
        .as_ref()
        .filter(|i| !i.is_empty())
        .unwrap_or(&default);
    important
        .iter()
        .map(|r| power(r, c, needs))
        .fold(f64::INFINITY, f64::min)
}

/// Does the provider prove the groups of a requirement (PLANUNG GZ7)? Each inner list needs one
/// group; without proof (`groups` is `None`) never, unlike free values.
pub fn has_groups(c: &Candidate, req: Option<&Requirement>) -> bool {
    let Some(want) = req.and_then(|r| r.groups.as_ref()) else {
        return true;
    };
    let have = c.groups.as_deref().unwrap_or(&[]);
    want.iter().all(|one| one.iter().any(|g| have.contains(g)))
}

/// Leaves out providers by pause or `429`, by groups and by `must` and ranks the rest by tier,
/// `cost` and peer ID.
pub fn rank(candidates: &[Candidate], needs: &Needs) -> (Vec<Ranked>, Vec<Excluded>) {
    rank_baseline(candidates, needs, None)
}

/// [`rank`] with the default of the balancer (PLANUNG GZ10): it holds in addition to
/// `needs.must` and no `needs` can replace it.
pub fn rank_baseline(
    candidates: &[Candidate],
    needs: &Needs,
    baseline: Option<&Requirement>,
) -> (Vec<Ranked>, Vec<Excluded>) {
    let mut ranked = Vec::new();
    let mut excluded = Vec::new();
    for c in candidates {
        if c.state == "paused" || c.state == "avoid" {
            excluded.push(Excluded {
                id: c.id.clone(),
                reason: c.state.clone(),
            });
            continue;
        }
        if !has_groups(c, needs.must.as_ref()) || !has_groups(c, baseline) {
            excluded.push(Excluded {
                id: c.id.clone(),
                reason: "groups".into(),
            });
            continue;
        }
        if !meets(c, needs.must.as_ref(), true) || !meets(c, baseline, true) {
            excluded.push(Excluded {
                id: c.id.clone(),
                reason: "must".into(),
            });
            continue;
        }
        let load = fresh(c);
        let tier = if load.is_some_and(|l| l.open >= l.max) {
            2
        } else if meets(c, needs.should.as_ref(), false) {
            0
        } else {
            1
        };
        let f = bottleneck(c, needs);
        let d = match c.measured {
            Some(m) if m.count >= MEASURED_FROM => m.ms,
            _ => 50.0 / f.clamp(0.05, 8.0),
        };
        let open = c.own_open.max(load.map_or(0, |l| l.open));
        ranked.push(Ranked {
            candidate: c.clone(),
            tier,
            f,
            d,
            cost: c.rtt_ms + d * (open + 1) as f64,
        });
    }
    ranked.sort_by(|a, b| {
        a.tier
            .cmp(&b.tier)
            .then(a.cost.total_cmp(&b.cost))
            .then(a.candidate.id.cmp(&b.candidate.id))
    });
    excluded.sort_by(|a, b| a.id.cmp(&b.id));
    (ranked, excluded)
}

fn best_tier(ranked: &[Ranked]) -> Vec<&Ranked> {
    let mut best: Vec<&Ranked> = ranked.iter().filter(|r| r.tier == ranked[0].tier).collect();
    best.sort_by(|a, b| a.candidate.id.cmp(&b.candidate.id));
    best
}

/// The default choice of 13.5: among the best tier draw two, weighted by `max(0.05, f)`, with the
/// random numbers `u1` and `u2` in [0, 1), and take the one with the smaller `cost` (PLANUNG L5).
pub fn pick_two(ranked: &[Ranked], u1: f64, u2: f64) -> Option<&Ranked> {
    if ranked.is_empty() {
        return None;
    }
    let best = best_tier(ranked);
    if best.len() == 1 {
        return Some(best[0]);
    }
    fn draw(list: &[&Ranked], u: f64) -> usize {
        let sum: f64 = list.iter().map(|r| r.f.max(0.05)).sum();
        let mut at = u * sum;
        for (i, r) in list.iter().enumerate() {
            at -= r.f.max(0.05);
            if at < 0.0 {
                return i;
            }
        }
        list.len() - 1
    }
    let i = draw(&best, u1);
    let first = best[i];
    let rest: Vec<&Ranked> = best
        .iter()
        .enumerate()
        .filter(|(k, _)| *k != i)
        .map(|(_, r)| *r)
        .collect();
    let second = rest[draw(&rest, u2)];
    Some(if second.cost < first.cost {
        second
    } else {
        first
    })
}

/// Fixed by key (rendezvous hashing): the provider with the largest BLAKE2s-256(key ‖ peer ID).
pub fn by_key<'a>(ranked: &'a [Ranked], key: &str) -> Option<&'a Ranked> {
    ranked
        .iter()
        .map(|r| {
            let mut h = Blake2s256::new();
            h.update(key.as_bytes());
            h.update(&r.candidate.id);
            (h.finalize().to_vec(), r)
        })
        .fold(
            None,
            |best: Option<(Vec<u8>, &Ranked)>, (s, r)| match best {
                Some((ref b, _)) if *b >= s => best,
                _ => Some((s, r)),
            },
        )
        .map(|(_, r)| r)
}

/// Round robin over the best tier, sorted by peer ID; `turn` counts the calls so far.
pub fn round_robin(ranked: &[Ranked], turn: usize) -> Option<&Ranked> {
    if ranked.is_empty() {
        return None;
    }
    let best = best_tier(ranked);
    Some(best[turn % best.len()])
}

// ---------- failures ----------

#[derive(Clone, Debug, Default)]
struct HealthEntry {
    fails: u32,
    paused_until: Option<f64>,
    probing: bool,
    avoid_until: Option<f64>,
}

/// How the calls at each provider ended (outcomes: `ok`, `conn`, `timeout`, `429`, `404`, `500`,
/// `502`, `503`, `other`).
#[derive(Clone, Debug, Default)]
pub struct Health {
    m: HashMap<Vec<u8>, HealthEntry>,
}

impl Health {
    /// Creates an empty record: every provider starts without failures.
    pub fn new() -> Self {
        Self::default()
    }

    /// 3 failures in a row pause for 30 s, a failed test call again; `429` avoids for 5 s.
    pub fn note_outcome(&mut self, id: &[u8], outcome: &str, now_ms: f64) {
        if outcome == "421" {
            self.end_probe(id);
            return; // not run, the connection goes away: says nothing about the provider (VM11)
        }
        let e = self.m.entry(id.to_vec()).or_default();
        match outcome {
            "429" => e.avoid_until = Some(now_ms + AVOID_429_MS),
            "conn" | "timeout" | "500" | "502" | "503" => {
                e.fails += 1;
                if e.probing || e.fails >= FAILS_TO_PAUSE {
                    e.paused_until = Some(now_ms + PAUSE_MS);
                }
            }
            _ => {
                e.fails = 0;
                e.paused_until = None;
            }
        }
        e.probing = false;
    }

    /// `ok`, `paused`, `probe` (a single test call once the pause is over) or `avoid`.
    pub fn state(&self, id: &[u8], now_ms: f64) -> &'static str {
        let Some(e) = self.m.get(id) else { return "ok" };
        if let Some(until) = e.paused_until {
            return if now_ms < until || e.probing {
                "paused"
            } else {
                "probe"
            };
        }
        if e.avoid_until.is_some_and(|u| now_ms < u) {
            return "avoid";
        }
        "ok"
    }

    /// Marks that the test call of a provider is on its way.
    pub fn start_probe(&mut self, id: &[u8]) {
        if let Some(e) = self.m.get_mut(id) {
            e.probing = true;
        }
    }

    /// The test call ended without telling anything about the provider (`421`, canceled, or a
    /// NOTIFY, which has no answer): the next call is the test call. Without a running one
    /// nothing changes.
    pub fn end_probe(&mut self, id: &[u8]) {
        if let Some(e) = self.m.get_mut(id) {
            e.probing = false;
        }
    }
}

/// May a call that ended like this be repeated at another provider (13.5)? Surely not executed
/// (`conn`, `429`, `404`): yes; otherwise only when idempotent. Streams only before the first `ITEM`.
pub fn may_retry(outcome: &str, idempotent: bool, item_seen: bool) -> bool {
    if outcome == "ok" || item_seen {
        return false;
    }
    matches!(outcome, "conn" | "421" | "429" | "404") || idempotent
}

/// Updates the moving average (weight 0.2 for the new value, PLANUNG L6).
pub fn note_duration(m: Option<Measured>, ms: f64) -> Measured {
    match m {
        None => Measured { ms, count: 1 },
        Some(m) => Measured {
            ms: m.ms + EWMA_WEIGHT * (ms - m.ms),
            count: m.count + 1,
        },
    }
}
