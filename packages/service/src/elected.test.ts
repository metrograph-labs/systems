// The arbiter of the kind `elected`: three hosts keep its log. Each answer waits for a majority, a new writer has each
// decision of the old one, and the claims of a silent owner go back only after the owner stopped its jobs.

import type { Clock } from "@mark1russell7/automata/clock";
import { fakeWallClock } from "@mark1russell7/automata/clock";
import { replay, type Transition } from "@mark1russell7/automata/replay";
import { seedOf } from "@mark1russell7/rigor-generators";
import { captureTelemetry, type OwnSdkTelemetryCapture } from "@mark1russell7/rigor-testkit/otel";
import { SpanStatusCode } from "@opentelemetry/api";
import { afterEach, describe, expect, it } from "vitest";
import type { AuthorityEvent, AuthorityRecord, Lease } from "./authority.ts";
import { AUTHORITY_MACHINES, leaseProblems, memoryLog, needsAgreement, openAuthority } from "./authority.ts";
import type { Elected, ElectedOptions, HolderRecord, StopReason, VoterDisk } from "./elected.ts";
import { claimHolder, memoryDisk, openElected } from "./elected.ts";
import { NAMES, type Name, netOf } from "./elected-fixture.ts";
import { seeded } from "./fakes.ts";
import { authorityMetrics, electedMetrics, tracedElected } from "./otel.ts";

const LIFE = { ttl: 4_000, grace: 1_000 };
const treeOf = (arbiter: Lease["arbiter"]): Lease => ({
  id: "group",
  size: { vms: 12 },
  holder: "group",
  arbiter,
  children: NAMES.map((name) => ({ id: `box-${name}`, size: { vms: 4 }, holder: name, machine: name, children: [] })),
});
const TREE = treeOf({ kind: "elected", voters: NAMES });

interface Cluster {
  readonly net: ReturnType<typeof netOf>;
  readonly hosts: Record<Name, Elected>;
  readonly disks: Record<Name, VoterDisk<AuthorityEvent>>;
  readonly records: AuthorityRecord[];
  readonly transitions: Transition[];
  readonly epochs: [Name, number | undefined][];
  writers(): Name[];
  /** This function moves the clock in small steps until one host is the writer, and gives it. */
  writer(): Promise<Elected>;
  run<T>(ms: number, work: Promise<T>): Promise<T>;
}

const clusterOf = (seed: readonly AuthorityEvent[] = [], own: Partial<ElectedOptions> = {}): Cluster => {
  const net = netOf();
  const wall = fakeWallClock(1_000_000, net.clock);
  const [records, transitions, epochs]: [AuthorityRecord[], Transition[], [Name, number | undefined][]] = [[], [], []];
  const hosts = {} as Record<Name, Elected>;
  const disks = Object.fromEntries(NAMES.map((name) => [name, memoryDisk(seed)])) as Record<Name, VoterDisk<AuthorityEvent>>;
  for (const name of NAMES) {
    hosts[name] = openElected({
      tree: TREE,
      lease: "group",
      process: name,
      disk: disks[name],
      send: net.send(name, (to) => hosts[to as Name].voter),
      claims: LIFE,
      clock: net.clock,
      wall,
      random: seeded(seedOf(`elected/${name}`)),
      record: (record) => records.push(record),
      onTransition: (each) => transitions.push(each),
      onEpoch: (epoch) => epochs.push([name, epoch]),
      ...own,
    });
    hosts[name].start();
  }
  const writers = (): Name[] => NAMES.filter((name) => hosts[name].epoch() !== undefined);
  return {
    net,
    hosts,
    disks,
    records,
    transitions,
    epochs,
    writers,
    writer: async () => {
      for (let step = 0; step < 1_000 && writers().length === 0; step += 1) await net.clock.advance(10);
      return hosts[writers()[0]!];
    },
    run: async (ms, work) => {
      for (let left = ms; left > 0; left -= 10) await net.clock.advance(10);
      return work;
    },
  };
};

