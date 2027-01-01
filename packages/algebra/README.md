# @mark1russell7/algebra

State machines as data, and the timer algebra over them. A machine document gives the states, transitions, timers and knobs of one machine, for example Linux TCP. The algebra then gives how long each timer operates, in exact rationals, from the values of the knobs. It also gives which timer finds a failure first, and when a connection moves again after a stall. `runMachine` operates a live instance of a document on a clock.

## The machine document

A machine document has the format `mark1russell7.machine/1`, and `machineSchema` accepts it. The schema is in the entry `@mark1russell7/algebra/schema`.

- **States and transitions.** A transition goes from one or more states to a state, on one or more events. The state `"*"` is each state that is not final.
- **Timers.** A timer has a duration, the events that arm it, the events that cancel it, and the event that it fires. It can also have a lateness and an early bound.
- **Durations.** A duration is a constant, a knob, arithmetic over knobs (`+ - * /`, `min`, `max`, `floor`, `ceil`, `pow`), or a named model. `pow` takes a whole exponent, for example the `fired` of a backoff with a multiplier of 1.5.
- **Knobs.** Each knob has its key in its system, its scope, its unit and its default. A switch or a choice has the unit `null`.
  - A knob can give the value that turns its timers off (`off`). Redis's `timeout` 0 closes no client, and `TCP_USER_TIMEOUT` 0 is no timeout. A time that reads the knob at that value has no bound, in each expression. Thus a caller gives the value of the system, and the algebra reads its meaning.
- **Backoff timers.** A backoff timer starts again after it fires, and each wait is longer than the last. Its waits read `fired`: the number of times that it fired after a reset.
- **Layers.** A machine can operate on another machine (`over`): a driver on its kernel socket. Each state of the upper machine is on a state of the lower machine. Some knobs of the upper machine set knobs of the lower machine. The end of the lower machine arrives as an event of the upper machine.
- **Realizations.** A machine can give the time of a mechanism (`realizes`): one of its timers, or a time of its own over its knobs.

`machineProblems` finds the problems of consistency in a document. For example, a transition names a state, an event or a timer that does not exist.

