//! The pure rules of the service contract: the backoff, the spans of a check and the cooperative
//! abort of the drain. The vectors of `contract/service-contract.json` hold each rule.

use serde_json::{json, Value};
use std::time::Duration;

/// The seconds of an amount with a unit. The value `"infinite"` gives infinity.
fn seconds(amount: &Value) -> Result<f64, String> {
    let scale = match amount["unit"].as_str() {
        Some("ms") => 0.001,
        Some("s") => 1.0,
        Some("min") => 60.0,
        Some("h") => 3600.0,
        _ => return Err(format!("the unit of {amount} is not a known unit of time")),
    };
    if amount["value"].as_str() == Some("infinite") {
        return Ok(f64::INFINITY);
    }
    Ok(number(&amount["value"])? * scale)
}

fn number(value: &Value) -> Result<f64, String> {
    value.as_f64().ok_or_else(|| format!("{value} is not a number"))
}

enum Jitter {
    None,
    Subtract(f64),
    Add(f64),
}

/// A backoff: min(base * factor^(attempt - 1), cap), with its jitter. Each time is in milliseconds.
pub struct Backoff {
    base: f64,
    factor: f64,
    cap: f64,
    jitter: Jitter,
}

impl Backoff {
    /// Reads a policy, and refuses a policy that the contract refuses.
    pub fn read(policy: &Value) -> Result<Self, String> {
        let or = |name: &str, default: f64| match &policy[name] {
            Value::Null => Ok(default),
            value => number(value),
        };
        let given = &policy["jitter"];
        let jitter = match given["kind"].as_str() {
            _ if given.is_null() => Jitter::None,
            Some("subtract") => Jitter::Subtract(number(&given["fraction"])?),
            Some("add") => Jitter::Add(number(&given["amount"])?),
            _ => return Err(format!("the jitter {given} is not known")),
        };
        let backoff = Self { base: number(&policy["base"])?, factor: or("factor", 2.0)?, cap: or("cap", f64::INFINITY)?, jitter };
        let jitter_holds = match backoff.jitter {
            Jitter::None => true,
            Jitter::Subtract(fraction) => (0.0..=1.0).contains(&fraction),
            Jitter::Add(amount) => amount >= 0.0,
        };
        if backoff.base < 0.0 || backoff.factor < 1.0 || backoff.cap < backoff.base || !jitter_holds {
            return Err(format!("the backoff {policy} is not valid"));
        }
        Ok(backoff)
    }

    /// The delay before its jitter. The first attempt is 1.
    fn plain(&self, attempt: u32) -> f64 {
        if self.base == 0.0 {
            return 0.0; // 0 * infinity is not a number
        }
        let exponent = i32::try_from(attempt.saturating_sub(1)).unwrap_or(i32::MAX);
        (self.base * self.factor.powi(exponent)).min(self.cap)
    }

    /// The delay after a failed attempt. `random` is from 0 up to 1, and 1 is not in the range.
    pub fn delay(&self, attempt: u32, random: f64) -> f64 {
        let plain = self.plain(attempt);
        match self.jitter {
            Jitter::None => plain,
            Jitter::Subtract(fraction) => plain * (1.0 - fraction * random),
            Jitter::Add(amount) => plain + amount * random,
        }
    }

    /// The lowest and the highest delay after a failed attempt.
    fn band(&self, attempt: u32) -> [f64; 2] {
        let plain = self.plain(attempt);
        match self.jitter {
            Jitter::None => [plain, plain],
            Jitter::Subtract(fraction) => [plain * (1.0 - fraction), plain],
            Jitter::Add(amount) => [plain, plain + amount],
        }
    }
}

/// N polls with jitter take from N - 1 short intervals to N long intervals.
fn debounced(polls: f64, interval: f64, jitter: f64) -> [f64; 2] {
    [(polls - 1.0) * interval * (1.0 - jitter), polls * interval * (1.0 + jitter)]
}

/// The time that a policy takes to fail, and the time that it takes to recover, in seconds.
fn spans(timing: &Value, poll: &Value, by: &str) -> Result<([f64; 2], [f64; 2]), String> {
    let jitter = number(&poll["jitter"])?;
    let longest = seconds(&poll["interval"])? * (1.0 + jitter);
    let debounce = timing["type"] == "debounce";
    let first_ends = !debounce || timing["failAfter"] == 1;
    let late = if by == "timeout" || (by == "hang" && first_ends) { seconds(&poll["timeout"])? } else { 0.0 };
    if debounce {
        let interval = seconds(&timing["interval"])?;
        let [low, high] = debounced(number(&timing["failAfter"])?, interval, jitter);
        return Ok(([low + late, high + late], debounced(number(&timing["recoverAfter"])?, interval, jitter)));
    }
    let fail = seconds(&timing["failAfter"])?;
    let recover = if timing["recoverAfter"].is_null() { 0.0 } else { seconds(&timing["recoverAfter"])? };
    Ok(([fail + late, fail + longest + late], [recover, recover + longest]))
}

/// The time in the drain at which the work in flight gets its cooperative abort: max(cap - window, floor).
pub fn cooperative_abort_at(cap: Duration, window_s: f64, half: bool) -> Duration {
    let cap_s = cap.as_secs_f64();
    let floor = if half { cap_s / 2.0 } else { 0.0 };
    Duration::from_secs_f64((cap_s - window_s).max(floor))
}

/// The answer to one vector of the contract.
pub fn answer(given: &Value, broken: Option<&str>) -> Result<Value, String> {
    match given["kind"].as_str() {
        Some("delay") => {
            let backoff = Backoff::read(&given["policy"])?;
            let attempt = given["attempt"].as_u64().and_then(|n| u32::try_from(n).ok()).ok_or("the attempt is not a count")?;
            let used = if broken == Some("backoff") { attempt + 1 } else { attempt };
            Ok(json!({ "delay": backoff.delay(used, number(&given["random"])?), "band": backoff.band(attempt) }))
        }
        Some("refuse") => Ok(json!({ "refused": Backoff::read(&given["policy"]).is_err() })),
        Some("spans") => {
            let (fail, recover) = spans(&given["timing"], &given["poll"], given["by"].as_str().unwrap_or("error"))?;
            Ok(json!({ "fail": fail, "recover": recover }))
        }
        Some("abort") => {
            let cap = Duration::from_secs_f64(number(&given["capMs"])? / 1000.0);
            let at = cooperative_abort_at(cap, seconds(&given["window"])?, given["floor"] != "none");
            Ok(json!({ "atMs": at.as_secs_f64() * 1000.0 }))
        }
        _ => Err(format!("the vector {given} is not known")),
    }
}
