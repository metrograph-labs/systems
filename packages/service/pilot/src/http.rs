//! A small HTTP/1.1 server on the threads of the standard library: one thread for each connection, with
//! keep-alive. It reads a body of a known length and drops it, because no route of the service has a use for it.

use crate::life::{lock, Ticket};
use std::collections::HashMap;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

const HEAD_BYTES: u64 = 16 * 1024;
const BODY_BYTES: u64 = 1024 * 1024;
const STACK_BYTES: usize = 256 * 1024;

pub struct Request {
    pub method: String,
    /// The path of the request, without its query.
    pub path: String,
    /// The version of HTTP, `1.1` or `1.0`.
    pub version: &'static str,
    headers: Vec<(String, String)>,
}

impl Request {
    /// The first value of a header. The name is in lower case.
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(key, _)| key == name).map(|(_, value)| value.as_str())
    }

    fn closes(&self) -> bool {
        self.version == "1.0" || self.header("connection").is_some_and(|value| value.eq_ignore_ascii_case("close"))
    }
}

pub struct Response {
    pub status: u16,
    pub content_type: &'static str,
    pub body: String,
    /// The request stays in flight until its answer is on the socket.
    pub ticket: Option<Ticket>,
}

impl Response {
    pub fn json(status: u16, body: String) -> Self {
        Self { status, content_type: "application/json", body, ticket: None }
    }
}

type Handler = dyn Fn(&Request) -> Response + Send + Sync;

struct Shared {
    handler: Box<Handler>,
    idle: Duration,
    stopped: AtomicBool,
    next: AtomicU64,
    open: Mutex<HashMap<u64, TcpStream>>,
}

/// A server that runs. `stop_accepting` and then `close` stop it.
pub struct Server {
    pub port: u16,
    shared: Arc<Shared>,
    accepts: Mutex<Option<thread::JoinHandle<()>>>,
}

impl Server {
    /// Binds a port of the loopback address, and starts to accept. The port 0 selects a free port.
    pub fn start(port: u16, idle: Duration, handler: impl Fn(&Request) -> Response + Send + Sync + 'static) -> io::Result<Self> {
        let listener = TcpListener::bind(("127.0.0.1", port))?;
        let port = listener.local_addr()?.port();
        let shared = Arc::new(Shared {
            handler: Box::new(handler),
            idle,
            stopped: AtomicBool::new(false),
            next: AtomicU64::new(0),
            open: Mutex::new(HashMap::new()),
        });
        let own = Arc::clone(&shared);
        let accepts = thread::Builder::new().name("accept".into()).spawn(move || accept(&listener, &own))?;
        Ok(Self { port, shared, accepts: Mutex::new(Some(accepts)) })
    }

    /// Closes the listener. The open connections stay, and each one closes after its next answer.
    pub fn stop_accepting(&self) {
        self.shared.stopped.store(true, Ordering::SeqCst);
        let Some(accepts) = lock(&self.accepts).take() else { return };
        // the accept blocks, thus one connection of our own wakes it
        let _ = TcpStream::connect(("127.0.0.1", self.port));
        let _ = accepts.join();
    }

    /// Closes each open connection.
    pub fn close(&self) {
        for stream in lock(&self.shared.open).values() {
            let _ = stream.shutdown(Shutdown::Both);
        }
    }
}

fn accept(listener: &TcpListener, shared: &Arc<Shared>) {
    while !shared.stopped.load(Ordering::SeqCst) {
        match listener.accept() {
            Ok((stream, _)) => connect(stream, shared),
            // for example no free file descriptor: wait, then try again
            Err(_) => thread::sleep(Duration::from_millis(10)),
        }
    }
    // a client that is in the backlog gets an answer and not a reset
    if listener.set_nonblocking(true).is_ok() {
        while let Ok((stream, _)) = listener.accept() {
            connect(stream, shared);
        }
    }
}

/// Gives a connection to a thread of its own. When the system has no more threads, the connection closes.
fn connect(stream: TcpStream, shared: &Arc<Shared>) {
    let Ok(copy) = stream.try_clone() else { return };
    let id = shared.next.fetch_add(1, Ordering::Relaxed);
    lock(&shared.open).insert(id, copy);
    let own = Arc::clone(shared);
    let started = thread::Builder::new().name("connection".into()).stack_size(STACK_BYTES).spawn(move || {
        // an error here is a client that went, or an idle connection at its limit
        let _ = serve(stream, &own);
        lock(&own.open).remove(&id);
    });
    if started.is_err() {
        lock(&shared.open).remove(&id);
    }
}

