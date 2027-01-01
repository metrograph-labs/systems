import { describe, expect, it } from "vitest";
import type { Cell, KernelRecord, Run } from "./cell.ts";
import { observerEnded } from "./run.ts";

// The wait of a run for the end of the socket of its observer. The tests of driver.ts and observe.ts
// have the same order of records: a message of the peer, the close of the observer, then the FIN of the peer.

const T = 10e9;
const CLIENT = "10.0.0.3:40000";
const SERVER_CELL: Cell = {
  name: "server",
  target: { image: "redis:7.4", port: 6379, ready: "Ready to accept connections" },
  sysctls: {},
  observer: "server",
  probe: { mode: "idle", keepalive: false },
  fault: "none",
  prediction: { detects: true, timer: "rx.fin", errno: "EOF", from: "peer-closed", low: { value: 0, unit: "s" }, high: { value: 1, unit: "s" } },
  runs: 1,
  environments: 1,
};

const at = (us: number, ev: string, more: object = {}): KernelRecord => ({ ev, mono: T + us * 1_000, netns: 2, cookie: 9, src: "10.0.0.2:6379", dst: CLIENT, err: 0, ...more }) as KernelRecord;
const message = (us: number, bytes = 106) => at(us, "rx", { seg: { len: { value: bytes, unit: "B" } } });
const state = (us: number, old: number, now: number) => at(us, "state", { old, new: now });
const timeWait = (us: number, x: number) => at(us, "tw_enter", { x });

const runOf = (kernel: readonly KernelRecord[], more: Partial<Run> = {}): Run => ({
  environment: 0,
  index: 0,
  events: [
    { ev: "connected", t: T - 2e6, local: CLIENT },
    { ev: "ready", t: T - 1e6 },
  ],
  fault: null,
  kernel: [state(-2_000, 3, 1), ...kernel],
  netns: 1,
  targetNetns: 2,
  lost: 0,
  ...more,
});

describe("the wait for the end of the socket of an observer", () => {
  it.each([
    ["the FIN of the peer moves the socket to CLOSE_WAIT", [state(50, 1, 8)]],
    ["the kernel reports an error", [at(50, "error", { err: 104 })]],
    ["the observer closes first after a message, and the FIN of the peer starts TIME_WAIT", [message(10), state(20, 1, 4), state(30, 4, 5), timeWait(40, 6)]],
    ["the observer closes first after a message, and the two FINs cross", [message(10), state(20, 1, 4), state(30, 4, 11)]],
  ])("ends when %s", (_, records) => {
    expect(observerEnded(SERVER_CELL, runOf(records))).toBe(true);
  });

  it.each([
    ["nothing came", []],
    ["the observer closed first, and the FIN of the peer did not come", [message(10), state(20, 1, 4), state(30, 4, 5), timeWait(40, 5)]],
    ["the observer closed with no message before it", [state(20, 1, 4), timeWait(40, 6)]],
    ["the last message came before the reply of the client", [message(-1_500), state(20, 1, 4), timeWait(40, 6)]],
    ["the FIN came to another socket", [{ ...state(50, 1, 8), cookie: 10, dst: "10.0.0.3:40001" }]],
  ])("continues when %s", (_, records) => {
    expect(observerEnded(SERVER_CELL, runOf(records))).toBe(false);
  });

  it("counts the message from the fault of the run, when it has one", () => {
    const records = [message(10), state(20, 1, 4), timeWait(40, 6)];
    expect(observerEnded(SERVER_CELL, runOf(records, { fault: { t0: T + 15_000, t1: T + 16_000 } }))).toBe(false);
    expect(observerEnded(SERVER_CELL, runOf(records, { fault: { t0: T + 5_000, t1: T + 6_000 } }))).toBe(true);
  });
});