describe("the kind elected", () => {
  it("is a record with three or more voters, each on its own machine", () => {
    expect(leaseProblems(TREE)).toEqual([]);
    expect(needsAgreement(TREE.arbiter!)).toBe(true);
    for (const voters of [["a", "b"], ["a", "b", "b"]]) expect(leaseProblems(treeOf({ kind: "elected", voters })).map((finding) => finding.rule)).toEqual(["voters"]);
    const options = { lease: "group", process: "a", disk: memoryDisk<AuthorityEvent>(), send: () => undefined, claims: LIFE };
    expect(() => openElected({ ...options, tree: treeOf({ kind: "local", at: "a" }) })).toThrow(RangeError);
    expect(() => openElected({ ...options, tree: TREE, process: "x" })).toThrow(RangeError);
    expect(() => openElected({ ...options, tree: TREE, claims: { ttl: 0, grace: 0 } })).toThrow(RangeError);
  });

  it("keeps the log and the events of a dedicated arbiter", async () => {
    const old = memoryLog();
    const primary = openAuthority({ tree: treeOf({ kind: "dedicated", primary: "a", standby: ["b"], promote: "by-hand" }), lease: "group", process: "a", log: old });
    primary.start();
    primary.grant("group", "box-a", { vms: 5 });
    primary.claim("job-1", "a");
    const cluster = clusterOf([...old.entries()].map((entry) => entry.event));
    expect(cluster.hosts.c.state()).toMatchObject({ epoch: 1, writer: "a", head: 3 });
    const writer = await cluster.writer();
    expect(writer.epoch()).toBe(2);
    const state = writer.state();
    expect(state.grants.get("group")?.get("box-a")).toEqual({ vms: 5 });
    expect(state.claims.get("job-1")).toEqual({ job: "job-1", owner: "a", epoch: 1, seq: 3 });
    expect(await cluster.run(100, writer.grant("group", "box-b", { vms: 9 }))).toMatchObject({ ok: false, refusal: { kind: "no-fit" } });
  });

  it("gives an answer only after a majority has the event, and each voter gets it", async () => {
    const cluster = clusterOf();
    const writer = await cluster.writer();
    let answer: unknown;
    const work = writer.grant("group", "box-a", { vms: 4 }).then((result) => (answer = result));
    await cluster.net.clock.advance(4);
    expect(answer).toBeUndefined();
    expect(cluster.records.filter((record) => record.kind === "grant")).toEqual([]);
    await cluster.run(150, work);
    expect(answer).toMatchObject({ ok: true, epoch: 1, frame: { child: "box-a", epoch: 1, size: { vms: 4 } } });
    expect(cluster.records.filter((record) => record.kind === "grant")).toHaveLength(1);
    for (const name of NAMES) expect(cluster.hosts[name].state().grants.get("group")?.get("box-a")).toEqual({ vms: 4 });
    const standby = cluster.hosts[NAMES.find((name) => name !== writer.process)!];
    expect(await standby.grant("group", "box-a", { vms: 1 })).toEqual({ ok: false, refusal: { kind: "not-writer", writer: writer.process } });
    expect(await standby.renew("a")).toBeUndefined();
    expect(standby.read("box-a")).toBe("frozen");
    expect([...writer.boxes().values()]).toEqual(["live", "live", "live"]);
  });

  it("gives the lease to another host when the writer is alone, and no decision is lost", async () => {
    const cluster = clusterOf();
    const old = await cluster.writer();
    await cluster.run(200, old.claim("job-1", "a"));
    cluster.net.apart.add(old.process);
    const open = old.claim("job-2", "a");
    const renewed = old.renew("a");
    const seen = new Set<string>();
    for (let step = 0; step < 500; step += 1) {
      await cluster.net.clock.advance(10);
      expect(cluster.writers().length).toBeLessThanOrEqual(1);
      for (const name of cluster.writers()) seen.add(name);
    }
    expect(await open).toEqual({ ok: false, refusal: { kind: "open", epoch: 1 } });
    expect(await renewed).toBeUndefined();
    expect(seen.size).toBe(2);
    const next = await cluster.writer();
    expect(next.epoch()).toBe(2);
    expect(next.state().claims.has("job-1")).toBe(true);
    expect(await cluster.run(200, next.claim("job-1", "b"))).toEqual({ ok: false, refusal: { kind: "claimed", job: "job-1", owner: "a" } });
    cluster.net.apart.clear();
    await cluster.run(500, Promise.resolve());
    expect(old.state().writer).toBe(next.process);
    expect(old.state().claims.has("job-2")).toBe(false);
    expect(cluster.epochs).toEqual([[old.process, 1], [old.process, undefined], [next.process, 2]]);
    expect(replay(AUTHORITY_MACHINES.voter, cluster.transitions, { machine: AUTHORITY_MACHINES.voter.id })).toEqual([]);
    expect(replay(AUTHORITY_MACHINES.writer, cluster.transitions, { machine: AUTHORITY_MACHINES.writer.id })).toEqual([]);
  });

  it("gives the same claim to the same owner, and ends it only for that owner", async () => {
    const cluster = clusterOf();
    const writer = await cluster.writer();
    const first = await cluster.run(200, writer.claim("job", "a"));
    expect(await cluster.run(200, writer.claim("job", "a"))).toEqual(first);
    expect(cluster.records.filter((record) => record.kind === "claim")).toHaveLength(1);
    expect(await cluster.run(200, writer.release("job", "b"))).toMatchObject({ ok: false, refusal: { kind: "claimed", owner: "a" } });
    const { seq } = first as { readonly seq: number };
    expect(await cluster.run(200, writer.release("job", "a", seq))).toMatchObject({ ok: true });
    // a late copy of the release does not end the next claim of the same owner
    expect(await cluster.run(200, writer.claim("job", "a"))).toMatchObject({ ok: true });
    expect(await cluster.run(200, writer.release("job", "a", seq))).toMatchObject({ ok: false, refusal: { kind: "claimed", owner: "a" } });
    expect(await cluster.run(200, writer.release("job", "a"))).toMatchObject({ ok: true });
    expect(await cluster.run(200, writer.claim("job", "b"))).toMatchObject({ ok: true, claim: { owner: "b" } });
  });
});

