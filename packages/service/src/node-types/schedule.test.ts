import { fakeWallClock } from "@mark1russell7/automata/clock";
import type { OwnSdkTelemetryCapture } from "@mark1russell7/rigor-testkit/otel";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { context } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { afterEach, describe, expect, it } from "vitest";
import type { AuthorityLog, Lease } from "../authority.ts";
import { memoryLog, openAuthority } from "../authority.ts";
import type { Elected } from "../elected.ts";
import { memoryDisk, openElected } from "../elected.ts";
import { NAMES, netOf } from "../elected-fixture.ts";
import { GRAPH_FORMAT } from "../graph.ts";
import type { NodeType, RunGraphOptions, RunnableGraph } from "../graph-runner.ts";
import { checkGraph, defineType, runGraph, typeRegistry } from "../graph-runner.ts";
import { fakeClock, fakeProcess, testLogger } from "../testing.ts";
import type { AuthorityLease, ScheduleEvent, ScheduleHandle } from "./schedule.ts";
import { authorityLeaseType, scheduleType } from "./schedule.ts";

const captures: Array<() => Promise<void>> = [];
/** This function captures the telemetry of the program, with the global providers of the API, until the end of the test. */
const capture = (): OwnSdkTelemetryCapture => {
  const made = captureTelemetry();
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  const remove = made.register();
  captures.push(async () => {
    remove();
    await made.shutdown();
  });
  return made;
};
afterEach(async () => {
  for (const end of captures.splice(0)) await end();
  context.disable();
});

const s = (value: number) => ({ value, unit: "s" }) as const;
const EPOCH = Date.parse("2026-05-04T00:00:00Z");

/** A node type whose readiness check follows a switch. */
const switchType = (state: { up: boolean }): NodeType =>
  defineType({
    type: "switch",
    role: "resource",
    config: { type: "object", additionalProperties: false },
    create: () => state,
    checks: () => [{ name: "up", gates: "readiness", poll: { interval: s(1), jitter: 0, timeout: s(1) }, failAfter: 1, run: () => (state.up ? undefined : { outcome: "failed", reason: "off" }) as never }],
  }) as unknown as NodeType;

const graphOf = (config: Readonly<Record<string, unknown>>, more: ReadonlyArray<Readonly<Record<string, unknown>>> = [], dependencies: Readonly<Record<string, unknown>> = {}): RunnableGraph =>
  ({
    format: GRAPH_FORMAT,
    name: "jobs",
    nodes: [...more, { id: "job", type: "schedule", timeout: s(10), ...config, dependencies }],
  }) as unknown as RunnableGraph;

type Job = ScheduleEvent & { readonly node: string; readonly deps: Readonly<Record<string, unknown>> };

const rig = async (graph: RunnableGraph, handler: (job: Job) => unknown = () => undefined, options: { readonly types?: readonly NodeType[]; readonly telemetry?: RunGraphOptions["telemetry"]; readonly clock?: ReturnType<typeof fakeClock> } = {}) => {
  const clock = options.clock ?? fakeClock();
  const wall = fakeWallClock(EPOCH, clock);
  const rounds: Array<{ readonly at: number; readonly instant: number; readonly epoch: number | null }> = [];
  const logger = testLogger();
  const run = runGraph(graph, {
    types: [scheduleType({ wall }) as unknown as NodeType, ...(options.types ?? [])],
    handlers: {
      job: ((job: Job) => {
        rounds.push({ at: wall.now() - EPOCH, instant: job.instant - EPOCH, epoch: job.epoch });
        return handler(job);
      }) as never,
    },
    clock,
    random: () => 0.5,
    process: fakeProcess(),
    logger,
    telemetry: options.telemetry ?? false,
  });
  const pass = async (time: number): Promise<void> => {
    for (let left = time; left > 0; left -= 250) await clock.advance(Math.min(left, 250));
  };
  return { run, clock, wall, rounds, logger, pass };
};

const sleep = (clock: ReturnType<typeof fakeClock>, time: number): Promise<void> => new Promise((resolve) => void clock.after(time, resolve));

