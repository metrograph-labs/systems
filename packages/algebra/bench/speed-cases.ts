/**
 * The cases of the speed gate of this package: the timers, the clocks and the transitions that other packages call most.
 * Each case loads the source from a checkout, so one script times the base commit and the head. The inputs have seeds,
 * so each child gets the same values.
 *
 * The harness times functions with no promise. Thus the cases fire only the timers of a fake clock and of a still platform.
 *
 * The gate has no case with the timers of the platform. Node.js takes approximately 85 % of the time of such a case, and this package
 * takes 6 %. Thus the case had a wide spread, and a loss of 2 in this package did not show. It is a record now (`RECORD_CASES`).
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

/** This function gives `count` seeded waits of 1 to 10 minutes, in milliseconds. */
const waitsOf = (count: number): number[] => {
  const r = random("algebra/speed/timers");
  return Array.from({ length: count }, () => r.int(60_000, 600_000));
};

/** A platform whose timers do no work: it counts the calls, and it fires the last timer when the case tells it to. */
interface StillPlatform {
  started: number;
  stopped: number;
  waited: number;
  fire(): void;
}

/**
 * This function runs `work` with a `setTimeout` and a `clearTimeout` that only count. Thus the time of the work is the time of this
 * package, and not of the timers of Node.js. The functions of the platform come back after the work, also after an error.
 */
const onStillPlatform = <T>(work: (platform: StillPlatform) => T): T => {
  const { setTimeout: start, clearTimeout: stop } = globalThis;
  let last = (): void => {};
  const platform: StillPlatform = { started: 0, stopped: 0, waited: 0, fire: () => last() };
  const still = {
    setTimeout: (run: () => void, ms: number): number => {
      last = run;
      platform.waited += ms;
      return (platform.started += 1);
    },
    clearTimeout: (timer: number): void => {
      if (timer === platform.started) platform.stopped += 1;
    },
  };
  Object.assign(globalThis, still);
  try {
    return work(platform);
  } finally {
    Object.assign(globalThis, { setTimeout: start, clearTimeout: stop });
  }
};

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
  "start 20000 timers on a still platform, and cancel or fire each": async (folder) => {
    const { realClock } = await load<ClockEntry>(folder, "clock.ts");
    const waits = waitsOf(20_000);
    return armOf(() =>
      onStillPlatform((platform) => {
        let fired = 0;
        const count = (): void => {
          fired += 1;
        };
        // Each timer ends before the next one starts. Thus the garbage collector has no live timers to copy.
        waits.forEach((ms, i) => {
          const cancel = realClock.after(ms, count);
          if (i % 2 === 0) cancel();
          else platform.fire();
        });
        return { fired, started: platform.started, stopped: platform.stopped, waited: platform.waited };
      }),
    );
  },
  "read the local time of 1000 instants in four zones": async (folder) => {
    const { localTime } = await load<ClockEntry>(folder, "clock.ts");
    const r = random("algebra/speed/instants");
    const instants = Array.from({ length: 1000 }, () => Date.UTC(2026, 0, 1) + r.int(0, 365 * 24 * 60) * 60_000);
    return armOf(() => instants.map((at, i) => localTime(at, ZONES[i % ZONES.length]!)));
  },
};

/**
 * The cases that are a record only, from the folder of the package. `bench/speed-gate.ts` times them after the gate and prints the
 * times. They give no outcome, because their time is mostly the time of Node.js.
 */
export const PACKAGE_RECORD_CASES: Readonly<Record<string, SpeedCase>> = {
  "start and cancel 5000 timers of the platform": async (folder) => {
    const { realClock } = await load<ClockEntry>(folder, "clock.ts");
    const waits = waitsOf(5000);
    let fired = 0;
    return armOf(() => {
      const cancels = waits.map((ms) => realClock.after(ms, () => (fired += 1)));
      for (const cancel of cancels) cancel();
      return { started: cancels.length, fired };
    });
  },
};

/** This function gives cases that take the root of a checkout of the repository, from cases that take the folder of the package. */
const fromRoot = (cases: Readonly<Record<string, SpeedCase>>): Readonly<Record<string, SpeedCase>> =>
  Object.fromEntries(Object.entries(cases).map(([id, make]): [string, SpeedCase] => [id, (root) => make(join(root, FOLDER))]));

/** The cases of the gate by id. Each case takes the root of a checkout of the repository. */
export const CASES: Readonly<Record<string, SpeedCase>> = fromRoot(PACKAGE_CASES);

/** The cases that are a record only, by id. Each case takes the root of a checkout of the repository. */
export const RECORD_CASES: Readonly<Record<string, SpeedCase>> = fromRoot(PACKAGE_RECORD_CASES);
