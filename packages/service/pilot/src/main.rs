//! service-pilot
//! service-pilot vectors
//!
//! The reference service of `contract/service-contract.json` in Rust. It keeps the rules of
//! `contract/service-process.json`, thus the suite `test/contract/process-suite.ts` starts it as it starts the
//! Node.js program. With `vectors`, it answers the vectors of the contract and starts no service.
//!
//! The variable `SERVICE_BREAK` names a fault of a broken copy. The suite must find a difference for each fault.

mod health;
mod http;
mod life;
mod policy;
mod rounds;
mod telemetry;

use health::{Answer, Controller, Dependency, Health};
use http::{Request, Response, Server};
use life::{Requests, Stop};
use serde_json::{json, Value};
use std::io::{self, Write};
use std::process::exit;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};
use std::thread;
use std::time::{Duration, Instant, SystemTime};
use telemetry::Telemetry;

/// The signals that stop the service, with their names in the declaration.
static SIGNALS: [(i32, &str); 3] = [(libc::SIGINT, "SIGINT"), (libc::SIGTERM, "SIGTERM"), (libc::SIGQUIT, "SIGQUIT")];
/// An idle connection closes after this time.
const IDLE: Duration = Duration::from_secs(5);
const SECOND: Duration = Duration::from_secs(1);
const DRAIN: Duration = Duration::from_secs(4);
/// The work in flight gets its cooperative abort this time before the cut, in seconds.
const COOPERATIVE_WINDOW_S: f64 = 1.0;

static CONTROLLERS: [Controller; 2] = [Controller { name: "api", requires: "db" }, Controller { name: "stats", requires: "cache" }];

/// This value tells if a client can send a cut request again.
enum Idempotent {
    Yes,
    No,
    /// Yes, for this time after the start of the request: the service keeps its key for that time.
    Within(Duration),
}

static ROUTES: [(&str, Idempotent); 4] = [
    ("GET /things", Idempotent::Yes),
    ("POST /things", Idempotent::No),
    ("POST /charges", Idempotent::Within(SECOND)),
    ("GET /stats", Idempotent::Yes),
];

/// Writes one line of the output. The lock of stdout keeps each line whole.
fn line(value: &Value) {
    let mut out = io::stdout().lock();
    // the reader of the output can go: the service continues
    let _ = writeln!(out, "{value}").and_then(|()| out.flush());
}

fn broken(fault: &str) -> bool {
    std::env::var("SERVICE_BREAK").is_ok_and(|given| given == fault)
}

fn port_of(name: &str) -> Result<u16, String> {
    match std::env::var(name) {
        Err(_) => Ok(0),
        Ok(text) => text.parse().map_err(|_| format!("{name} is not a port: {text}")),
    }
}

/// Answers a request of the transport `http`, and keeps its telemetry.
fn answer(request: &Request, requests: &Arc<Requests>, telemetry: Option<&Telemetry>, cut_gives_503: bool) -> Response {
    let (start, began) = (Instant::now(), SystemTime::now());
    let called = format!("{} {}", request.method, request.path);
    let found = ROUTES.iter().find(|(route, _)| *route == called);
    let response = match (requests.enter(), found) {
        (None, _) => Response::json(503, json!({ "error": "the service takes no request" }).to_string()),
        (Some(ticket), None) => Response { ticket: Some(ticket), ..Response::json(404, json!({ "error": "no such route" }).to_string()) },
        (Some(ticket), Some((_, idempotent))) if request.header("x-hold").is_some() => {
            ticket.wait_for_cut();
            let again = match idempotent {
                Idempotent::Yes => true,
                Idempotent::No => cut_gives_503,
                Idempotent::Within(window) => start.elapsed() < *window,
            };
            let body = json!({ "error": "the shutdown cut the request" }).to_string();
            Response { ticket: Some(ticket), ..Response::json(if again { 503 } else { 500 }, body) }
        }
        (Some(ticket), Some((route, _))) => Response { ticket: Some(ticket), ..Response::json(200, json!({ "route": route }).to_string()) },
    };
    if let Some(telemetry) = telemetry {
        telemetry.record(request, found.map(|(route, _)| *route), response.status, began, start.elapsed());
    }
    response
}

/// Blocks the signals of the service in this thread and in each later thread. Thus only `signals` gets them.
fn block_signals() -> libc::sigset_t {
    // SAFETY: the set is plain memory that sigemptyset writes first, and each pointer is of a local value
    unsafe {
        let mut set: libc::sigset_t = std::mem::zeroed();
        libc::sigemptyset(&mut set);
        for (signal, _) in SIGNALS {
            libc::sigaddset(&mut set, signal);
        }
        libc::pthread_sigmask(libc::SIG_BLOCK, &set, std::ptr::null_mut());
        set
    }
}