describe("the node type schedule (SYS-177)", () => {
  it("is a loop, a fixed rate or a cron job, by its config", async () => {
    const clocks = [fakeClock(), fakeClock(), fakeClock()] as const;
    const slow = (clock: ReturnType<typeof fakeClock>) => () => sleep(clock, 1000);
    const end = await rig(graphOf({ period: s(5) }), slow(clocks[0]), { clock: clocks[0] });
    const start = await rig(graphOf({ period: s(5), from: "start" }), slow(clocks[1]), { clock: clocks[1] });
    const cron = await rig(graphOf({ cron: "30 9 * * *", zone: "Europe/Zurich" }), slow(clocks[2]), { clock: clocks[2] });
    for (const each of [end, start]) await each.pass(20_000);
    await cron.clock.advance(1000);
    await cron.clock.advance(48 * 3_600_000);
    const gaps = (rounds: readonly { readonly at: number }[]) => rounds.slice(1).map(({ at }, index) => at - rounds[index]!.at);
    expect(gaps(end.rounds)).toEqual([6000, 6000, 6000]);
    expect(gaps(start.rounds)).toEqual([5000, 5000, 5000, 5000]);
    // 09:30 in the summer time of the zone is 07:30 in UTC, and the instant is exact
    expect(cron.rounds.map(({ instant }) => instant / 3_600_000)).toEqual([7.5, 31.5]);
  });

  it("gives the handler its dependencies and starts the next round at once after more", async () => {
    const state = { up: true };
    let left = 3;
    const seen: unknown[] = [];
    const { pass, rounds } = await rig(
      graphOf({ period: s(60) }, [{ id: "store", type: "switch" }], { store: "store" }),
      ({ deps, node, failures, lane }) => {
        seen.push([node, deps["store"], failures, lane]);
        left -= 1;
        return left > 0 ? "more" : undefined;
      },
      { types: [switchType(state)] },
    );
    await pass(3000);
    expect(rounds).toHaveLength(3);
    expect(seen[0]).toEqual(["job", state, 0, 0]);
  });

  it("starts no round while a hard dependency is down, records the cause, and goes on when it comes back", async () => {
    const state = { up: true };
    const telemetry = capture();
    const { pass, rounds, run } = await rig(graphOf({ period: s(2), from: "start" }, [{ id: "store", type: "switch" }], { store: "store" }), () => undefined, { types: [switchType(state)], telemetry: { env: {} } });
    await pass(6000);
    const before = rounds.length;
    expect(before).toBeGreaterThanOrEqual(2);
    state.up = false;
    await pass(2000);
    const down = rounds.length;
    await pass(10_000);
    expect(rounds).toHaveLength(down);
    state.up = true;
    await pass(6000);
    expect(rounds.length).toBeGreaterThan(down);
    // the rounds keep the grid through the pause
    for (const { at } of rounds) expect((at - rounds[0]!.at) % 2000).toBe(0);
    const points = await telemetry.metricPoints();
    expect(points).toContainEqual(expect.objectContaining({ name: "loop.skipped", attributes: expect.objectContaining({ "loop.name": "job", "loop.skip.cause": "not admitted" }) as unknown }));
    void run.stop();
    await pass(10_000);
  });

  it("gives each round a span with the name of the node, and a failed round has the status of an error", async () => {
    const telemetry = capture();
    let count = 0;
    const { pass, logger } = await rig(
      graphOf({ period: s(2), backoff: { base: 500, factor: 2 } }),
      () => {
        count += 1;
        if (count === 2) throw new TypeError("the job broke");
      },
      { telemetry: { env: {} } },
    );
    await pass(6000);
    const spans = (await telemetry.spans()).filter((span) => span.name === "job round");
    expect(spans.length).toBeGreaterThanOrEqual(3);
    expect(spans[0]!.attributes).toMatchObject({ "loop.name": "job", "loop.lane": 0, "loop.round": 1 });
    expect(spans[1]!.attributes).toMatchObject({ "error.type": "TypeError" });
    expect(logger.entries.filter(({ message }) => message === "a round of a schedule failed")).toHaveLength(1);
    expect(logger.entries.filter(({ message }) => message === "a schedule operates again after failures")).toHaveLength(1);
  });

  it("with the overlap allow, starts rounds side by side up to the lanes", async () => {
    const clock = fakeClock();
    let most = 0;
    let now = 0;
    const { pass, rounds } = await rig(
      graphOf({ period: s(1), from: "start", overlap: "allow", lanes: 2 }),
      async () => {
        now += 1;
        most = Math.max(most, now);
        await sleep(clock, 2500);
        now -= 1;
      },
      { clock },
    );
    await pass(9000);
    expect(most).toBe(2);
    expect(rounds.length).toBeGreaterThan(4);
  });

  it("the drain waits for the round in flight and starts no other, and a round past the cap gets the abort", async () => {
    for (const ends of [true, false]) {
      const clock = fakeClock();
      const reasons: unknown[] = [];
      const { pass, rounds, run } = await rig(
        graphOf({ period: s(1), from: "start", overlap: "queue", timeout: { value: "infinite", unit: "s" }, run: { caps: { drain: s(4) } } }),
        ({ signal }) =>
          new Promise<void>((resolve) => {
            const cut = (): void => {
              reasons.push(signal.reason);
              resolve();
            };
            signal.addEventListener("abort", cut);
            if (ends)
              clock.after(2500, () => {
                signal.removeEventListener("abort", cut);
                resolve();
              });
          }),
        { clock },
      );
      await pass(2000);
      const before = rounds.length;
      expect(before).toBe(1);
      void run.stop();
      await pass(20_000);
      expect(await run.done).toBe(0);
      expect(rounds).toHaveLength(before);
      expect(reasons).toHaveLength(ends ? 0 : 1);
    }
  });

  it("starts a round at a wake, and not when the node refuses it", async () => {
    const state = { up: true };
    const { pass, rounds, run } = await rig(graphOf({ period: s(600), first: s(600) }, [{ id: "store", type: "switch" }], { store: "store" }), () => undefined, { types: [switchType(state)] });
    await pass(1000);
    const job = run.value("job") as ScheduleHandle;
    expect(rounds).toHaveLength(0);
    expect(job.wake()).toBe(true);
    await pass(250);
    expect(rounds).toHaveLength(1);
    expect(job.inFlight).toBe(0);
    state.up = false;
    await pass(2000);
    expect(job.wake()).toBe(false);
  });

  it("refuses a config that has two meanings or none", () => {
    const problems = (config: Readonly<Record<string, unknown>>): string => {
      const result = checkGraph(graphOf(config), { types: typeRegistry([scheduleType() as unknown as NodeType]), handlers: ["job"] });
      return JSON.stringify(result);
    };
    expect(problems({ period: s(1) })).not.toContain("a schedule");
    expect(problems({})).toContain("give one of the two");
    expect(problems({ period: s(1), cron: "* * * * *" })).toContain("give one of the two");
    expect(problems({ period: s(1), zone: "UTC" })).toContain("a zone is for a cron expression");
    expect(problems({ cron: "* * * * *", from: "end" })).toContain("remove the from end");
    expect(problems({ cron: "* * *" })).toContain("is not correct");
    expect(problems({ period: s(1), overlap: "queue" })).toContain("remove the overlap");
    expect(problems({ period: s(1), missed: "all" })).toContain("remove the missed");
    expect(problems({ period: s(1), from: "start", overlap: "allow" })).toContain("needs lanes");
    expect(problems({ period: s(1), from: "start", lanes: 2 })).toContain("more lanes than 1");
    expect(problems({ period: s(0), from: "start" })).toContain("above zero");
  });
});

