//! The states that the threads of the service share: the requests in flight, and a stop that a loop hears
//! in its sleep.

use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

/// A lock that a panic of another thread does not break. Each state below is whole after each of its writes.
pub fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// A number from 0 up to 1, and 1 is not in the range. The seeds come from the system.
pub fn random() -> f64 {
    (random_bits() >> 11) as f64 / (1u64 << 53) as f64
}

/// 64 random bits: the hash of nothing, with the random keys of the standard library.
pub fn random_bits() -> u64 {
    use std::hash::{BuildHasher, Hasher};
    std::collections::hash_map::RandomState::new().build_hasher().finish()
}

/// A stop ends the loops of a part. A loop that sleeps hears it at once.
#[derive(Default)]
pub struct Stop {
    stopped: Mutex<bool>,
    changed: Condvar,
}

impl Stop {
    pub fn stop(&self) {
        *lock(&self.stopped) = true;
        self.changed.notify_all();
    }

    /// Sleeps up to a time. It gives true when the stop came.
    pub fn sleep_until(&self, until: Instant) -> bool {
        let mut stopped = lock(&self.stopped);
        loop {
            let left = until.saturating_duration_since(Instant::now());
            if *stopped || left.is_zero() {
                return *stopped;
            }
            stopped = self.changed.wait_timeout(stopped, left).unwrap_or_else(PoisonError::into_inner).0;
        }
    }
}

#[derive(Default)]
struct Flights {
    open: bool,
    count: usize,
    aborted: bool,
    cut: bool,
}

/// The requests of the service. A request starts only while the intake is open.
#[derive(Default)]
pub struct Requests {
    flights: Mutex<Flights>,
    changed: Condvar,
}

/// A request in flight. It ends when its answer is on the socket, thus the drain waits for the answer too.
pub struct Ticket {
    requests: Arc<Requests>,
}

impl Ticket {
    /// Waits for the cut at the end of the drain.
    pub fn wait_for_cut(&self) {
        let mut flights = lock(&self.requests.flights);
        while !flights.cut {
            flights = self.requests.changed.wait(flights).unwrap_or_else(PoisonError::into_inner);
        }
    }
}

impl Drop for Ticket {
    fn drop(&mut self) {
        lock(&self.requests.flights).count -= 1;
        self.requests.changed.notify_all();
    }
}

impl Requests {
    pub fn open(&self) {
        lock(&self.flights).open = true;
    }

    pub fn close(&self) {
        lock(&self.flights).open = false;
    }

    /// Starts a request. It gives None before the service started, and after its intake stopped.
    pub fn enter(self: &Arc<Self>) -> Option<Ticket> {
        let mut flights = lock(&self.flights);
        if !flights.open {
            return None;
        }
        flights.count += 1;
        Some(Ticket { requests: Arc::clone(self) })
    }

    /// The count of the requests in flight, and true when they got their cooperative abort.
    pub fn now(&self) -> (usize, bool) {
        let flights = lock(&self.flights);
        (flights.count, flights.aborted)
    }

    fn wait_until_idle(&self, until: Instant) -> bool {
        let mut flights = lock(&self.flights);
        loop {
            let left = until.saturating_duration_since(Instant::now());
            if flights.count == 0 || left.is_zero() {
                return flights.count == 0;
            }
            flights = self.changed.wait_timeout(flights, left).unwrap_or_else(PoisonError::into_inner).0;
        }
    }

    /// Waits for the requests in flight. They get a cooperative abort at `abort_at`, and the cut at `cap`.
    /// A cut request gets a short time for its answer. It gives false when an answer did not go in that time.
    pub fn drain(&self, cap: Duration, abort_at: Duration) -> bool {
        let start = Instant::now();
        if self.wait_until_idle(start + abort_at) {
            return true;
        }
        lock(&self.flights).aborted = true;
        self.changed.notify_all();
        if self.wait_until_idle(start + cap) {
            return true;
        }
        lock(&self.flights).cut = true;
        self.changed.notify_all();
        self.wait_until_idle(start + cap + Duration::from_millis(250))
    }
}