/// Gives the first signal to the service. A later signal has no effect, or it ends the process at once.
fn signals(set: libc::sigset_t, first: mpsc::Sender<&'static str>, repeat_exits: bool) {
    let mut seen = false;
    loop {
        let mut signal = 0;
        // SAFETY: the set is from block_signals, and the two pointers are of local values
        if unsafe { libc::sigwait(&set, &mut signal) } != 0 {
            continue;
        }
        let Some((_, name)) = SIGNALS.iter().find(|(number, _)| *number == signal) else { continue };
        if !seen {
            seen = true;
            let _ = first.send(*name);
        } else if repeat_exits {
            exit(1);
        }
    }
}

/// Runs one phase of the shutdown on a thread of its own, up to its cap. It gives false for work that failed or
/// did not end in its cap.
fn phase(name: &str, cap: Duration, work: impl FnOnce() -> bool + Send + 'static) -> bool {
    line(&json!({ "phase": name }));
    let (ended, end) = mpsc::channel();
    let started = thread::Builder::new().name("phase".into()).spawn(move || {
        let _ = ended.send(work());
    });
    // a panic of the work drops its sender, thus the wait ends with an error
    started.is_ok() && end.recv_timeout(cap).unwrap_or(false)
}

/// Runs the service for its whole life, and gives its exit code.
fn serve() -> Result<i32, String> {
    let (starting, began) = (Instant::now(), SystemTime::now());
    let set = block_signals();
    let given: Value = match std::env::var("SERVICE_GIVEN") {
        Ok(text) => serde_json::from_str(&text).map_err(|error| format!("SERVICE_GIVEN is not JSON: {error}"))?,
        Err(_) => json!({}),
    };
    let telemetry = Telemetry::from_env()?.map(Arc::new);
    let (http_port, health_port) = (port_of("PORT")?, port_of("HEALTH_PORT")?);

    let (first, trigger) = mpsc::channel();
    let repeat_exits = given["onRepeatSignal"] == "exit" && !broken("repeat");
    thread::spawn(move || signals(set, first, repeat_exits));

    let fail_after = if broken("readiness") { 1 } else { 3 };
    // a check with the longer time waits for its answer past the whole life of a test
    let check_timeout = if broken("check timeout") { health::TIMEOUT * 75 } else { health::TIMEOUT };
    let names = if broken("sequence") { ["cache", "db"] } else { ["db", "cache"] };
    let dependencies: Vec<Arc<Dependency>> = names.into_iter().map(|name| Arc::new(Dependency::new(name, fail_after, check_timeout))).collect();
    let requests = Arc::new(Requests::default());
    let health = Arc::new(Health {
        dependencies: dependencies.clone(),
        controllers: &CONTROLLERS,
        requests: Arc::clone(&requests),
        started: AtomicBool::new(false),
        draining: AtomicBool::new(false),
        since: Instant::now(),
    });
    let input = dependencies.clone();
    thread::spawn(move || {
        for text in io::stdin().lines().map_while(Result::ok) {
            let Ok(change) = serde_json::from_str::<Value>(&text) else { continue };
            let Some(dependency) = input.iter().find(|each| change["check"] == each.name) else { continue };
            dependency.becomes(match change["becomes"].as_str() {
                Some("ok") => Answer::Ok,
                Some("timeout") => Answer::Nothing,
                _ => Answer::Error,
            });
            line(&change);
        }
    });

    // the startup: the health server, each dependency, the transport, one sweep of each check, then the gate
    let probes = Arc::clone(&health);
    let health_server = Arc::new(Server::start(health_port, IDLE, move |request| probes.probe(request)).map_err(|error| format!("the health server: {error}"))?);
    line(&json!({ "part": "listen health", "port": health_server.port }));
    let mut connected: Vec<&'static str> = Vec::new();
    let mut failure: Option<String> = None;
    for dependency in &dependencies {
        if given["connectFails"] == dependency.name {
            failure = Some(format!("{} refused the connection", dependency.name));
            break;
        }
        line(&json!({ "part": format!("connect {}", dependency.name) }));
        connected.push(dependency.name);
    }
    let mut transport: Option<Arc<Server>> = None;
    if failure.is_none() {
        let (own, records, cut_gives_503) = (Arc::clone(&requests), telemetry.clone(), broken("cut"));
        match Server::start(http_port, IDLE, move |request| answer(request, &own, records.as_deref(), cut_gives_503)) {
            Ok(server) => {
                line(&json!({ "part": "start http", "port": server.port }));
                transport = Some(Arc::new(server));
            }
            Err(error) => failure = Some(format!("the transport http: {error}")),
        }
    }
    let (polls, exports, sweeps) = (Arc::new(Stop::default()), Arc::new(Stop::default()), Arc::new(Stop::default()));
    let mut sweeper = None;
    let mut pollers = Vec::new();
    if let Some(telemetry) = telemetry.clone() {
        let stop = Arc::clone(&exports);
        thread::spawn(move || telemetry.export_loop(&stop));
    }

    let mut code = 0;
    let mut failed = false;
    if let Some(cause) = &failure {
        eprintln!("svc: the startup failed: {cause}");
        if let Some(telemetry) = &telemetry {
            telemetry.service_started(began, starting.elapsed(), !broken("start error"));
        }
        failed = true;
    } else {
        for dependency in &dependencies {
            dependency.check(&polls);
            let (own, stop) = (Arc::clone(dependency), Arc::clone(&polls));
            pollers.push(thread::spawn(move || own.poll(&stop)));
        }
        requests.open();
        health.started.store(true, Ordering::SeqCst);
        // the loop is for the telemetry only, thus a life with no receiver does not have it
        if let Some(telemetry) = telemetry.clone() {
            telemetry.service_started(began, starting.elapsed(), false);
            let (stop, timeout) = (Arc::clone(&sweeps), if broken("round timeout") { DRAIN } else { rounds::TIMEOUT });
            sweeper = Some(thread::spawn(move || rounds::run(&telemetry, &stop, timeout, |round| line(&json!({ "round": round })))));
        }
        // a signal in the startup waits here, thus the shutdown starts after the startup ends
        let signal = trigger.recv().map_err(|_| String::from("the thread of the signals ended"))?;
        if !broken("exit code") {
            code = given["exitCodes"][signal].as_i64().and_then(|code| i32::try_from(code).ok()).unwrap_or(0);
        }
    }

    // the shutdown: each phase runs in its sequence, also when a part did not start
    health.draining.store(true, Ordering::SeqCst);
    line(&json!({ "phase": "fail readiness" }));
    // the whole cap is a hold: the callers see that the readiness failed before the intake stops
    thread::sleep(if broken("hold") { SECOND / 10 } else { SECOND });

    let (server, own) = (transport.clone(), Arc::clone(&requests));
    failed |= !phase("stop intake", SECOND, move || {
        sweeps.stop();
        if let Some(server) = server {
            line(&json!({ "part": "stop intake http" }));
            own.close();
            server.stop_accepting();
        }
        true
    });
    let (started, own) = (transport.is_some(), Arc::clone(&requests));
    // the cut is at the cap, and the answers of the cut need a short time after it
    failed |= !phase("drain", DRAIN + SECOND / 2, move || {
        if started {
            line(&json!({ "part": "drain http" }));
        }
        let drained = !started || own.drain(DRAIN, policy::cooperative_abort_at(DRAIN, COOPERATIVE_WINDOW_S, true));
        // a round in flight ends at its timeout
        sweeper.map_or(true, |rounds| rounds.join().is_ok()) && drained
    });
    let server = transport.clone();
    failed |= !phase("close transports", SECOND, move || {
        if let Some(server) = server {
            line(&json!({ "part": "close http" }));
            server.close();
        }
        true
    });
    failed |= !phase("stop the poller", SECOND, move || {
        polls.stop();
        pollers.into_iter().all(|poller| poller.join().is_ok())
    });
    failed |= !phase("tear down dependencies", SECOND, move || {
        for name in connected.iter().rev() {
            line(&json!({ "part": format!("close {name}") }));
        }
        true
    });
    failed |= !phase("close the health server", SECOND, move || {
        line(&json!({ "part": "close health" }));
        health_server.stop_accepting();
        health_server.close();
        true
    });
    if let Some(telemetry) = telemetry.filter(|_| !broken("flush")) {
        failed |= !phase("flush the output", SECOND, move || {
            exports.stop();
            if let Err(error) = telemetry.export() {
                eprintln!("svc: the last export failed: {error}");
            }
            true
        });
    }
    Ok(if code != 0 { code } else { i32::from(failed) })
}

/// Answers each vector of the input, until the input ends.
fn vectors() -> Result<i32, String> {
    let fault = std::env::var("SERVICE_BREAK").ok();
    for text in io::stdin().lines() {
        let text = text.map_err(|error| error.to_string())?;
        let given: Value = serde_json::from_str(&text).map_err(|error| format!("{text} is not JSON: {error}"))?;
        line(&policy::answer(&given, fault.as_deref())?);
    }
    Ok(0)
}

fn main() {
    let result = if std::env::args().nth(1).as_deref() == Some("vectors") { vectors() } else { serve() };
    exit(result.unwrap_or_else(|error| {
        eprintln!("svc: {error}");
        1
    }));
}