/** Two processes on two machines, with one log: one schedule in each. */
const TREE: Lease = {
  id: "nightly",
  size: { slots: 1 },
  holder: "jobs",
  arbiter: { kind: "dedicated", primary: "a", standby: ["b"], promote: "by-hand" },
  children: [
    { id: "one", size: { slots: 1 }, holder: "jobs", machine: "a", children: [] },
    { id: "two", size: { slots: 0 }, holder: "jobs", machine: "b", children: [] },
  ],
};

describe("a schedule with a lease (SYS-177)", () => {
  const replica = (process: string, log: AuthorityLog, clock: ReturnType<typeof fakeClock>, handler?: (job: Job) => unknown) =>
    rig(graphOf({ period: s(1), from: "start" }, [{ id: "turn", type: "authority-lease" }], { lease: "turn" }), handler, {
      clock,
      types: [authorityLeaseType({ open: () => openAuthority({ tree: TREE, lease: "nightly", process, log, clock, wall: { now: () => EPOCH } }) }) as unknown as NodeType],
    });

  it("operates the rounds in one replica only, and a promote moves them with a higher epoch", async () => {
    const clock = fakeClock();
    const log = memoryLog();
    const a = await replica("a", log, clock);
    const b = await replica("b", log, clock);
    await a.pass(5000);
    expect(a.rounds.length).toBeGreaterThan(3);
    expect(a.rounds.every(({ epoch }) => epoch === 1)).toBe(true);
    // the standby is ready, and it starts no round
    expect(b.run.health("job")).toMatchObject({ health: "ready" });
    expect(b.rounds).toEqual([]);
    const before = a.rounds.length;
    expect((b.run.value("turn") as AuthorityLease).authority.promote()).toMatchObject({ ok: true, epoch: 2 });
    await a.pass(5000);
    expect(a.rounds).toHaveLength(before);
    expect(b.rounds.length).toBeGreaterThan(3);
    expect(b.rounds.every(({ epoch }) => epoch === 2)).toBe(true);
    expect((a.run.value("turn") as AuthorityLease).held()).toBeNull();
  });

  it("moves the rounds to another replica with an elected arbiter, and no person promotes it", async () => {
    const net = netOf();
    const { clock } = net;
    const hosts = {} as Record<string, Elected>;
    const tree: Lease = { ...TREE, arbiter: { kind: "elected", voters: NAMES } };
    const made = await Promise.all(
      NAMES.map((name, index) =>
        rig(graphOf({ period: s(1), from: "start" }, [{ id: "turn", type: "authority-lease" }], { lease: "turn" }), undefined, {
          clock,
          types: [
            authorityLeaseType({
              open: () =>
                (hosts[name] = openElected({
                  tree,
                  lease: "nightly",
                  process: name,
                  disk: memoryDisk(),
                  send: net.send(name, (to) => hosts[to]?.voter),
                  claims: { ttl: 4000, grace: 1000 },
                  clock,
                  wall: { now: () => EPOCH },
                  random: () => index / 4,
                })),
            }) as unknown as NodeType,
          ],
        }),
      ),
    );
    await made[0]!.pass(6000);
    const epochs = () => made.map(({ rounds }) => [...new Set(rounds.map(({ epoch }) => epoch))]);
    // the first process has the shortest wait, thus it wins
    expect(epochs()).toEqual([[1], [], []]);
    net.apart.add("a");
    await made[0]!.pass(6000);
    expect(epochs()).toEqual([[1], [2], []]);
    net.apart.clear();
    const before = made[0]!.rounds.length;
    await made[0]!.pass(3000);
    expect(made[0]!.rounds).toHaveLength(before);
    // the stop of the graph stops the voter, thus the others take the next epoch
    void made[1]!.run.stop();
    await made[0]!.pass(6000);
    expect(hosts["b"]!.voter.role()).toBe("follower");
    expect(hosts["a"]!.epoch() ?? hosts["c"]!.epoch()).toBe(3);
  });

  it("starts no round when the log of the lease cannot answer", async () => {
    const clock = fakeClock();
    const log = memoryLog();
    let broken = false;
    const a = await replica("a", { ...log, entries: (query) => (broken ? (() => { throw new Error("the disk is gone"); })() : log.entries(query)) } as AuthorityLog, clock);
    await a.pass(3000);
    const before = a.rounds.length;
    expect(before).toBeGreaterThan(0);
    broken = true;
    await a.pass(3000);
    expect(a.rounds).toHaveLength(before);
    broken = false;
    await a.pass(3000);
    expect(a.rounds.length).toBeGreaterThan(before);
  });
});
