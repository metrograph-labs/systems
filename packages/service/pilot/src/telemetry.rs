//! The spans and the metrics of each request and of each round of the loop, as OTLP over HTTP with JSON. The names, the
//! units, the buckets and the attributes are those of `telemetry` in the contract.

use crate::http::Request;
use crate::life::{lock, random, random_bits, Stop};
use crate::policy::Backoff;
use serde_json::{json, Value};
use std::collections::{BTreeMap, VecDeque};
use std::io::{self, Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const SCOPE: &str = "@mark1russell7/service";
const BOUNDS: [f64; 14] = [0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1.0, 2.5, 5.0, 7.5, 10.0];
/// The buckets of `loop.lateness`.
const LATENESS: [f64; 12] = [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0];
/// The buckets of `loop.round.duration`.
const ROUND: [f64; 15] = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0, 30.0, 60.0, 300.0, 1800.0];
/// The loop of `contract/service-process.json`. It has one lane.
const LOOP: &str = "sweep";
/// The kind INTERNAL of a span, and the kind SERVER.
const INTERNAL: u8 = 1;
const SERVER: u8 = 2;
/// The statuses that ask for the same records again. A receiver that gives another error refuses them each time.
const AGAIN: [u16; 4] = [429, 502, 503, 504];
/// The spans that wait for an export. A new span then drops the oldest one, thus a receiver that is down costs no more memory.
const WAITING: usize = 2048;
const PERIOD: Duration = Duration::from_secs(5);
/// The longest time of one export, with its two requests. The last export can wait for one that runs, and the two are
/// below the cap of the phase `flush the output`.
const EXPORT: Duration = Duration::from_millis(400);
/// The longest answer of a receiver that the program reads.
const ANSWER_BYTES: usize = 64 * 1024;

/// The methods of the semantic conventions. A metric gives `_OTHER` for each other method, thus a client cannot add points.
static METHODS: [&str; 10] = ["CONNECT", "DELETE", "GET", "HEAD", "OPTIONS", "PATCH", "POST", "PUT", "TRACE", "QUERY"];

struct Histogram {
    bounds: &'static [f64],
    count: u64,
    sum: f64,
    buckets: Vec<u64>,
}

impl Histogram {
    fn new(bounds: &'static [f64]) -> Self {
        Self { bounds, count: 0, sum: 0.0, buckets: vec![0; bounds.len() + 1] }
    }

    fn record(&mut self, seconds: f64) {
        self.count += 1;
        self.sum += seconds;
        // a bucket holds the values up to its bound, and the bound too
        self.buckets[self.bounds.iter().position(|bound| seconds <= *bound).unwrap_or(self.bounds.len())] += 1;
    }

    fn point(&self, attributes: &[Value], start: &str, now: &str) -> Value {
        let buckets: Vec<String> = self.buckets.iter().map(u64::to_string).collect();
        json!({
            "attributes": attributes,
            "startTimeUnixNano": start,
            "timeUnixNano": now,
            "count": self.count.to_string(),
            "sum": self.sum,
            "bucketCounts": buckets,
            "explicitBounds": self.bounds,
        })
    }
}

/// The metrics of the loop.
struct Rounds {
    started: u64,
    timed_out: u64,
    in_flight: i64,
    lateness: Histogram,
    /// The duration of the rounds that passed, and of the rounds past their timeout.
    passed: Histogram,
    late: Histogram,
}

/// A round of the loop that ended.
pub struct Round {
    pub number: u64,
    pub began: SystemTime,
    pub took: Duration,
    pub timed_out: bool,
}