describe("the claims of an owner that is silent", () => {
  /** This function gives an owner on `clock`, and the times at which it stopped its jobs. */
  const ownerOf = (cluster: Cluster, writer: Elected, clock: Clock, up: () => boolean) => {
    const stops: [string, StopReason, number][] = [];
    const records: HolderRecord[] = [];
    const holder = claimHolder({
      owner: "a",
      ttl: LIFE.ttl,
      clock,
      renew: async () => (up() ? (await writer.renew("a"))?.map((claim) => claim.job) : Promise.reject(new Error("the link is cut"))),
      stop: (job, reason) => stops.push([job, reason, cluster.net.clock.now()]),
      record: (record) => records.push(record),
    });
    return { holder, stops, records };
  };

  it("go back after the owner stopped its jobs, and not before", async () => {
    const cluster = clusterOf();
    const writer = await cluster.writer();
    let up = true;
    const { holder, stops, records } = ownerOf(cluster, writer, cluster.net.clock, () => up);
    const asked = cluster.net.clock.now();
    expect(await cluster.run(200, writer.claim("job", "a"))).toMatchObject({ ok: true });
    expect(holder.add("job", asked)).toBe(true);
    // the renewals hold the claim for longer than its life
    await cluster.run(20_000, Promise.resolve());
    expect(stops).toEqual([]);
    expect(writer.expired()).toEqual([]);
    expect(await writer.takeBack("a")).toEqual({ ok: false, refusal: { kind: "renewed", owner: "a" } });
    up = false;
    let expired: number | undefined;
    for (let step = 0; step < 1_000 && expired === undefined; step += 1) {
      await cluster.net.clock.advance(10);
      if (writer.expired().includes("a")) expired = cluster.net.clock.now();
    }
    expect(stops).toEqual([["job", "silence", expect.any(Number)]]);
    expect(stops[0]![2]).toBeLessThanOrEqual(expired! - LIFE.grace);
    expect(records.slice(-2)).toEqual([
      { kind: "renewal", owner: "a", ok: false },
      { kind: "stop", owner: "a", job: "job", reason: "silence" },
    ]);
    expect(await cluster.run(200, writer.takeBack("a"))).toMatchObject({ ok: true, jobs: ["job"] });
    expect(await cluster.run(200, writer.claim("job", "b"))).toMatchObject({ ok: true });
    holder.close();
  });

  it("stay for a full life after an election, because the new writer knows no renewal", async () => {
    const cluster = clusterOf();
    const old = await cluster.writer();
    await cluster.run(3_900, old.claim("job", "x"));
    cluster.net.apart.add(old.process);
    await cluster.run(1_000, Promise.resolve());
    const next = await cluster.writer();
    const began = cluster.net.clock.now();
    await cluster.run(LIFE.ttl + LIFE.grace - 200, Promise.resolve());
    expect(next.expired()).toEqual([]);
    await cluster.run(400, Promise.resolve());
    expect(next.expired()).toEqual(["x"]);
    expect(cluster.net.clock.now() - began).toBeGreaterThan(LIFE.ttl);
  });

  it("stop at a job that the arbiter gave away, and a late answer starts no job", async () => {
    const { clock } = netOf();
    const stops: [string, StopReason][] = [];
    const holder = claimHolder({ owner: "a", ttl: 900, clock, renew: () => Promise.resolve(["kept"]), stop: (job, reason) => stops.push([job, reason]) });
    expect(holder.add("kept", 0)).toBe(true);
    expect(holder.add("away", 0)).toBe(true);
    await clock.advance(350);
    expect(stops).toEqual([["away", "lost"]]);
    await clock.advance(5_000);
    expect(holder.jobs()).toEqual(["kept"]);
    expect(holder.add("late", clock.now() - 900)).toBe(false);
    holder.remove("kept");
    holder.close();
    expect(holder.add("closed", clock.now())).toBe(false);
    expect(() => claimHolder({ owner: "a", ttl: 100, every: 100, renew: () => Promise.resolve([]), stop: () => undefined })).toThrow(RangeError);
  });
});

