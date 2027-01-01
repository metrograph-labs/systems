//! The server span and the duration of each request, as OTLP over HTTP with JSON. The names, the unit, the
//! buckets and the attributes are those of `telemetry` in the contract.

use crate::http::Request;
use crate::life::{lock, random, random_bits, Stop};
use crate::policy::Backoff;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const SCOPE: &str = "@mark1russell7/service";
const BOUNDS: [f64; 14] = [0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1.0, 2.5, 5.0, 7.5, 10.0];
/// The spans that wait for an export. A later span is dropped, thus a receiver that is down costs no more memory.
const WAITING: usize = 2048;
const PERIOD: Duration = Duration::from_secs(5);
/// The longest time of one export. It is below the cap of the phase `flush the output`.
const EXPORT: Duration = Duration::from_millis(400);

#[derive(Default)]
struct Point {
    count: u64,
    sum: f64,
    buckets: [u64; BOUNDS.len() + 1],
}

/// The attributes of a point: the method, the status, the version and the route.
type Key = (String, u16, &'static str, Option<&'static str>);

#[derive(Default)]
struct Records {
    spans: Vec<Value>,
    points: BTreeMap<Key, Point>,
    /// True when a request ended after the last export.
    changed: bool,
}

pub struct Telemetry {
    host: String,
    base: String,
    start: String,
    records: Mutex<Records>,
    /// One export runs at a time.
    exports: Mutex<()>,
}

fn nanos(at: SystemTime) -> String {
    at.duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos().to_string()
}

fn text(key: &str, value: &str) -> Value {
    json!({ "key": key, "value": { "stringValue": value } })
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
            records: Mutex::default(),
            exports: Mutex::default(),
        }))
    }

    /// Keeps the span and the duration of a request that ended.
    pub fn record(&self, request: &Request, route: Option<&'static str>, status: u16, began: SystemTime, took: Duration) {
        let seconds = took.as_secs_f64();
        let called = request.header("traceparent").and_then(parent);
        let sampled = called.as_ref().map_or(true, |(_, _, sampled)| *sampled);
        let mut records = lock(&self.records);
        let point = records.points.entry((request.method.clone(), status, request.version, route)).or_default();
        point.count += 1;
        point.sum += seconds;
        // a bucket holds the values up to its bound, and the bound too
        point.buckets[BOUNDS.iter().position(|bound| seconds <= *bound).unwrap_or(BOUNDS.len())] += 1;
        records.changed = true;
        if !sampled || records.spans.len() >= WAITING {
            return;
        }
        let mut attributes = vec![
            text("http.request.method", &request.method),
            text("url.path", &request.path),
            text("url.scheme", "http"),
            text("network.protocol.version", request.version),
            json!({ "key": "http.response.status_code", "value": { "intValue": status.to_string() } }),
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
        let mut span = json!({
            "traceId": format!("{:016x}{:016x}", random_bits(), random_bits()),
            "spanId": format!("{:016x}", random_bits()),
            "name": name,
            "kind": 2,
            "startTimeUnixNano": nanos(began),
            "endTimeUnixNano": nanos(began + took),
            "attributes": attributes,
            "status": { "code": if status >= 500 { 2 } else { 0 } },
        });
        if let Some((trace, caller, _)) = called {
            span["traceId"] = json!(trace);
            span["parentSpanId"] = json!(caller);
        }
        records.spans.push(span);
    }

    fn metrics(&self, points: &BTreeMap<Key, Point>) -> Value {
        let now = nanos(SystemTime::now());
        let points: Vec<Value> = points
            .iter()
            .map(|((method, status, version, route), point)| {
                let mut attributes = vec![
                    text("http.request.method", method),
                    json!({ "key": "http.response.status_code", "value": { "intValue": status.to_string() } }),
                    text("url.scheme", "http"),
                    text("network.protocol.version", version),
                ];
                if let Some(route) = route {
                    attributes.push(text("http.route", path_of(route)));
                }
                if *status >= 500 {
                    attributes.push(text("error.type", &status.to_string()));
                }
                let buckets: Vec<String> = point.buckets.iter().map(u64::to_string).collect();
                json!({
                    "attributes": attributes,
                    "startTimeUnixNano": self.start,
                    "timeUnixNano": now,
                    "count": point.count.to_string(),
                    "sum": point.sum,
                    "bucketCounts": buckets,
                    "explicitBounds": BOUNDS,
                })
            })
            .collect();
        // the temporality 2 is cumulative: each point counts from the start of the process
        json!([{
            "name": "http.server.request.duration",
            "unit": "s",
            "histogram": { "aggregationTemporality": 2, "dataPoints": points },
        }])
    }

    /// Sends the spans that wait and the points that changed. After a failure, the spans wait for the next export.
    pub fn export(&self) -> io::Result<()> {
        let _one = lock(&self.exports);
        let (spans, metrics) = {
            let mut records = lock(&self.records);
            if !records.changed && records.spans.is_empty() {
                return Ok(());
            }
            records.changed = false;
            (std::mem::take(&mut records.spans), self.metrics(&records.points))
        };
        let resource = json!({ "attributes": [text("service.name", "svc")] });
        let scope = json!({ "name": SCOPE });
        let mut result = Ok(());
        if !spans.is_empty() {
            let body = json!({ "resourceSpans": [{ "resource": resource, "scopeSpans": [{ "scope": scope, "spans": spans }] }] });
            result = self.post("/v1/traces", &body.to_string());
            if result.is_err() {
                let mut records = lock(&self.records);
                let newer = std::mem::replace(&mut records.spans, spans);
                records.spans.extend(newer);
                records.spans.truncate(WAITING);
            }
        }
        let body = json!({ "resourceMetrics": [{ "resource": resource, "scopeMetrics": [{ "scope": scope, "metrics": metrics }] }] });
        let sent = self.post("/v1/metrics", &body.to_string());
        if sent.is_err() {
            lock(&self.records).changed = true;
        }
        result.and(sent)
    }

    fn post(&self, path: &str, body: &str) -> io::Result<()> {
        let address = self.host.to_socket_addrs()?.next().ok_or_else(|| io::Error::other("the endpoint has no address"))?;
        let mut stream = TcpStream::connect_timeout(&address, EXPORT)?;
        stream.set_read_timeout(Some(EXPORT))?;
        stream.set_write_timeout(Some(EXPORT))?;
        let head = format!(
            "POST {}{path} HTTP/1.1\r\nhost: {}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
            self.base,
            self.host,
            body.len(),
        );
        stream.write_all(head.as_bytes())?;
        stream.write_all(body.as_bytes())?;
        let mut reader = BufReader::new(stream);
        let mut first = String::new();
        reader.read_line(&mut first)?;
        // the rest of the answer has no use. To read it ends the connection with no reset
        let _ = io::copy(&mut reader.take(64 * 1024), &mut io::sink());
        match first.split_whitespace().nth(1) {
            Some(status) if status.starts_with('2') => Ok(()),
            _ => Err(io::Error::other(format!("the receiver answered {}", first.trim()))),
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
            failures = if self.export().is_ok() { 0 } else { failures + 1 };
        }
    }
}

/// The path of a route, for example `/things` of `GET /things`.
fn path_of(route: &str) -> &str {
    route.split_once(' ').map_or(route, |(_, path)| path)
}
