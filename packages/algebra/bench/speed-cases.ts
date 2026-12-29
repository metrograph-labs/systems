/**
 * The cases of the speed gate of this package: the timers, the clocks and the transitions that other packages call most.
 * Each case loads the source from a checkout, so one script times the base commit and the head. The inputs have seeds,
 * so each child gets the same values.
 *
 * The harness times functions with no promise. Thus the cases start and cancel the timers of the platform, and they fire
 * only the timers of a fake clock.
 */
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { SpeedArm, SpeedCase } from "@mark1russell7/rigor-bench/speed-gate";
import { canonicalJson, random, sha256Hex } from "@mark1russell7/rigor-generators";
import type { Machine } from "../src/machine.ts";

type Algebra = typeof import("../src/algebra.ts");
type ClockEntry = typeof import("../src/clock.ts");
type Run = typeof import("../src/run.ts");

/** The folder of the package in a checkout of the repository. */
const FOLDER = join("packages", "algebra");

/** This function loads a module of the package from its folder in a checkout. */
const load = async <T>(folder: string, file: string): Promise<T> => (await import(pathToFileURL(join(folder, "src", file)).href)) as T;

/** This function gives the arm of a call. The hash is the hash of the result, so two children of one arm must give the same result. */
const armOf = (run: () => unknown): SpeedArm => ({ run, hash: sha256Hex(canonicalJson(run())) });

/** A client connection: a keepalive ping, a time limit for its answer, and a backoff before each new connection. */
export const CONNECTION: Machine = {
  format: "mark1russell7.machine/1",
  id: "example.machine.speed",
  title: "A client connection with a keepalive and a backoff",
  layer: "self",
  version: "1.0.0",
  sources: [{ ref: "the speed gate", rung: "derived" }],
  states: { closed: { initial: true }, open: {}, waiting: {} },
  events: {
    connected: { kind: "rx" },
    pong: { kind: "rx" },
    ping: { kind: "timer" },
    timeout: { kind: "timer" },
    retry: { kind: "timer" },
    lost: { kind: "rx" },
  },
  knobs: {
    interval: { key: "interval", scope: "connection", unit: "s", default: 25 },
    limit: { key: "limit", scope: "connection", unit: "ms", default: 5000 },
    base: { key: "base", scope: "connection", unit: "ms", default: 100 },
  },
  timers: {
    ping: { duration: { knob: "interval", unit: "s" }, arms: ["enter:open"], cancels: ["lost"], fires: "ping" },
    answer: { duration: { knob: "limit", unit: "ms" }, arms: ["ping"], cancels: ["pong", "lost"], fires: "timeout" },
    retry: {
      duration: { expr: "base * pow(2, fired)", unit: "ms" },
      arms: ["lost", "timeout"],
      cancels: ["connected"],
      fires: "retry",
      backoff: { resets: ["connected"] },
    },
  },
  transitions: [
    { id: "speed.connected", from: "closed", to: "open", on: "connected" },
    { id: "speed.ping", from: "open", to: "waiting", on: "ping" },
    { id: "speed.pong", from: "waiting", to: "open", on: "pong" },
    { id: "speed.timeout", from: "waiting", to: "closed", on: "timeout" },
    { id: "speed.retry", from: "closed", to: "closed", on: "retry" },
    { id: "speed.lost", from: "*", to: "closed", on: "lost" },
  ],
};

/** One step of a connection: the wait on the clock, and the event that comes after it. */
export interface Step {
  readonly wait: number;
  readonly event: string;
}

/** This function gives `count` seeded steps. Most of them keep the connection open, and some of them lose it. */
export const stepsOf = (count: number): Step[] => {
  const r = random("algebra/speed/steps");
  return Array.from({ length: count }, () => ({ wait: r.int(1, 30_000), event: r.pick(["pong", "pong", "pong", "connected", "connected", "lost"]) }));
};

/** The zones of the local times: one with no clock change, two with a clock change, and one with half an hour. */
const ZONES = ["UTC", "Europe/Zurich", "America/New_York", "Asia/Kolkata"] as const;

/** The cases by id, from the folder of the package. The tests use this form, because a mutation run copies only that folder. */
export const PACKAGE_CASES: Readonly<Record<string, SpeedCase>> = {
  "run a connection with three timers through 300 events": async (folder) => {
    const { fakeClock } = await load<ClockEntry>(folder, "clock.ts");
    const { runMachine } = await load<Run>(folder, "run.ts");
    const steps = stepsOf(300);
    return armOf(() => {
      const clock = fakeClock();
      const taken: Record<string, number> = {};
      const run = runMachine(CONNECTION, { clock, onTransition: ({ on }) => (taken[on] = (taken[on] ?? 0) + 1) });
      for (const { wait, event } of steps) {
        clock.tick(wait);
        run.send(event);
      }
      run.stop();
      return { taken, state: run.state, at: clock.now() };
    });
  },
  "take 20000 transitions": async (folder) => {
    const { transitionOn } = await load<Algebra>(folder, "algebra.ts");
    const r = random("algebra/speed/transitions");
    const events = Array.from({ length: 20_000 }, () => r.pick(["connected", "ping", "pong", "timeout", "lost"]));
    return armOf(() => {
      const count: Record<string, number> = {};
      let state = "closed";
      for (const event of events) {
        const next = transitionOn(CONNECTION, state, event);
        if (next === undefined) continue;
        state = next.to;
        count[next.id] = (count[next.id] ?? 0) + 1;
      }
      return { count, state };
    });
  },
  "start and cancel 5000 timers of the platform": async (folder) => {
    const { realClock } = await load<ClockEntry>(folder, "clock.ts");
    const r = random("algebra/speed/timers");
    const waits = Array.from({ length: 5000 }, () => r.int(60_000, 600_000));
    let fired = 0;
    return armOf(() => {
      const cancels = waits.map((ms) => realClock.after(ms, () => (fired += 1)));
      for (const cancel of cancels) cancel();
      return { started: cancels.length, fired };
    });
  },
  "read the local time of 1000 instants in four zones": async (folder) => {
    const { localTime } = await load<ClockEntry>(folder, "clock.ts");
    const r = random("algebra/speed/instants");
    const instants = Array.from({ length: 1000 }, () => Date.UTC(2026, 0, 1) + r.int(0, 365 * 24 * 60) * 60_000);
    return armOf(() => instants.map((at, i) => localTime(at, ZONES[i % ZONES.length]!)));
  },
};

/** The cases by id. Each case takes the root of a checkout of the repository. */
export const CASES: Readonly<Record<string, SpeedCase>> = Object.fromEntries(
  Object.entries(PACKAGE_CASES).map(([id, make]): [string, SpeedCase] => [id, (root) => make(join(root, FOLDER))]),
);