describe("the telemetry of an elected arbiter", () => {
  const captures: OwnSdkTelemetryCapture[] = [];
  afterEach(async () => {
    for (const made of captures.splice(0)) await made.shutdown();
  });

  it("gives a span to each action, and counts the elections, the decisions, the claims and the stops", async () => {
    const telemetry = captureTelemetry();
    captures.push(telemetry);
    const meter = telemetry.meterProvider.getMeter("elected-test");
    const meters = electedMetrics(meter);
    const cluster = clusterOf([], { record: authorityMetrics(meter).record, recordVoter: meters.recordVoter });
    const writer = tracedElected(await cluster.writer(), { tracer: telemetry.tracerProvider.getTracer("elected-test") });
    await cluster.run(100, writer.claim("job", "a"));
    await cluster.run(100, writer.renew("a"));
    // the traced handle passes the position of the claim
    expect(await cluster.run(100, writer.release("job", "a", 999))).toMatchObject({ ok: false });
    await cluster.run(100, writer.takeBack("a"));
    cluster.net.apart.add(writer.process);
    await cluster.run(3_000, writer.grant("group", "box-a", { vms: 1 }));
    meters.recordHolder({ kind: "renewal", owner: "a", ok: false });
    meters.recordHolder({ kind: "stop", owner: "a", job: "job", reason: "silence" });
    meters.recordVoter({ kind: "dropped", group: "group", process: "a", why: "seed" });
    expect((await telemetry.spans()).map((span) => [span.name, span.attributes["authority.outcome"], span.status.code])).toEqual([
      ["authority claim", "kept", SpanStatusCode.UNSET],
      ["authority renew", "kept", SpanStatusCode.UNSET],
      ["authority release", "claimed", SpanStatusCode.UNSET],
      ["authority take-back", "renewed", SpanStatusCode.UNSET],
      ["authority grant", "open", SpanStatusCode.ERROR],
    ]);
    const points = (await telemetry.metricPoints()).map((point) => [point.name, point.attributes]);
    for (const point of [
      ["authority.epochs", { "authority.kind": "elected", "authority.reason": "elected" }],
      ["authority.claims", { "authority.kind": "elected", "authority.action": "claim" }],
      ["authority.voter.changes", { "authority.voter.role": "leader" }],
      ["authority.voter.decision.duration", { "authority.outcome": "kept" }],
      ["authority.voter.decision.duration", { "authority.outcome": "open" }],
      ["authority.voter.dropped", { "error.type": "seed" }],
      ["authority.holder.renewals", { "authority.outcome": "failed" }],
      ["authority.holder.stops", { "error.type": "silence" }],
    ])
      expect(points).toContainEqual(point);
  });
});