The documents of the systems program are in [`@mark1russell7/machines`](https://www.npmjs.com/package/@mark1russell7/machines). They include Linux TCP, conntrack, Redis, ioredis, the Valkey Sentinel, HTTP and WebSocket clients and servers, and MongoDB. That package uses this package, and this package does not use it.

## The algebra

- **Exact values.** `evaluate` and `timerOf` give a duration in the unit of its document, with exact rational arithmetic. Thus 0.2 s × 1023 is 204.6 s. A knob without a value gives an unknown result that names the knob. A knob that nothing sets gives a duration without an end.
- **No bound has a sign.** A step of the arithmetic can be no bound below. For example, a cap less a timer that nothing sets is −∞. Thus `max(cap − ∞, cap / 2)` is cap / 2, and `min` keeps −∞.
- **Results without a value.** A finite time over no bound is 0. A result that is no bound below is unknown, because a duration is not negative. No bound less no bound is unknown too.
- **Models.** A model is the formula of an implementation. The package has these models:
  - `linux.retrans-budget`: the retransmission give-up of the kernel (`tcp_model_timeout`). At the defaults it is 924.6 s.
  - `linux.retrans-step`: how late the give-up comes after its budget, at the real RTO of the path.
  - `linux.rto-wait` and `linux.rto-wait-lateness`: one wait of the retransmission timer, from the tail loss probe, and its rounding.
  - `linux.keepalive-lateness`, `linux.wheel` and `linux.jiffy`: the rounding of the timer wheel at the HZ of the kernel.
  - `linux.time-wait-lateness`: the rounding of the 60 s of TIME_WAIT (`TCP_TIMEWAIT_LEN`) on the wheel. At HZ 1000 a port in TIME_WAIT can stay held up to 4.096 s more.
  - `linux.delack` and `linux.delack-lateness`: the longest wait of the delayed ACK, and its rounding. The wait is the smoothed round trip in whole jiffies, from `TCP_DELACK_MIN` (HZ/25, 40 ms) to `TCP_DELACK_MAX` (HZ/5, 200 ms).
  - `linux.syn-giveup` and `linux.syn-giveup-lateness`: the SYN give-up of 6.5 and later, with linear timeouts, and the rounding of each of its waits on the wheel. At the defaults the give-up is 131 s, up to 6.08 s late at HZ 1000.
  - `linux.syn-wait` and `linux.syn-wait-lateness`: one wait of the SYN timer, after `fired` firings, and its rounding. At the defaults the waits 0 to 4 are 1 s, up to 64 ms late at HZ 1000.
  - `linux.synack-wait` and `linux.synack-wait-lateness`: one wait of the SYN-ACK timer of a request in `SYN_RECV`, after `fired` firings, and its rounding. The wait doubles from 1 s up to 120 s.
  - `linux.synack-giveup`, `linux.synack-giveup-lateness` and `linux.synack-giveup-early`: the expiry of a request after `tcp_synack_retries` + 1 waits, and its bounds. At the default 5 the expiry is 63 s, up to 1.728 s late at HZ 1000.
  - `ioredis.retry-base`: the reconnect delay of ioredis 6, min(2^(times − 1) × 50, 5000) ms.
  - `linux.rto-wait-reverted` and `linux.retrans-step-reverted`: the retransmissions when each one gets an ICMP host or net unreachable. The revert of RFC 6069 (`tcp_ld_RTO_revert`) takes back each doubling, thus each wait is one RTO.
- **The accept queue.** `acceptQueueLimit` gives the limit of the accept queue of a listener: the backlog of listen(2), with `somaxconn` as its cap. A negative backlog gives `somaxconn`. `acceptQueueHeld` gives the count of connections that the queue holds. This count is the limit plus one, because the kernel finds the queue full only above its limit.
- **The egress queue of a device.** These functions follow the qdiscs of Linux 7.0. A length is the qdisc length in bytes, with the link header. A time is in nanoseconds, and a rate is in bytes per second.
  - `udpFrameLength` gives the qdisc length of a UDP datagram on Ethernet. `gsoQdiscLength` adds the headers of each segment of a GSO packet.
  - `netemPacketTime` gives the time of a packet at the rate of netem, with its overhead and its cells. `netemSchedule` gives the time that each packet leaves netem, or its drop at the limit. The limit counts the packets of the delay too. Thus a delay of 100 ms at 1,000 packets per second fills a limit of 100.
  - `pschedFactor` and `pschedLengthTime` give the time of a length at a rate of tbf. The kernel multiplies by a factor of 32 bits. Thus a time can be 1 ns short.
  - `tbfBuckets` gives the depths of the buckets of tbf. `tbfSchedule` gives the time that each packet leaves tbf, or its drop. The drop is at the size of the burst or at the bytes of the limit.
  - `fifoDefaultLimit` gives the limit of a pfifo or a bfifo from `txqueuelen`.
- **The transmit ring of a network card.** These functions follow the byte queue limits and the driver `igb` of Linux 7.0. The units are the units of the egress queue.
  - `ringSchedule` gives the time that each packet leaves a pfifo, starts and ends on the wire, and leaves the ring. It also gives each completion with its byte limit. At 1 Gbit/s, 40 full frames wait in the pfifo with the byte queue limits. With no limits, all 40 enter the ring at once.
  - `dqlStart`, `dqlQueued`, `dqlFree` and `dqlCompleted` are the byte queue limits as a state machine. The limit starts at 0. It grows when the card has no more work, and it falls after one second of slack.
  - `ethernetWireTime` gives the time of a frame on the wire, with its checksum, preamble and gap. `IGB_RING` has the defaults of the ring of `igb`.
- **The wire of Ethernet.** These functions follow IEEE Std 802.3. A rate is in bytes per second, and a time is in nanoseconds.
  - `LINE_CODES` has the line codes from 10BASE-T to 100GBASE-R4: the lanes, the symbol rate, the levels and the bits of each symbol. `frameSymbols` gives the symbols of one frame on each lane.
  - `propagationTime` gives the time of a signal on a cable, from its length and its velocity. A cable of 100 m at 0.68 of the speed of light takes 491 ns.
  - `frameErrorChance` gives the chance that the check of a frame fails, from the bit error rate.
  - `negotiateLink` gives the speed and the duplex of two ends on a twisted pair. An end that negotiates with an end fixed at 100 Mbit/s and full duplex gives a duplex mismatch.
- **The path between a program and a network card.** The costs of a machine are inputs, thus the package has no default for them. A time is in nanoseconds.
  - `pcieRate` gives the rate of a PCIe link, and `pcieTime` gives the time of a DMA transfer with its headers.
  - `hostSend` and `hostReceive` give the steps of one frame: the copies, the DMA, the interrupt and each move between two NUMA nodes.
  - `receiveSchedule` gives the interrupts of a train of frames, the time that each frame is done, and the drops at a full ring. The settings are `rx-usecs` and `rx-frames` of `ethtool`.
- **One packet through the rules of a host.** These functions follow netfilter of Linux 7.0 and `nft(8)`. The rules, the routes and the packet are data.
  - `walkHook` gives each rule that a packet meets at one hook, with its verdict. The base chains operate in the sequence of their priorities.
  - `netfilterPath` takes the packet through the hooks of the host. NAT can change the destination, and the route then gives a different hook.
  - `storedChanges` gives the changes that conntrack keeps from the first packet of a connection for each later packet.
  - `chooseRoute` gives the route with the longest prefix, and then with the smallest metric.
  - A rule can have an expression that is not in the records. When the verdict needs it, the walk stops with `uncertain`.
- **The paths that a card or a hypervisor gives to a guest.** The times of a driver are inputs.
  - `flowTableSchedule` gives the path of each packet with a table of flows on the card. The first packet of a flow takes the slow path. A full table takes no new flow.
  - `failoverSpans` gives the path of the traffic while a virtual function goes away and comes back. The traffic is lost until the side that selects the path knows of the change.
- **The memory limit of a cgroup.** These functions follow `mm/memcontrol.c` and `mm/oom_kill.c` of Linux 7.0. A usage or a limit is in pages.
  - `memcgHighDelay` gives the delay of a task that charges memory above `memory.high`, in jiffies. The delay grows with the square of the largest overage of the cgroup and its ancestors. For a high of 100 MiB at HZ 1000, the delay at 110 MiB is 639 ms.
  - `memcgHighSleep` gives the sleep from that delay. The sleep has a cap of 2 s. A delay of HZ / 100 jiffies or less gives no sleep.
  - `memcgSleepBounds` gives the first usage that sleeps, and the first usage at the cap. For a high of 100 MiB at HZ 1000, these usages are 1.3% and 17.7% above the high.
  - `memcgThrottle` adds the sleeps of a task that charges one batch of 64 pages at a time. It also counts the events `high` of the cgroup. Each charge above the high reclaims one time, and each charge that sleeps reclaims 17 times.
  - `oomBadness` gives the points of a task for the OOM killer of a cgroup. `oomVictim` gives the task that it takes. The OOM killer does not take a task at an `oom_score_adj` of −1000.
- **The convergence of routes.** `routeConvergence` gives the time from a failure until the routes of the neighbors move. A link that goes down has no detection time. A router that goes silent has the time of the first timer that expires: `bgpHold`, `bfdDetector` or `ospfDead`. The terms after it are the message, the computation and the write into the kernel. `flowOutage` gives the time without service of a flow of TCP from the same interval.
- **The search for a local port.** `portSearchSpan` gives the size that the search of a connect reads: the size of `ip_local_port_range`, rounded down to an even number. `portSearchShares` gives the share of each count of connects to one destination before `EADDRNOTAVAIL`. An even range gives its size in each round. An odd range gives its size or one less, from the exact chain of `portSearchChain`, up to 16 ports. The sources are `__inet_hash_connect` of Linux v7.0.
- **Detection.** `detection` gives the minimum over the timers that are live in the situation of the connection. With no live timer, the failure is silent at this level. `stackedDetection` adds the timers of the machine below.
- **Manifestations.** A manifestation tells which incoming events a failure lets through. A black hole lets nothing through. The kernel of a frozen process continues to send ACKs, which stop keepalive before it fires. A manifestation can also tell:
  - the events that the failure sends one time (`delivers`), for example the FIN of a process that stopped with SIGKILL. Such an event detects the failure at once (`Detection.delivered`).
  - the errno that replaces ETIMEDOUT at a timeout (`errno`). An ICMP error on an established socket is a soft error, and the timeout gives it (`errnoOf`).
  - the durations that the failure changes, by timer (`replaces`). `timerUnder` gives the bounds of a timer under the failure.
- **Recovery.** `recovery` tells when a backoff timer moves a connection again after a stall. The connection moves at the first firing at the end of the stall or after it. A stall of 3.5 s on Linux TCP holds a request for approximately 6.5 s.
- **The times on a timeline.** These functions give exact times, in seconds:
  - `timerBand` gives the band of a timer: its duration less its early bound, to its duration plus its lateness.
  - `firings` gives the firings of a backoff timer as the sums of its waits. Examples are the retransmissions of Linux TCP, or the tries of a call with a deadline. It stops at a count, at a time (`until`), or at the first firing at a time or after it (`reach`).
  - `probeTrain` gives a train of probes: the first probe, then one probe each interval. An example is the probes of keepalive.

## The replay

`replay(doc, trace, options)` replays a trace against a machine document, and gives each disagreement. A trace is a list of transitions. Each transition has an instance, the state that it leaves, an event and the state that it enters.

- **Each instance on its own.** Each instance starts in the state that its first transition leaves. Each transition must leave the state where the replay of its instance is.
- **The document permits each transition.** The document must have a transition from that state, on that event, to that state. The state `"*"` is each state that is not final.
- **Open names.** Each program names its own machines, states and events. `options.machine` selects the transitions of one machine in a trace of many machines.
- **A small entry.** `@mark1russell7/algebra/replay` gives only the replay and the record of a trace, in approximately 2 kB of gzip. It does not import zod, thus a client in a browser can replay its own transitions.

```ts
import { replay } from "@mark1russell7/algebra/replay";

const problems = replay(CONNECTION_MACHINE, recorded, { machine: CONNECTION_MACHINE.id });
// for example ["c1: app.machine.connection has no transition from OPEN on open to OPEN"]
```

### The record of a trace

`recordTrace(options)` makes the trace of a running client that knows nothing of its document. The recorder gets two kinds of records:

- **An event.** `recorder.event(on)` records an event of the client, or a call of the application.
- **A change.** `recorder.change(value)` records a new runtime value. The view gives the state of each value. It is the `states` of one view of `observe` in the document.

`watchFields(object, fields, changed)` sends each write of the fields of an object to `changed`. Thus a test sees each change of state of a client with no change to the client.

The records of one task (the synchronous run until the next microtask) give the transitions of that task:

- The last change before an event goes to that event, because a client usually sets its state and then emits the event.
- Each other change goes to the event before it. A change before the first event of a task goes to the first event.
- A task with a change and no event gives a transition on `NO_EVENT`. The replay refuses it.

```ts
import { recordTrace, replay, watchFields } from "@mark1russell7/algebra/replay";

const view = ENGINEIO_CLIENT.observe!.readyState!.states;
const recorder = recordTrace({ instance: "s1", view, start: watchFields(socket, ["readyState", "upgrading"], (value) => recorder.change(value)) });
socket.on("open", () => recorder.event("open"));
// later
replay(ENGINEIO_CLIENT, recorder.transitions()); // []
```

## The run

`runMachine(doc, options)` starts a live instance of a machine document on a clock. It gives the run: `state`, `send(event)` and `stop()`. The run follows these rules:

- **Transitions.** `send(event)` takes the transition of the document from the state on the event, and gives it. It gives undefined when the state has no transition on the event. An event that the document does not name is an error.
- **Timers.** In sequence, these events operate the timers: the event, each event that the transition emits, and `enter:<to>`. A transition to the state that it leaves also enters that state again. An event without a transition also operates the timers.
- **Arms and cancels.** An event of `cancels` stops a timer. An event of `arms` starts it again from its full duration. An event in the two lists stops the timer, as in `detection`.
- **Durations.** The run reads each duration from `timerOf`, with the knob values of the options or the defaults of the knobs. It converts the duration to milliseconds exactly. A duration with no bound, for example a knob at its `off` value, starts no timer.
- **Backoff timers.** A backoff timer starts again after it fires, with its next wait. An event of its `resets` sets its count to 0.
- **The start and the end.** At the start, the instance enters its start state, thus `enter:<state>` can arm a timer. The entry to a final state stops each timer. `stop()` stops each timer, and after it each send does nothing.
- **A record for the replay.** `onTransition` gets each transition in the form that `replay` reads. Thus a recorded run replays against its document with no problem.

The example is the lock of an app. The lock arms after 2000 ms with no load of a page. Each stop of a load starts that time again.

```ts
import type { Machine, Transition } from "@mark1russell7/algebra";
import { fakeClock } from "@mark1russell7/algebra/clock";
import { replay } from "@mark1russell7/algebra/replay";
import { runMachine } from "@mark1russell7/algebra/run";

const LOCK: Machine = {
  format: "mark1russell7.machine/1",
  id: "app.machine.lock",
  title: "A lock that arms after a quiet time",
  layer: "self",
  version: "1.0.0",
  sources: [{ ref: "the app", rung: "implemented" }],
  states: { loading: { initial: true }, armed: {} },
  events: { start: { kind: "app" }, stop: { kind: "app" }, press: { kind: "app" }, settled: { kind: "timer" }, reload: { kind: "app" } },
  knobs: { settle: { key: "settle", scope: "lock", unit: "ms", default: 2000 } },
  timers: {
    settle: { duration: { knob: "settle", unit: "ms" }, arms: ["stop"], cancels: ["start", "press", "reload"], fires: "settled" },
  },
  transitions: [
    { id: "lock.arm", from: "loading", to: "armed", on: ["press", "settled"] },
    { id: "lock.reload", from: "armed", to: "loading", on: "reload" },
  ],
};

const clock = fakeClock();
const trace: Transition[] = [];
const lock = runMachine(LOCK, { clock, onTransition: (transition) => trace.push(transition) });
lock.send("start");
lock.send("stop"); // a load, at 0 ms
await clock.advance(1500);
lock.send("start");
lock.send("stop"); // a second load, 1500 ms later: the time starts again
await clock.advance(1999);
lock.state; // "loading"
await clock.advance(1);
lock.state; // "armed", 2000 ms after the last load
replay(LOCK, trace); // []
```

An app gives `realClock` of `@mark1russell7/algebra/clock` in place of the fake clock. The entry `@mark1russell7/algebra/run` does not import zod, thus a client in a browser can operate its own machines.

## The clock

`@mark1russell7/algebra/clock` gives the clock of a runtime and a fake clock for tests. The entry imports nothing: no `node:` module, no zod and no other package. Thus a client in a browser can use it. The service and collections read time through it.

| Export | What it does |
| --- | --- |
| `Clock` | `now()` gives the monotonic time in milliseconds. `after(ms, run)` starts `run` after `ms` and gives its `Cancel`. |
| `platformClock({ unref, speed, start })` | A clock on `performance.now()` and `setTimeout`. With `unref: true`, its timers do not keep a Node process alive. With a speed or a start, the clock is scaled. |
| `realClock` | `platformClock()`: its timers keep a Node process alive, as `setTimeout` does. |
| `unrefClock(clock)` | A clock with the time of `clock`, whose timers do not keep a Node process alive. A wall clock stays a wall clock. |
| `wallClock({ unref, speed, start })` | A `WallClock`: `now()` gives the instant of `Date.now()`, and its timers are the timers of `platformClock`. With a speed or a start, the clock is scaled. |
| `fakeClock(start)` | A clock that moves only on `advance(ms)`. `block(ms)` moves it and starts no timer, as a blocked event loop does. `tick(ms)` moves it and starts each timer that comes due in one synchronous step, for a model test. `pending` counts the live timers. |
| `fakeWallClock(start, monotonic?)` | A fake `WallClock`. `set(instant)` steps its instant forward or back, and no timer moves. With a `fakeClock` as `monotonic`, the two clocks share one queue of timers. |
| `frameClock(wall, monotonic, { driftLimit })` | A `FrameClock`: a wall clock in frames. In a frame, the time does not go back. `step()` gives the step of the wall clock since `mark()`. |
| `delay(clock, ms, signal?)` | A promise that resolves after `ms` on a `Clock` or a `WallClock`. An abort of the signal stops the timer and rejects with the reason of the signal. |

```ts
import { delay, fakeClock, realClock } from "@mark1russell7/algebra/clock";

const clock = fakeClock();
clock.after(30_000, () => cache.sweep());
await clock.advance(30_000); // the sweep runs, at 30 s exactly

// a wait before the next try, which the drain stops
await delay(realClock, retryAfter, controller.signal);
```

### The rule of `unref`

Each timer of `realClock` keeps a Node process alive, as `setTimeout` does. Thus a process does not end in a wait that a caller awaits, for example the wait of a retry.

- The owner of a timer uses the `unref` of its cancel only when a socket, a child process or another hold keeps the process alive. Examples are the heartbeat of a connection and the health checks of a service.
- Each other timer stays referenced, a ticker too. Its caller stops it.
- `unrefClock(clock)` gives a part a clock whose timers do not keep the process alive. The owner of the part gives it only when another hold keeps the process alive.
- `platformClock({ unref: true })` makes each timer of a new clock an exception, with the same condition.
- A hang shows. A silent exit with the code 0 and lost work does not. Before algebra 0.9.0, the timers of `realClock` did not keep the process alive, and a command-line tool ended in the wait of a retry.

### A scaled clock

A scaled clock runs a long schedule in a short real time, on the real timers. A fake clock moves only on `advance`. Thus it cannot drive a server, a proxy or a socket that waits on real time.

- `speed` is the milliseconds of the clock in one real millisecond: a finite number above 0. At the speed 60, `now()` moves 60 ms in each real millisecond, and a timer of 60 s ends after 1 real second.
- `start` is the time of `now()` when the clock is made. The default is the time of the platform.
- `now()` counts from the start on the monotonic time. Thus a step of the wall clock of the platform does not move it. A wall clock gives whole milliseconds, as `Date.now()` does.
- When the platform starts a timer before its due time on the clock, the timer waits again for the rest. Thus `run` reads its due time or a later time.
- A bad speed or a bad start throws a `RangeError`.

```ts
import { wallClock } from "@mark1russell7/algebra/clock";

// 80 minutes of a source in 80 s of real time
const clock = wallClock({ speed: 60, start: Date.now(), unref: true });
clock.after(10 * 60_000, () => console.log("10 minutes on the clock, 10 s of real time"));
```

The clock reads `performance.now()` at each timer. Thus the fake timers of a test also fake `performance`, for example `vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] })`.

### Civil time

The entry also gives civil time: the time on the wall of a time zone at an instant, and windows of local time. An instant is in milliseconds from 1970, as `Date.now()` gives. Civil time uses only `Intl.DateTimeFormat`.

| Export | What it does |
| --- | --- |
| `localTime(instant, zone)` | It gives the year, the month, the day, the hour, the minute, the second, the day of the week and the offset of the zone, or `undefined` for a bad zone. |
| `instantsOf(wall, zone)` | The inverse of `localTime`: the instants at which the clock of the zone shows the wall-clock time `wall`, in order. A gap gives none, and an hour that occurs two times gives two. The caller chooses the rule for these two cases. |
| `firstInstantOf(wall, zone)` | It gives the first instant at which the clock of the zone shows `wall` or a later time. A time in a gap gives the end of the gap, and an hour that occurs two times gives its first instant. |
| `dayText(at, { zone, year, weekday, clock, seconds, date, locale })` | It gives the text of the day of the instant on the clock of the zone: `Dec 3`. The options add the year, the day of the week and the time: `Thu, Dec 3, 2026, 2:05 PM`. With `clock: true` and `date: false`, the text is only the time: `2:05 PM`. With `clock: true` and `seconds: true`, the time has its seconds: `2:05:09 PM`. The en-US text comes from fixed names, so each host gives the same text. The option `locale` gives the text in another language from `Intl.DateTimeFormat`: `Do., 3. Dez., 20:05`. |
| `monthOf(at, zone)` | It gives the calendar month of the instant on the clock of the zone, as `{ start, end }`. The start is the first instant of the 1st at 00:00, or the end of a gap at 00:00. The end is the start of the next month. |
| `offsetChanges(from, to, zone)` | It gives the instants in `(from, to]` at which the offset of the zone changes, exact to the millisecond. |
| `TimeWindow` | A window as data: `{ zone, start, end, days? }`. The start and the end are local times `HH:MM`. |
| `inWindow(instant, window)` | It tells if the instant is in the window. A bad window gives `false`. |
| `nextBoundary(instant, window)` | It gives the next instant at which the window opens or closes, as `{ at, opens }`. A timer can wait for it. It looks 9 days ahead at most. It gives `undefined` for a window with no change in that time. |
| `windowProblems(window)` | It gives the problems of a window: a bad zone, a bad local time or a bad day. |

These rules apply to a window:

- The start is in the window, and the end is not. An end before the start crosses midnight. An end equal to the start gives the full day.
- `days` are the days of the week on which the window starts, from 0 (Sunday) to 6. A window across midnight continues into the next day.
- The window follows the time on the wall when the clock changes. A start or an end in a gap moves to the end of the gap. A local time that occurs two times is in the window two times.
- An example: on 2026-10-25 in Berlin, a window from 22:00 to 02:30 closes at 00:30Z. It opens again at 01:00Z and closes at 01:30Z.

A wall-clock time for `instantsOf` is in milliseconds with the arithmetic of UTC: the UTC fields of `new Date(wall)` are the fields of the clock. Thus `Date.UTC(2026, 9, 25, 2, 30)` is 02:30 on the wall.

```ts
import { instantsOf, offsetChanges } from "@mark1russell7/algebra/clock";

instantsOf(Date.UTC(2026, 9, 25, 2, 30), "Europe/Berlin"); // two instants: 00:30Z and 01:30Z
instantsOf(Date.UTC(2026, 2, 29, 2, 30), "Europe/Berlin"); // []: the clock goes from 02:00 to 03:00
offsetChanges(Date.UTC(2026, 0, 1), Date.UTC(2027, 0, 1), "Europe/Berlin"); // 2026-03-29T01:00Z and 2026-10-25T01:00Z
```

```ts
import { inWindow, nextBoundary, realClock } from "@mark1russell7/algebra/clock";

const night = { zone: "Europe/Berlin", start: "22:00", end: "07:00" };
inWindow(Date.now(), night); // true from 22:00 to 06:59 in Berlin, in summer time and in winter time
const next = nextBoundary(Date.now(), night); // { at, opens }: the next change of the window
if (next !== undefined) realClock.after(next.at - Date.now(), () => console.log(next.opens ? "quiet" : "loud"));
```

### Calendar dates and recurrence rules

A calendar date is a text `YYYY-MM-DD` with no time and no zone, for example a due date. The arithmetic counts whole days from 1970-01-01. Thus a change of the clock has no effect on it.

| Name | What it does |
| --- | --- |
| `CivilDate` | A calendar date `YYYY-MM-DD`, from `0001-01-01` to `9999-12-31`. |
| `dayNumber(date)`, `dateOfDay(day)` | The count of days from 1970-01-01, and its inverse. A text that is not a real date gives `undefined`. |
| `addDays(date, days)`, `daysBetween(from, to)` | They add whole days to a date, and give the days from one date to another. |
| `addMonths(date, months)` | It adds whole months. A day past the end of the new month goes to its last day: `2027-01-31` plus 1 month is `2027-02-28`. |
| `weekdayOfDate(date)` | The day of the week, from 0 (Sunday) to 6. |
| `dateOf(instant, zone)` | The calendar date of an instant on the clock of a zone. |
| `utcText(instant, form)` | The UTC text of an instant: RFC 3339 to the second (the default) or to the millisecond, or the date of a mail header (RFC 5322). |
| `wallText(instant, zone, precision)` | The text of an instant on the clock of a zone: `2026-12-03 10:04:05`. The precision is `minute`, `second` (the default) or `ms`. |
| `wallInstant(text, zone)` | The instant of such a text, also with a `T`. It is the inverse of `wallText`, with the rule of `firstInstantOf` for a gap and for a time that occurs two times. |
| `instantNanos(text)` | The instant of an RFC 3339 text, in nanoseconds from 1970 as a `bigint`. Two instants in different offsets compare exactly. |
| `instantText(nanos, offsetMinutes)` | The RFC 3339 text of an instant in nanoseconds, on the clock of an offset in minutes. It is the inverse of `instantNanos`. |
| `Recurrence` | A rule as data: `{ start, every, unit, until?, count? }`, with the unit `day`, `week`, `month` or `year`. |
| `occurrence(rule, n)` | The date of occurrence `n`, from 0. Each date comes from `start`, thus a monthly rule from the 31st comes back to the 31st. |
| `nextOccurrence(rule, date)` | The first date of the rule on or after the date. |
| `occurrencesBetween(rule, from, to, limit?)` | The dates of the rule from `from` to `to`, with the two ends. |
| `recurrenceProblems(rule)` | The problems of a rule. A bad rule gives no date. |

A bad date, count or rule gives `undefined` or no date. No function throws.

```ts
import { addDays, dateOf, nextOccurrence } from "@mark1russell7/algebra/clock";

const today = dateOf(Date.now(), "America/New_York") ?? "2026-12-01";
const check = { start: "2026-12-01", every: 6, unit: "month" } as const; // a check two times each year
nextOccurrence(check, today); // "2026-12-01", then "2027-06-01" after that day
addDays("2026-12-01", 15); // "2026-12-16"
```

### Schedules and opening hours

A schedule is the opening hours of a shop, as data: `{ zone, rules }`. Each rule selects dates, and gives the open spans of local time on each date that it selects.

| Name | What it does |
| --- | --- |
| `ScheduleRule` | A rule: `{ dates?, days?, holidays?, during?, times?, off?, add?, comment? }`. With no `times` and no `off`, it opens the full day. |
| `inSchedule(instant, schedule, calendars?)` | It tells if the schedule is open at the instant. |
| `nextScheduleBoundary(instant, schedule, calendars?, days?)` | It gives the next instant at which the schedule opens or closes, as `{ at, opens }`. It looks 366 days ahead when `days` is absent. |
| `scheduleSpans(from, to, schedule, calendars?)` | It gives the open spans from `from` to `to`, as `{ from, to }` instants, with no overlap. |
| `scheduleProblems(schedule)` | It gives the problems of a schedule. A bad schedule makes each function give `undefined`. |

These rules apply to a schedule:

- A rule selects a date when each selector that it has selects the date. `dates` are ranges of `MM-DD` for each year, or of `YYYY-MM-DD`.
- The date is in `days` or in a calendar of `holidays`. `during` names calendars, and the date is in one of them.
- A calendar is a list of dates that the caller gives, for example `{ PH: ["2026-12-25"] }` for the public holidays.
- The rules apply in order. A rule replaces the spans of the earlier rules on its dates. A rule with `add` adds to them.
- `off` closes the spans of the rule, or the full date when the rule has no `times`.
- An end at or before the start is on the next day. That part stays open, also when a rule changes the next day.
- The spans follow the time on the wall when the clock changes, as a `TimeWindow` does.

The entry `@mark1russell7/algebra/opening-hours` gives `parseOpeningHours(text, zone)`. It reads the `opening_hours` text of OpenStreetMap into a schedule. It does not throw. It skips each rule that it cannot read, and gives a problem for each one. It reads days, dates, months, `PH`, `SH`, spans across midnight, `24/7`, `off` and comments. It skips a fallback rule after `||`, an open end `18:00+`, `Mo[1]`, week numbers and `sunrise`.

```ts
import { nextScheduleBoundary } from "@mark1russell7/algebra/clock";
import { parseOpeningHours } from "@mark1russell7/algebra/opening-hours";

const { schedule, problems } = parseOpeningHours("Mo-Fr 09:00-18:00; PH off", "Europe/Berlin");
const holidays = { PH: ["2026-12-25"] };
nextScheduleBoundary(Date.parse("2026-12-24T17:00:00Z"), schedule, holidays); // opens on Monday 2026-12-28 at 08:00Z
```

### Cron schedules

The entry `@mark1russell7/algebra/cron` reads a cron expression, and gives the fire times of its schedule. It imports only the clock entry. No function throws.

| Name | What it does |
| --- | --- |
| `parseCron(text)` | It reads an expression of 5 fields, or a macro. It gives `{ ok: true, cron }`, or `{ ok: false, why, at }` with the reason and the index of the bad part. |
| `Cron` | A schedule as data: the lists `minutes`, `hours`, `days`, `months` and `weekdays`, and `stars`, the fields that start with `*`. |
| `nextFire(cron, after, { zone }?)` | It gives the first fire time after the instant, in milliseconds from 1970. A schedule with no date gives `undefined`. |
| `fireTimes(cron, from, until, { zone, limit }?)` | It gives the fire times from `from` to `until`, without `until`. It gives at most `limit` instants, 1,000 by default. |
| `lastFire(cron, at, { zone }?)` | It gives the last fire time at or before the instant. |
| `firstFire(schedules, after)` | It gives the first fire time of a list of schedules, each with its zone, and the index of its schedule. |
| `dueFire(schedules, since, now, { limit }?)` | It gives the newest fire time after the last start `since`, and `missed`, the count of the older ones. |

A program that was down starts its work one time for all the fire times that it missed. `dueFire` gives that rule.

These rules apply to an expression:

- An expression has 5 fields, as in POSIX and Vixie cron. They are the minute, the hour, the day of the month, the month and the day of the week.
- A field is `*`, a value, a range `a-b`, or a list of them with `,`. A step `/n` goes after `*` or after a range.
- A month is `1` to `12` or `JAN` to `DEC`. A day of the week is `0` to `7` or `SUN` to `SAT`. `0` and `7` are Sunday.
- The macros are `@yearly`, `@annually`, `@monthly`, `@weekly`, `@daily`, `@midnight` and `@hourly`.
- The parser refuses a field of seconds or of years, and the Quartz forms `?`, `L`, `W` and `#`.

These rules apply to the fire times:

- The day follows the rule of Vixie cron. With no star in the two day fields, a day in one of them is sufficient.
- Thus `0 0 1,15 * 5` fires on the 1st, on the 15th and on each Friday.
- With a star in one of the two day fields, the day must be in the two. A star with a step, for example `*/2`, is also a star.
- Without `zone`, the fields are in UTC. With an IANA zone, they are the time on the wall of that zone.
- A schedule with a star in its minute field or its hour field follows the wall clock. It does not fire at a time that the clock skips.
- Such a schedule fires two times at a time that the clock shows two times.
- Each other schedule has fixed times. A time that the clock skips fires at the end of the gap, one time for the gap.
- A fixed time that the clock shows two times fires only the first time.
- The search steps from month to day to hour to minute. A schedule with no date, for example `0 0 31 2 *`, gives `undefined`.

```ts
import { fireTimes, nextFire, parseCron } from "@mark1russell7/algebra/cron";

const parsed = parseCron("30 9 * * MON-FRI");
if (parsed.ok) {
  // 15:00Z is 10:00 on a Friday in New York: the next fire time is Monday 2026-12-07 at 14:30Z
  nextFire(parsed.cron, Date.parse("2026-12-04T15:00:00Z"), { zone: "America/New_York" });
  // In UTC: 09:30Z on 2026-12-07 and on 2026-12-08
  fireTimes(parsed.cron, Date.parse("2026-12-07T00:00:00Z"), Date.parse("2026-12-09T00:00:00Z"));
}
parseCron("0 0 L * *"); // { ok: false, why: 'The day of the month field has "L". The Quartz forms ...', at: 4 }
```

## The availability of copies

The entry `@mark1russell7/algebra/availability` gives the chance that copies of a service send in time, when the copies share causes of failure. Examples of causes are a provider, a region, a power feed, a network and a channel of delivery.

- **Causes in order.** A placement has a list of causes and a list of copies. A cause can be in other causes: a region is in its provider. Each cause names only causes before it, thus the causes have no cycle.
- **Shared failure.** A copy needs causes. When a cause fails, each cause in it and each copy that needs it fail too. Each cause and each copy also fails on its own, independently of the others.
- **Time.** A copy waits for its rank, then it sends after a delay. The points of a CDF give the distribution of the delay. Between two points, the model uses the chance of the lower point. Thus the result is a lower bound.
- **At least k copies.** `sendChance(placement, { atLeast, within })` gives the chance that `atLeast` copies or more send within `within` seconds. Each copy is a set of parts: its causes, its host and its delay. `setsReliability` of [`@mark1russell7/rigor-statistics`](https://www.npmjs.com/package/@mark1russell7/rigor-statistics) gives the chance that `atLeast` sets or more work. Copies that share no cause in part use the Poisson binomial law of the same package.
- **Intervals.** A chance can be an interval `{ lo, hi }`, for example a Wilson interval of a measured rate. The result is then an interval. The model is coherent: a smaller chance of failure does not make the result smaller.
- **The limit of more copies.** `neverDownChances` gives the chance when one cause or one copy does not fail on its own. A shared cause with a large gap limits the gain of more copies.
- **Problems.** `placementProblems` gives each problem of a placement. `sendChance` refuses a placement with a problem.
- **Graphs.** With `atLeast` 1, `pathSetReliability` of `@mark1russell7/collections` gives the same chance over the path sets of a graph.

The model has no shared cause of delay: the delays are independent when the state of each cause is known. The time grows with 2 to the count of the causes that two or more copies share in part. A cause that each copy shares costs one step. With `atLeast` 2 or more and causes that copies share in part, a query over 200 copies can take some tenths of a second.

```ts
import { neverDownChances, sendChance } from "@mark1russell7/algebra/availability";

const placement = {
  causes: [
    { id: "cloud", down: 0.001 },
    { id: "cloud/west", down: 0.002, within: ["cloud"] },
    { id: "grid", down: 0.01 },
    { id: "push", down: { lo: 0.0005, hi: 0.002 } },
  ],
  copies: [
    { id: "a", needs: ["cloud/west", "push"], down: 0.01, delay: [{ within: 5, chance: 0.9 }, { within: 30, chance: 0.99 }] },
    { id: "b", needs: ["grid", "push"], down: 0.05, wait: 30 },
  ],
};

sendChance(placement, { within: 60 }); // { lo: 0.9966, hi: 0.9981 }
neverDownChances(placement, { within: 60 })[3]; // the cause push: { lo: 0.9986, hi: 0.9986 }, the largest gain
```

## Installation

```sh
pnpm add @mark1russell7/algebra zod
```

The package uses [`@mark1russell7/quantity`](https://www.npmjs.com/package/@mark1russell7/quantity) for each amount. The entry of the availability uses `@mark1russell7/rigor-statistics` for the chance that sets of parts work.

The root entry has the machine types, the consistency checks and the algebra. It does not import `zod`.

| Entry | What it has | `zod` |
| --- | --- | --- |
| `@mark1russell7/algebra` | The machine types, the consistency checks, the algebra, `replay` and `runMachine` | No |
| `@mark1russell7/algebra/availability` | The chance that copies with shared causes of failure send in time | No |
| `@mark1russell7/algebra/clock` | The clock of a runtime, a fake clock for tests, and civil time | No |
| `@mark1russell7/algebra/cron` | The parser of a cron expression, and the fire times of its schedule | No |
| `@mark1russell7/algebra/opening-hours` | The parser of the `opening_hours` text of OpenStreetMap | No |
| `@mark1russell7/algebra/replay` | The replay of a trace against a machine document | No |
| `@mark1russell7/algebra/run` | The run of a live instance of a machine document | No |
| `@mark1russell7/algebra/schema` | `machineSchema`, the schema of a machine document | Yes |
| `@mark1russell7/algebra/structure` | The durations, the instants, the days and the intervals of time as data, with their laws | No |

The schema is in the entry `@mark1russell7/algebra/schema`. That entry uses `zod` as an optional peer dependency, as `@mark1russell7/quantity/schema` does. An application that does not parse documents can install the package without `zod`.

**From 0.7 to 0.8.** The root entry does not give `machineSchema`. Import it from `@mark1russell7/algebra/schema`.

## The time and its laws

The entry `/structure` has the types of the time as data. Each type has its values, its JSON, its operations and the laws that it claims. The clock does not import it. Since 0.9.25.

```ts
import { instantNanos } from "@mark1russell7/algebra/clock";
import { dayIntervals, dayOf, dayStart, durationBetween, intersectionOf, shiftInstant, unionOf } from "@mark1russell7/algebra/structure";

const hour = 3_600_000_000_000n; // a duration is a count of nanoseconds
const noon = instantNanos("2026-03-08T12:00:00Z")!; // an instant is a count of nanoseconds from 1970
durationBetween(noon, shiftInstant(hour, noon)); // the hour again

const from = dayStart("2026-03-08", "America/New_York")!; // a day has an instant only in a zone
dayOf(from, "Europe/Berlin"); // "2026-03-08"
const day = dayIntervals("2026-03-08", "America/New_York")!; // one interval of 23 hours

unionOf([{ from: noon, to: noon + hour }], [{ from: noon + 2n * hour, to: noon + 3n * hour }]); // two intervals
intersectionOf(day, [{ from: noon, to: noon + 48n * hour }]); // from noon to the end of the day
```

- **Durations.** A duration has a sign. The durations are a commutative group under the sum, and their order is total. `DURATION_TO_AMOUNT` is the map to the exact amounts of time of `@mark1russell7/quantity/structure`.
- **Instants.** The order of the instants is total. Two instants have no sum: a duration acts on an instant, and `durationBetween` gives the duration between two instants.
- **Days.** A calendar day is a text, and an instant is a `bigint`. `dayStartsIn(zone)` gives the map from the days to their first instants, and the map keeps the order.
- **The day of a clock change.** `dayIntervals` gives 23 or 25 hours for it. A day that the zone skipped has no interval, for example 2011-12-30 in `Pacific/Apia`.
- **Intervals.** An interval has its start, and it does not have its end. The union of two intervals with a gap is not one interval, thus `unionOf` gives a list in order. `intersectionOf` gives a list too, and the empty list is the empty set.

`dayOf` gives the day that the clock shows. A clock can go back across 00:00, for example in `America/St_Johns` on 2010-11-07. It then shows the day before again for a short time. `dayIntervals` counts that time to the new day.

`INSTANT_RFC3339` has the texts of the years 1 to 9999. Its `encode` gives a `RangeError` for each other instant.

`TYPES` lists each type for a tool that examines the laws. The days have the maps of UTC, New York, Berlin and Sydney there.

## Example

```ts
import { detection, timerOf } from "@mark1russell7/algebra";
import { machineSchema } from "@mark1russell7/algebra/schema";

const tcp = machineSchema.parse(linuxTcpDocument);
const values = (name: string) =>
  ({
    keepidle: { value: 7200, unit: "s" },
    keepintvl: { value: 75, unit: "s" },
    keepcnt: { value: 9, unit: "count" },
  })[name];

timerOf(tcp, "keepalive", values).duration; // { value: 7875, unit: "s" }

const idle = { state: "ESTABLISHED", inFlight: false };
detection(tcp, idle, { name: "blackhole", passes: [] }, values).first?.timer; // "keepalive"
```

## Tests

`pnpm --filter @mark1russell7/algebra test` starts the tests. Each test writes its own small machines. The machines are a socket with the timers of a kernel's TCP, a server over the socket, and a driver with a backoff. The tests compute each model at the defaults of Linux 6.6, and the rounding of the timer wheel. They also compute the backoff waits, recovery after a stall, and detection for each fault.

The replay tests use a machine with its own names, and they hold the entry of the replay without zod. The tests of the run use a lock, a call with a backoff and a connection with a keepalive, on the fake clock. Each run of the lock with 4 steps or fewer replays against its document with no problem. A test of the root entry fails if the root imports zod.

The tests of the availability compare `sendChance` with the sum over each state. They do this for each structure of 3 causes and 3 copies, and for 5 causes and 5 copies with waits and delays.

The tests of the structures give each type to `checkPackage` of `@mark1russell7/structures/catalog`, which examines each claimed law on random values. They also give `checkClaims` a wrong operation for each law, and the law then fails. The laws of the days use the two days of the clock change in New York, Berlin and Sydney.

The tests of the algebra on the real documents are in `@mark1russell7/machines`.

`pnpm --filter @mark1russell7/algebra build` writes the package for npm into `build/`.
