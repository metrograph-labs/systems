# The service contract as data

`@mark1russell7/service` runs a service on Node.js. A service in another language needs the same behavior: the same startup, the same probes, the same drain and the same metrics. This document tells how one file gives that behavior, and how each implementation proves it.

The file is [`packages/service/contract/service-contract.json`](../packages/service/contract/service-contract.json). Its format is `mark1russell7.service-contract/1`. An implementation reads this file only. It does not read the TypeScript source.

## What the file holds

| Part | Content |
| --- | --- |
| `declaration` | the reference service: two dependencies, one server, two checks and seven phases of the shutdown |
| `lifecycle` | the four states, the sequence of the startup, the eight stages of the shutdown, the triggers and the exit codes |
| `checks` | the steps and the gates of a check, the paths and the answers of the probes, and vectors of the two spans of a policy |
| `loops` | the meaning of the lateness. The machine `loop` gives the states of each lane |
| `backoff` | the rule of the delay, the three kinds of jitter, vectors with a given random number, and policies that an implementation refuses |
| `telemetry` | each metric with its kind, unit, buckets and attributes, the three spans, the values of `error.type`, and the statuses of a receiver after which an export goes again |
| `machines` | eight machines as `mark1russell7.machine/1` documents: gate, latch, window, poller, exit, watchdog, loop and drain |
| `scenarios` | eight whole lives of the reference service, with what an observer outside the code sees |

A vector gives an input and its answer. The random number is part of the input, thus the generator of a language has no effect on the answer.

A scenario gives steps: wait, send a signal, make a check fail, ask a probe, send a request. It also gives the answers: the uses of the parts in their sequence, the phases, the statuses and the exit code. The time to the exit is a span. Its lower bound is a hold of the declaration, and its upper bound is the sum of the caps.

## What holds the file to the code

The test `packages/service/src/service-contract.test.ts` has two directions:

- The code gives the names, the sequences, the machines and the instruments. The test compares them with the file, thus a change of the code changes the file in the same pull request.
- A person wrote the vectors and the scenarios with their answers. The test reads them from the file and gives them to the Node.js implementation.

The test uses a fake clock, thus it is exact and fast. It does not start a process.

## The suite for a process

A program in any language is a subject of the suite when it keeps the rules of [`service-process.json`](../packages/service/contract/service-process.json). The rules give the variables of the program, the lines of its output and its input, and the answer to a vector.

The suite is [`process-suite.ts`](../packages/service/test/contract/process-suite.ts). It starts a fresh process for each scenario, and it uses HTTP, signals and OTLP only. It gives each difference as a sentence. It examines four parts:

- **The vectors.** The program answers each vector of the backoff, the spans and the cooperative abort.
- **The lives.** The suite gives the steps of each scenario to the process, and it compares the parts, the phases, the answers, the probes and the exit.
- **The telemetry.** The suite sends one request with a trace, and it waits for three rounds of the loop `sweep`. It then reads the spans and the metrics that the program exported before its exit. The second round has more work than its timeout permits. Thus the suite also sees the timeout and the backoff of a loop.
- **The export.** The receiver gives an error to the first export. After the status 400, the program drops those spans and sends the later ones. After the status 504, it sends all of them again.

A clock of a real computer can start a timer late. Thus the suite permits 1 s above each upper bound, and no time below a lower bound.

There are two subjects. Each one has ten faults that the variable `SERVICE_BREAK` selects. The pilot has two more: one for the export, and one for the span of a startup that failed. Each fault has the text of its difference. A test holds that the suite gives that difference, because another difference shows nothing about the fault.

| Subject | Source |
| --- | --- |
| Node.js, the runtime of this package | [`test/contract/node-service.ts`](../packages/service/test/contract/node-service.ts) |
| Rust, the pilot | [`pilot/`](../packages/service/pilot/src/main.rs) |

`src/process-it.test.ts` starts the two subjects. It runs in the workflow `process.yml`, on Linux.

## The pilot

The pilot is the reference service, with each function of its declaration. It uses the threads of the standard library and two crates, `libc` and `serde_json`. It has no async runtime. One thread serves one connection.

The pilot is a program of the repository only. The npm package does not contain it. These limits are known:

- It writes an error to stderr. It has no log records over OTLP.
- It sends OTLP as JSON over plain HTTP only. It has no TLS.
- A step of a check must end at the deadline that it gets, as a read with a socket time-out does. The pilot cannot cut a step that ignores its deadline.
- It has one loop, and that loop has one lane. It has no skipped round, no budget and no pool of jobs, thus it does not send their metrics.

## What the contract does not hold