/// The attributes of a point: the method, the status, the version and the route.
type Key = (&'static str, u16, &'static str, Option<&'static str>);

struct Records {
    spans: VecDeque<Value>,
    /// The spans that no receiver got, after the last report of their count.
    dropped: usize,
    points: BTreeMap<Key, Histogram>,
    rounds: Rounds,
    /// The link to the span of the startup, which is the cause of the loop.
    cause: Option<Value>,
    /// True when a metric changed after the last export.
    changed: bool,
}

impl Records {
    fn keep(&mut self, span: Value) {
        self.spans.push_back(span);
        self.bound();
    }

    /// Puts the spans of a failed export before the newer ones.
    fn give_back(&mut self, older: VecDeque<Value>) {
        let newer = std::mem::replace(&mut self.spans, older);
        self.spans.extend(newer);
        self.bound();
    }

    /// Drops the oldest spans above the bound.
    fn bound(&mut self) {
        let over = self.spans.len().saturating_sub(WAITING);
        self.spans.drain(..over);
        self.dropped += over;
    }
}

/// An export that failed. `again` is true when the same records can go in a later export.
struct Failure {
    again: bool,
    text: String,
}

impl From<io::Error> for Failure {
    fn from(error: io::Error) -> Self {
        Self { again: true, text: error.to_string() }
    }
}

pub struct Telemetry {
    host: String,
    base: String,
    start: String,
    records: Mutex<Records>,
    /// One export runs at a time.
    exports: Mutex<()>,
    /// The fault of a broken copy: it sends the refused spans again.
    resends: bool,
}

fn nanos(at: SystemTime) -> String {
    at.duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos().to_string()
}

/// The value of `http.request.method` of a metric.
fn method_of(method: &str) -> &'static str {
    METHODS.iter().copied().find(|known| *known == method).unwrap_or("_OTHER")
}

fn text(key: &str, value: &str) -> Value {
    json!({ "key": key, "value": { "stringValue": value } })
}

fn number(key: &str, value: u64) -> Value {
    json!({ "key": key, "value": { "intValue": value.to_string() } })
}

/// A span that is the root of a new trace.
fn root(name: &str, kind: u8, began: SystemTime, took: Duration, attributes: &[Value], failed: bool) -> Value {
    json!({
        "traceId": format!("{:016x}{:016x}", random_bits(), random_bits()),
        "spanId": format!("{:016x}", random_bits()),
        "name": name,
        "kind": kind,
        "startTimeUnixNano": nanos(began),
        "endTimeUnixNano": nanos(began + took),
        "attributes": attributes,
        "status": { "code": if failed { 2 } else { 0 } },
    })
}

/// The trace and the parent of a header `traceparent`, and true when the caller samples the trace.
fn parent(header: &str) -> Option<(String, String, bool)> {
    let parts: Vec<&str> = header.trim().split('-').collect();
    let hex = |part: &str, length: usize| {
        part.len() == length && part.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    };
    let whole = parts.len() == 4 || (parts.len() > 4 && parts[0] != "00");
    if !whole || !hex(parts[0], 2) || parts[0] == "ff" || !hex(parts[1], 32) || !hex(parts[2], 16) || !hex(parts[3], 2) {
        return None;
    }
    if parts[1].bytes().all(|byte| byte == b'0') || parts[2].bytes().all(|byte| byte == b'0') {
        return None;
    }
    let flags = u8::from_str_radix(parts[3], 16).ok()?;
    Some((parts[1].to_string(), parts[2].to_string(), flags & 1 == 1))
}

