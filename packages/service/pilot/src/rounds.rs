//! The loop `sweep` of `contract/service-process.json`: one lane, from the end of a round to the start of the next one.
//! A round has a timeout, and a round past its timeout gets the backoff of the contract.

use crate::life::{random, Stop};
use crate::policy::Backoff;
use crate::telemetry::{Round, Telemetry};
use serde_json::json;
use std::thread;
use std::time::{Duration, Instant, SystemTime};

const SLEEP: Duration = Duration::from_millis(50);
pub const TIMEOUT: Duration = Duration::from_millis(100);
/// The work of the slow round. It is more than its timeout permits.
const SLOW: Duration = Duration::from_secs(1);
const SLOW_ROUND: u64 = 2;

/// Does the work of one round. It gives false at the deadline, as a call with a socket time-out does.
fn work(round: u64, deadline: Instant) -> bool {
    if round != SLOW_ROUND {
        return true;
    }
    let end = Instant::now() + SLOW;
    thread::sleep(end.min(deadline).saturating_duration_since(Instant::now()));
    end <= deadline
}

/// Runs the rounds until the stop. A round in flight at the stop ends first.
pub fn run(telemetry: &Telemetry, stop: &Stop, timeout: Duration, started: impl Fn(u64)) {
    let policy = json!({ "base": 100, "factor": 2, "cap": 1000, "jitter": { "kind": "add", "amount": 100 } });
    let backoff = match Backoff::read(&policy) {
        Ok(backoff) => backoff,
        Err(error) => {
            eprintln!("svc: the loop does not start: {error}");
            return;
        }
    };
    let mut planned = Instant::now();
    let mut failures = 0;
    for number in 1.. {
        if stop.sleep_until(planned) {
            return;
        }
        let (start, began) = (Instant::now(), SystemTime::now());
        telemetry.round_started(start.saturating_duration_since(planned));
        started(number);
        let passed = work(number, start + timeout);
        telemetry.round_ended(&Round { number, began, took: start.elapsed(), timed_out: !passed });
        let wait = if passed {
            failures = 0;
            SLEEP
        } else {
            failures += 1;
            Duration::from_secs_f64(backoff.delay(failures, random()) / 1000.0)
        };
        planned = Instant::now() + wait;
    }
}