- The clients of Redis, PostgreSQL, MongoDB, RabbitMQ and gRPC. Each language has its own drivers.
- The limiters, the elections, the graph runner and the rollout. The first service in another language does not need them.
- The body of the report probe below the field `verdict`. Only its first level is in the contract.
- The metrics of a skipped or deferred round and of a pool, for a real process. The contract has their names, and only the test on the fake clock holds them.

## Where the memory of a Node.js service goes

This split is of one larger service on this runtime. The service holds its records in memory. The first two rows are from one computer on 2027-01-01, with three runs each. The other rows are from one CI run of 2026-12-31, with one run each and with the CPU profiler on. Thus the difference between the two groups is an estimate.

- **The first two rows:** `node packages/service/test/contract/module-memory.ts [the path of a module]` gives one run. The module is the run module of the service. Later runs of the first row gave 47 MiB to 52 MiB.
- **The other rows:** they come from [run 53070442845](https://github.com/metrograph-labs/alerts/actions/runs/53070442845) of the public repository `alerts`.

| State of the process | Resident MiB | Heap MiB |
| --- | --- | --- |
| Node.js 26 with no program | 47 | 4 |
| The code of the service is loaded, and nothing started | 225 | 60 |
| The service runs with no records | 251 | 72 |
| 1,000 records | 314 | 81 |
| 4,000 records | 364 | 105 |
| 4,000 records, and ten times the readers | 562 | 107 |

- **The runtime** is approximately 47 MiB. Copies on one computer share most of it.
- **The code** is the largest fixed part, at approximately 180 MiB. The modules ran from their TypeScript source, thus a build can make this part smaller.
- **The data** is 8 kB to 9 kB of heap for each record. The resident memory grows by more than the heap, because the collector keeps free pages.

A different language removes most of the first two parts. Fewer modules in the process also make the second part smaller, with no new language.

## The comparison and the decision

The same test file builds the two programs and runs them at 0, 100 and 1,000 requests a second. Each run is a fresh process. Each load has three rounds of 8 s, and the sequence of the programs turns at each round. The Node.js program is a bundle of JavaScript, because a published service has no types to strip. The two programs export no telemetry in these runs.

The table goes to the summary of the job `process`. It gives the resident memory, the start time and the CPU time, as a median with its range.

These rules were written before the numbers, thus the numbers cannot change them. A service moves to Rust only when all four are true:

1. The pilot passes the suite, and the suite finds each of its faults.
2. At each load, the resident memory of the pilot is at most one quarter of that of Node.js.
3. At each load with requests, the pilot does not use more CPU time than Node.js.
4. The service needs no driver from the list "What the contract does not hold". Its memory also sets the number of copies that a computer can hold.

When one of them is false, or has no proof, the service stays with Node.js. The test of the comparison holds the rules 2 and 3 on the medians of each run in CI.

### The numbers

These numbers are from [the run 53108419014](https://github.com/metrograph-labs/systems/actions/runs/53108419014) of 2027-01-01. The computer has 4 processors (AMD EPYC 9V74), and it runs Node.js 26.13.1. Each number is the median of three runs.

| Requests a second | Program | Resident MiB | Start ms | CPU ms each second of load | p99 ms |
| --- | --- | --- | --- | --- | --- |
| 0 | Node.js | 112.5 | 210 | 2.5 | none |
| 0 | Rust | 2.7 | 5 | 0.0 | none |
| 100 | Node.js | 125.0 | 205 | 45.0 | 1.6 |
| 100 | Rust | 2.8 | 4 | 3.8 | 1.1 |
| 1,000 | Node.js | 188.7 | 210 | 183.8 | 1.8 |
| 1,000 | Rust | 3.2 | 4 | 20.0 | 1.4 |

- **Rule 1 is true.** The two programs pass the suite, and the suite finds each fault of each one.
- **Rule 2 is true.** The pilot uses 1/41, 1/45 and 1/59 of the resident memory of Node.js.
- **Rule 3 is true.** The pilot uses 1/12 of the CPU time at 100 requests a second, and 1/9 at 1,000.

One computer and three runs gave these numbers. The differences are much larger than the ranges of the runs. The pilot has small answers and no data, thus the numbers show the cost of the service layer only.

### The decision

**The services of today stay with Node.js.** Rust passes the first three rules. The fourth one is false for one service of this table, and it has no proof for the other one.

| Service | Rule 4 | Decision |
| --- | --- | --- |
| `packages/reference` | False: it needs the MongoDB driver | Node.js |
| The larger service of the memory table | No proof: this document has no count of its copies for each computer | Node.js, until a count of its copies shows that its memory sets their number. Its loaded code is the first part to make smaller |

A new service that passes rule 4 can start from the pilot. An agent with one copy on each computer is an example. Add that service to the table first, with its count of copies.