impl Telemetry {
    /// Reads the variables of the exporter. It gives None without an endpoint, and refuses a protocol that it cannot send.
    pub fn from_env() -> Result<Option<Self>, String> {
        let Some(url) = std::env::var("OTEL_EXPORTER_OTLP_ENDPOINT").ok().filter(|url| !url.is_empty()) else { return Ok(None) };
        match std::env::var("OTEL_EXPORTER_OTLP_PROTOCOL").as_deref() {
            Ok("http/json") | Err(_) => {}
            Ok(other) => return Err(format!("the protocol {other} is not http/json")),
        }
        let rest = url.strip_prefix("http://").ok_or_else(|| format!("the endpoint {url} is not an http URL"))?;
        let (host, base) = match rest.find('/') {
            Some(at) => (&rest[..at], rest[at..].trim_end_matches('/')),
            None => (rest, ""),
        };
        let has_port = host.rsplit(':').next().is_some_and(|port| port != host && port.parse::<u16>().is_ok());
        Ok(Some(Self {
            host: if has_port { host.to_string() } else { format!("{host}:80") },
            base: base.to_string(),
            start: nanos(SystemTime::now()),
            records: Mutex::new(Records {
                spans: VecDeque::new(),
                dropped: 0,
                points: BTreeMap::new(),
                rounds: Rounds {
                    started: 0,
                    timed_out: 0,
                    in_flight: 0,
                    lateness: Histogram::new(&LATENESS),
                    passed: Histogram::new(&ROUND),
                    late: Histogram::new(&ROUND),
                },
                cause: None,
                changed: false,
            }),
            exports: Mutex::default(),
            resends: std::env::var("SERVICE_BREAK").is_ok_and(|fault| fault == "resend"),
        }))
    }

    /// Keeps the span of the startup. Each round of the loop has a link to it.
    pub fn service_started(&self, began: SystemTime, took: Duration, failed: bool) {
        let attributes: Vec<Value> = failed.then(|| text("error.type", "_OTHER")).into_iter().collect();
        let span = root("svc start", INTERNAL, began, took, &attributes, failed);
        let mut records = lock(&self.records);
        records.cause = Some(json!({ "traceId": span["traceId"], "spanId": span["spanId"] }));
        records.keep(span);
    }

    /// Counts a round that starts. The lateness is its start minus its planned start.
    pub fn round_started(&self, lateness: Duration) {
        let mut records = lock(&self.records);
        records.rounds.started += 1;
        records.rounds.in_flight += 1;
        records.rounds.lateness.record(lateness.as_secs_f64());
        records.changed = true;
    }

    /// Keeps the span and the metrics of a round that ended.
    pub fn round_ended(&self, round: &Round) {
        let mut attributes = vec![text("loop.name", LOOP), number("loop.lane", 0), number("loop.round", round.number)];
        if round.timed_out {
            attributes.push(text("error.type", "timeout"));
        }
        let mut span = root(&format!("{LOOP} round"), INTERNAL, round.began, round.took, &attributes, round.timed_out);
        let seconds = round.took.as_secs_f64();
        let mut records = lock(&self.records);
        records.rounds.in_flight -= 1;
        if round.timed_out {
            records.rounds.timed_out += 1;
            records.rounds.late.record(seconds);
        } else {
            records.rounds.passed.record(seconds);
        }
        records.changed = true;
        if let Some(cause) = &records.cause {
            span["links"] = json!([cause]);
        }
        records.keep(span);
    }

    /// Keeps the span and the duration of a request that ended.
    pub fn record(&self, request: &Request, route: Option<&'static str>, status: u16, began: SystemTime, took: Duration) {
        let seconds = took.as_secs_f64();
        let called = request.header("traceparent").and_then(parent);
        let sampled = called.as_ref().map_or(true, |(_, _, sampled)| *sampled);
        let mut records = lock(&self.records);
        let key = (method_of(&request.method), status, request.version, route);
        records.points.entry(key).or_insert_with(|| Histogram::new(&BOUNDS)).record(seconds);
        records.changed = true;
        if !sampled {
            return;
        }
        let mut attributes = vec![
            text("http.request.method", &request.method),
            text("url.path", &request.path),
            text("url.scheme", "http"),
            text("network.protocol.version", request.version),
            number("http.response.status_code", status.into()),
        ];
        if status >= 500 {
            attributes.push(text("error.type", &status.to_string()));
        }
        let name = match route {
            Some(route) => {
                // the route of the contract has its method, and the attribute http.route has the path only
                attributes.push(text("http.route", path_of(route)));
                route.to_string()
            }
            None => request.method.clone(),
        };
        let mut span = root(&name, SERVER, began, took, &attributes, status >= 500);
        if let Some((trace, caller, _)) = called {
            span["traceId"] = json!(trace);
            span["parentSpanId"] = json!(caller);
        }
        records.keep(span);
    }

