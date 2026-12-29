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
| `telemetry` | each metric with its kind, unit, buckets and attributes, the two spans, and the values of `error.type` |
| `machines` | eight machines as `mark1russell7.machine/1` documents: gate, latch, window, poller, exit, watchdog, loop and drain |
| `scenarios` | seven whole lives of the reference service, with what an observer outside the code sees |

A vector gives an input and its answer. The random number is part of the input, thus the generator of a language has no effect on the answer.

A scenario gives steps: wait, send a signal, make a check fail, ask a probe, send a request. It also gives the answers: the uses of the parts in their sequence, the phases, the statuses and the exit code. The time to the exit is a span. Its lower bound is a hold of the declaration, and its upper bound is the sum of the caps.

## What holds the file to the code

The test `packages/service/src/service-contract.test.ts` has two directions:

- The code gives the names, the sequences, the machines and the instruments. The test compares them with the file, thus a change of the code changes the file in the same pull request.
- A person wrote the vectors and the scenarios with their answers. The test reads them from the file and gives them to the Node.js implementation.

The test uses a fake clock, thus it is exact and fast. It does not start a process.

## What the contract does not hold

- The clients of Redis, PostgreSQL, MongoDB, RabbitMQ and gRPC. Each language has its own drivers.
- The limiters, the elections, the graph runner and the rollout. The first service in another language does not need them.
- The body of the report probe below the field `verdict`. Only its first level is in the contract.
- The tolerance of a real clock. The scenarios are exact on a fake clock. The limits for a real process come from runs in CI.

## The next slices

1. **The suite for a process.** A driver starts any program that serves the reference declaration. It sends the steps of each scenario over HTTP and signals, and it reads the metrics over OTLP. The Node.js implementation is its first subject.
2. **The pilot.** One small service in Rust, with each function of the reference declaration, passes the same suite.
3. **The comparison.** CI measures the resident memory, the start time and the CPU time of the two programs at three loads. The decision and its numbers go in this document.

The pilot starts only after the suite passes on Node.js and fails on a broken copy of it. Without that proof, a pass of the pilot shows nothing.
