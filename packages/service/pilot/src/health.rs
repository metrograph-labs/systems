//! The checks of the dependencies on a jittered loop, a latch for each check, and the probes. A probe reads the
//! latches only: it starts no check.

use crate::http::{Request, Response};
use crate::life::{lock, random, Requests, Stop};
use serde_json::{json, Map, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const INTERVAL: Duration = Duration::from_secs(1);
const JITTER: f64 = 0.2;
pub const TIMEOUT: Duration = Duration::from_millis(400);
const RECOVER_AFTER: u32 = 1;
const STARTUP: Duration = Duration::from_secs(10);

/// A readiness latch as a debounce. It starts tripped, thus the service is not ready before its first good poll.
struct Latch {
    tripped: bool,
    /// The polls in sequence that disagree with the latch.
    against: u32,
    fail_after: u32,
}

impl Latch {
    fn poll(&mut self, passed: bool) {
        if passed != self.tripped {
            self.against = 0;
            return;
        }
        self.against += 1;
        let enough = if self.tripped { RECOVER_AFTER } else { self.fail_after };
        if self.against >= enough {
            self.tripped = !self.tripped;
            self.against = 0;
        }
    }
}

/// What a dependency does with a round trip. The input of the program sets it.
#[derive(Clone, Copy)]
pub enum Answer {
    Ok,
    Error,
    /// No answer comes.
    Nothing,
}

/// A dependency with its check `round-trip`.
pub struct Dependency {
    pub name: &'static str,
    answer: Mutex<Answer>,
    latch: Mutex<Latch>,
    /// The longest time of one round trip.
    timeout: Duration,
}

impl Dependency {
    pub fn new(name: &'static str, fail_after: u32, timeout: Duration) -> Self {
        Self { name, answer: Mutex::new(Answer::Ok), latch: Mutex::new(Latch { tripped: true, against: 0, fail_after }), timeout }
    }

    pub fn becomes(&self, answer: Answer) {
        *lock(&self.answer) = answer;
    }

    /// Does one round trip. It waits for an answer up to the deadline, as a read with a socket time-out does. The stop ends the
    /// wait: it gives None, because a round trip that the shutdown ends tells nothing about the dependency.
    fn round_trip(&self, deadline: Instant, stop: &Stop) -> Option<bool> {
        // the lock must not stay for the wait, because the input sets the next answer
        let answer = *lock(&self.answer);
        match answer {
            Answer::Ok => Some(true),
            Answer::Error => Some(false),
            Answer::Nothing if stop.sleep_until(deadline) => None,
            Answer::Nothing => Some(false),
        }
    }

    /// Does one round trip in its timeout, and gives its result to the latch.
    pub fn check(&self, stop: &Stop) {
        if let Some(passed) = self.round_trip(Instant::now() + self.timeout, stop) {
            lock(&self.latch).poll(passed);
        }
    }

    /// Checks the dependency at each interval with its jitter, until the stop.
    pub fn poll(&self, stop: &Stop) {
        let mut next = Instant::now();
        loop {
            next = (next + INTERVAL.mul_f64(1.0 + JITTER * (2.0 * random() - 1.0))).max(Instant::now());
            if stop.sleep_until(next) {
                return;
            }
            self.check(stop);
        }
    }

    fn up(&self) -> bool {
        !lock(&self.latch).tripped
    }
}

/// A controller is ready when each dependency that it needs is up.
pub struct Controller {
    pub name: &'static str,
    pub requires: &'static str,
}

pub struct Health {
    pub dependencies: Vec<Arc<Dependency>>,
    pub controllers: &'static [Controller],
    pub requests: Arc<Requests>,
    pub started: AtomicBool,
    pub draining: AtomicBool,
    pub since: Instant,
}

impl Health {
    fn serves(&self) -> bool {
        self.started.load(Ordering::SeqCst) && !self.draining.load(Ordering::SeqCst)
    }

    fn up(&self, name: &str) -> bool {
        self.dependencies.iter().any(|each| each.name == name && each.up())
    }

    fn ready(&self) -> bool {
        self.serves() && self.dependencies.iter().all(|each| each.up())
    }

    fn verdict(&self) -> Value {
        let controllers: Map<String, Value> =
            self.controllers.iter().map(|each| (each.name.to_string(), json!(self.serves() && self.up(each.requires)))).collect();
        let dependencies: Map<String, Value> =
            self.dependencies.iter().map(|each| (each.name.to_string(), json!(each.up()))).collect();
        let started = self.started.load(Ordering::SeqCst);
        let (in_flight, aborted) = self.requests.now();
        json!({
            "started": started,
            "draining": self.draining.load(Ordering::SeqCst),
            "ready": self.ready(),
            "alive": true,
            "controllers": controllers,
            "dependencies": dependencies,
            "startup": { "budget": STARTUP.as_secs(), "overBudget": !started && self.since.elapsed() > STARTUP },
            "requests": { "inFlight": in_flight, "aborted": aborted },
        })
    }

    /// Answers a request for a probe.
    pub fn probe(&self, request: &Request) -> Response {
        if request.method != "GET" && request.method != "HEAD" {
            return Response::json(405, String::from("{}"));
        }
        let (probe, controller) = match request.path.strip_prefix("/readiness/") {
            Some(name) => ("readiness", Some(name)),
            None => (request.path.trim_start_matches('/'), None),
        };
        let pass = match (probe, controller) {
            ("startup", None) => self.started.load(Ordering::SeqCst),
            // no check has the gate liveness, thus a process that answers is alive
            ("liveness", None) => true,
            ("readiness", None) | ("report", None) => self.ready(),
            ("readiness", Some(name)) => match self.controllers.iter().find(|each| each.name == name) {
                Some(found) => self.serves() && self.up(found.requires),
                None => return Response::json(404, String::from("{}")),
            },
            _ => return Response::json(404, String::from("{}")),
        };
        let mut body = json!({ "status": if pass { "pass" } else { "fail" }, "service": "svc", "probe": probe });
        if let Some(name) = controller {
            body["controller"] = json!(name);
        }
        if probe == "report" {
            body["verdict"] = self.verdict();
        }
        Response {
            status: if pass || probe == "report" { 200 } else { 503 },
            content_type: "application/health+json",
            body: body.to_string(),
            ticket: None,
        }
    }
}