    fn metrics(&self, records: &Records) -> Vec<Value> {
        let now = nanos(SystemTime::now());
        let points: Vec<Value> = records
            .points
            .iter()
            .map(|((method, status, version, route), point)| {
                let mut attributes = vec![
                    text("http.request.method", method),
                    number("http.response.status_code", u64::from(*status)),
                    text("url.scheme", "http"),
                    text("network.protocol.version", version),
                ];
                if let Some(route) = route {
                    attributes.push(text("http.route", path_of(route)));
                }
                if *status >= 500 {
                    attributes.push(text("error.type", &status.to_string()));
                }
                point.point(&attributes, &self.start, &now)
            })
            .collect();
        // the temporality 2 is cumulative: each point counts from the start of the process
        let histogram = |name: &str, points: Vec<Value>| {
            json!({ "name": name, "unit": "s", "histogram": { "aggregationTemporality": 2, "dataPoints": points } })
        };
        let sum = |name: &str, only_grows: bool, attributes: &[Value], value: i64| {
            let point = json!({ "attributes": attributes, "startTimeUnixNano": self.start, "timeUnixNano": now, "asInt": value.to_string() });
            json!({ "name": name, "unit": "{round}", "sum": { "aggregationTemporality": 2, "isMonotonic": only_grows, "dataPoints": [point] } })
        };
        let mut metrics = Vec::new();
        if !points.is_empty() {
            metrics.push(histogram("http.server.request.duration", points));
        }
        let rounds = &records.rounds;
        if rounds.started == 0 {
            return metrics;
        }
        let on = vec![text("loop.name", LOOP), number("loop.lane", 0)];
        let failed = [on.clone(), vec![text("error.type", "timeout")]].concat();
        metrics.push(sum("loop.rounds", true, &on, i64::try_from(rounds.started).unwrap_or(i64::MAX)));
        metrics.push(sum("loop.inflight", false, &on, rounds.in_flight));
        metrics.push(histogram("loop.lateness", vec![rounds.lateness.point(&on, &self.start, &now)]));
        let mut durations = Vec::new();
        // a series starts with its first value
        if rounds.passed.count > 0 {
            durations.push(rounds.passed.point(&on, &self.start, &now));
        }
        if rounds.timed_out > 0 {
            metrics.push(sum("loop.failures", true, &failed, i64::try_from(rounds.timed_out).unwrap_or(i64::MAX)));
            durations.push(rounds.late.point(&failed, &self.start, &now));
        }
        if !durations.is_empty() {
            metrics.push(histogram("loop.round.duration", durations));
        }
        metrics
    }

    /// Sends the spans that wait and the points that changed. After a failure that can end, the spans wait for the next export.
    /// A receiver that refuses them refuses them each time, thus they go: they must not hold the later spans back. The error
    /// has the count of the spans that no receiver got.
    pub fn export(&self) -> Result<(), String> {
        let _one = lock(&self.exports);
        let until = Instant::now() + EXPORT;
        let (spans, metrics) = {
            let mut records = lock(&self.records);
            if !records.changed && records.spans.is_empty() {
                return Ok(());
            }
            records.changed = false;
            (std::mem::take(&mut records.spans), self.metrics(&records))
        };
        let resource = json!({ "attributes": [text("service.name", "svc")] });
        let scope = json!({ "name": SCOPE });
        let mut errors: Vec<String> = Vec::new();
        if !spans.is_empty() {
            let body = json!({ "resourceSpans": [{ "resource": resource, "scopeSpans": [{ "scope": scope, "spans": spans }] }] });
            if let Err(failure) = self.post("/v1/traces", &body.to_string(), until) {
                let mut records = lock(&self.records);
                if failure.again {
                    records.give_back(spans);
                } else {
                    records.dropped += spans.len();
                }
                errors.push(format!("the spans: {}", failure.text));
            }
        }
        if !metrics.is_empty() {
            let body = json!({ "resourceMetrics": [{ "resource": resource, "scopeMetrics": [{ "scope": scope, "metrics": metrics }] }] });
            if let Err(failure) = self.post("/v1/metrics", &body.to_string(), until) {
                // each export has the whole count, thus a refused one loses nothing when a later one goes
                lock(&self.records).changed |= failure.again;
                errors.push(format!("the metrics: {}", failure.text));
            }
        }
        let dropped = std::mem::take(&mut lock(&self.records).dropped);
        if dropped > 0 {
            errors.push(format!("{dropped} spans are lost"));
        }
        if errors.is_empty() {
            Ok(())
        } else {
            Err(errors.join(", "))
        }
    }