fn serve(mut stream: TcpStream, shared: &Shared) -> io::Result<()> {
    stream.set_nonblocking(false)?;
    stream.set_nodelay(true)?;
    stream.set_read_timeout(Some(shared.idle))?;
    let mut reader = BufReader::new(stream.try_clone()?);
    loop {
        let request = match read(&mut reader)? {
            Head::End => return Ok(()),
            Head::Bad(status) => {
                let refused = Response::json(status, String::from("{}"));
                return write(&mut stream, &refused, false, true);
            }
            Head::Request(request) => request,
        };
        let response = catch_unwind(AssertUnwindSafe(|| (shared.handler)(&request)))
            .unwrap_or_else(|_| Response::json(500, String::from("{}")));
        let closes = request.closes() || shared.stopped.load(Ordering::SeqCst);
        write(&mut stream, &response, request.method == "HEAD", closes)?;
        // the answer is on the socket: the request is no longer in flight
        drop(response.ticket);
        if closes {
            return Ok(());
        }
    }
}

enum Head {
    End,
    Bad(u16),
    Request(Request),
}

/// Reads one request, with its body.
fn read(reader: &mut BufReader<TcpStream>) -> io::Result<Head> {
    let mut head = Read::by_ref(reader).take(HEAD_BYTES);
    let mut first = String::new();
    if head.read_line(&mut first)? == 0 {
        return Ok(Head::End);
    }
    let mut headers = Vec::new();
    loop {
        let mut line = String::new();
        head.read_line(&mut line)?;
        if !line.ends_with('\n') {
            return Ok(Head::Bad(431));
        }
        let line = line.trim_end();
        if line.is_empty() {
            break;
        }
        let Some((name, value)) = line.split_once(':') else { return Ok(Head::Bad(400)) };
        headers.push((name.to_ascii_lowercase(), value.trim().to_string()));
    }
    let mut words = first.split_whitespace();
    let (Some(method), Some(target), Some(version)) = (words.next(), words.next(), words.next()) else {
        return Ok(Head::Bad(400));
    };
    let version = match version {
        "HTTP/1.1" => "1.1",
        "HTTP/1.0" => "1.0",
        _ => return Ok(Head::Bad(505)),
    };
    let path = target.split('?').next().unwrap_or(target).to_string();
    let request = Request { method: method.to_string(), path, version, headers };
    if request.header("transfer-encoding").is_some() {
        return Ok(Head::Bad(411));
    }
    let length = match request.header("content-length").map(str::parse::<u64>) {
        None => 0,
        Some(Ok(length)) => length,
        Some(Err(_)) => return Ok(Head::Bad(400)),
    };
    if length > BODY_BYTES {
        return Ok(Head::Bad(413));
    }
    io::copy(&mut Read::by_ref(reader).take(length), &mut io::sink())?;
    Ok(Head::Request(request))
}

fn reason(status: u16) -> &'static str {
    match status {
        200 => "OK",
        400 => "Bad Request",
        404 => "Not Found",
        405 => "Method Not Allowed",
        411 => "Length Required",
        413 => "Content Too Large",
        431 => "Request Header Fields Too Large",
        500 => "Internal Server Error",
        503 => "Service Unavailable",
        505 => "HTTP Version Not Supported",
        _ => "Unknown",
    }
}

fn write(stream: &mut TcpStream, response: &Response, head_only: bool, closes: bool) -> io::Result<()> {
    let mut text = format!(
        "HTTP/1.1 {} {}\r\ncontent-type: {}\r\ncontent-length: {}\r\nconnection: {}\r\n",
        response.status,
        reason(response.status),
        response.content_type,
        response.body.len(),
        if closes { "close" } else { "keep-alive" },
    );
    if response.status == 503 {
        text.push_str("retry-after: 1\r\n");
    }
    if response.status == 405 {
        text.push_str("allow: GET, HEAD\r\n");
    }
    text.push_str("\r\n");
    if !head_only {
        text.push_str(&response.body);
    }
    stream.write_all(text.as_bytes())
}