    /// Sends one request, and reads the status of its answer. Each step ends at `until`.
    fn post(&self, path: &str, body: &str, until: Instant) -> Result<(), Failure> {
        let address = self.host.to_socket_addrs()?.next().ok_or_else(|| io::Error::other("the endpoint has no address"))?;
        let mut stream = TcpStream::connect_timeout(&address, left(until)?)?;
        let head = format!(
            "POST {}{path} HTTP/1.1\r\nhost: {}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
            self.base,
            self.host,
            body.len(),
        );
        let request = [head.as_bytes(), body.as_bytes()].concat();
        let mut sent = 0;
        while sent < request.len() {
            stream.set_write_timeout(Some(left(until)?))?;
            match stream.write(&request[sent..])? {
                0 => return Err(io::Error::from(io::ErrorKind::WriteZero).into()),
                count => sent += count,
            }
        }
        // the request asks for a close, thus the answer ends with the connection. To read all of it ends the connection with no reset
        let mut answer: Vec<u8> = Vec::new();
        let mut part = [0u8; 4096];
        while answer.len() < ANSWER_BYTES {
            let read = left(until).and_then(|left| {
                stream.set_read_timeout(Some(left))?;
                stream.read(&mut part)
            });
            match read {
                Ok(0) => break,
                Ok(count) => answer.extend_from_slice(&part[..count]),
                // the status is here, and only the end of the connection is late
                Err(_) if answer.contains(&b'\n') => break,
                Err(error) => return Err(error.into()),
            }
        }
        let first = String::from_utf8_lossy(&answer).lines().next().unwrap_or_default().to_string();
        let status = first.split_whitespace().nth(1).and_then(|status| status.parse::<u16>().ok());
        match status {
            Some(200..=299) => Ok(()),
            // a connection that ended with no status says nothing about the records
            _ => Err(Failure { again: self.resends || status.map_or(true, |status| AGAIN.contains(&status)), text: format!("the receiver answered {first}") }),
        }
    }

    /// Exports at each period until the stop. After a failure, the delay grows by the backoff of the contract.
    pub fn export_loop(&self, stop: &Stop) {
        let Ok(backoff) = Backoff::read(&json!({ "base": 5000, "cap": 60000, "jitter": { "kind": "subtract", "fraction": 0.5 } })) else {
            return;
        };
        let mut failures = 0;
        loop {
            let wait = if failures == 0 { PERIOD } else { Duration::from_secs_f64(backoff.delay(failures, random()) / 1000.0) };
            if stop.sleep_until(Instant::now() + wait) {
                return;
            }
            failures = match self.export() {
                Ok(()) => 0,
                Err(error) => {
                    eprintln!("svc: an export failed: {error}");
                    failures + 1
                }
            };
        }
    }
}

/// The time up to a deadline. After the deadline it is an error, because a socket refuses a time-out of zero.
fn left(until: Instant) -> io::Result<Duration> {
    let left = until.saturating_duration_since(Instant::now());
    if left.is_zero() {
        return Err(io::Error::from(io::ErrorKind::TimedOut));
    }
    Ok(left)
}

/// The path of a route, for example `/things` of `GET /things`.
fn path_of(route: &str) -> &str {
    route.split_once(' ').map_or(route, |(_, path)| path)
}
