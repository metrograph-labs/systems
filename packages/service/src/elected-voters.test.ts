// The change of the voters of an elected arbiter: a new host takes the place of a lost one while the writer decides, and
// each event of the change is in the log, in the metrics and in a span.

import { type Transition, replay } from "@mark1russell7/algebra/replay";
import { seedOf } from "@mark1russell7/rigor-generators";
import { captureTelemetry, type OwnSdkTelemetryCapture } from "@mark1russell7/rigor-testkit/otel";
import { afterEach, describe, expect, it } from "vitest";
import type { AuthorityEvent, Lease } from "./authority.ts";
import { AUTHORITY_MACHINES, memoryLog, openAuthority } from "./authority.ts";
import { parseAuthorityEvent } from "./authority-sqlite.ts";
import type { Elected, ElectedOptions } from "./elected.ts";
import { memoryDisk, openElected } from "./elected.ts";
import { netOf } from "./elected-fixture.ts";
import { seeded } from "./fakes.ts";
import { authorityMetrics, electedMetrics, tracedElected } from "./otel.ts";

const FIRST = ["a", "b", "c"];
const TREE: Lease = {
  id: "group",
  size: { vms: 12 },
  holder: "group",
  arbiter: { kind: "elected", voters: FIRST },
  children: FIRST.map((name) => ({ id: `box-${name}`, size: { vms: 4 }, holder: name, machine: name, children: [] })),
};

/** Three voters and the new host `d`, on one fake clock. */
const clusterOf = (own: Partial<ElectedOptions> = {}) => {
  const net = netOf();
  const transitions: Transition[] = [];
  const hosts = new Map<string, Elected>();
  for (const name of [...FIRST, "d"]) {
    const host = openElected({
      tree: TREE,
      lease: "group",
      process: name,
      joins: name === "d",
      disk: memoryDisk<AuthorityEvent>(),
      send: net.send(name, (to) => hosts.get(to)?.voter),
      claims: { ttl: 4_000, grace: 1_000 },
      clock: net.clock,
      random: seeded(seedOf(`elected-voters/${name}`)),
      onTransition: (each) => transitions.push(each),
      ...own,
    });
    hosts.set(name, host);
    host.start();
  }
  const run = async <T>(ms: number, work: Promise<T>): Promise<T> => {
    for (let left = ms; left > 0; left -= 10) await net.clock.advance(10);
    return work;
  };
  const writer = async (): Promise<Elected> => {
    const find = (): Elected | undefined => [...hosts.values()].find((host) => host.epoch() !== undefined);
    for (let step = 0; step < 1_000 && find() === undefined; step += 1) await net.clock.advance(10);
    return find()!;
  };
  return { net, hosts, transitions, run, writer };
};

describe("a change of the voters of an elected arbiter", () => {
  const captures: OwnSdkTelemetryCapture[] = [];
  afterEach(async () => {
    for (const made of captures.splice(0)) await made.shutdown();
  });

  it("replaces a lost host: the claims stay, and the group survives the loss of the writer", async () => {
    const { hosts, transitions, run, writer } = clusterOf();
    const first = await writer();
    expect(await run(100, first.claim("job", "x"))).toMatchObject({ ok: true });
    const lost = FIRST.find((name) => name !== first.process)!;
    hosts.get(lost)!.stop();
    const four = [...FIRST, "d"];
    const three = four.filter((name) => name !== lost);
    expect(await run(1_000, first.changeVoters(four))).toMatchObject({ ok: true, voters: four });
    const changed = await run(1_000, first.changeVoters(three));
    expect(changed).toMatchObject({ ok: true, voters: three });
    // a second call with the same list gives the same event
    expect(await run(100, first.changeVoters([...three].reverse()))).toEqual(changed);
    first.stop();
    const next = await writer();
    expect(three).toContain(next.process);
    expect(next.state()).toMatchObject({ voters: three, epoch: 2 });
    expect(next.state().claims.get("job")?.owner).toBe("x");
    expect(await run(100, next.claim("job-2", "x"))).toMatchObject({ ok: true });
    for (const machine of Object.values(AUTHORITY_MACHINES)) expect(replay(machine, transitions.filter((each) => each.machine === machine.id))).toEqual([]);
  });

  it("can remove the writer, and the new host can become the writer", async () => {
    const { net, hosts, run, writer } = clusterOf();
    const first = await writer();
    await run(1_000, first.changeVoters([...FIRST, "d"]));
    const rest = [...FIRST, "d"].filter((name) => name !== first.process);
    expect(await run(1_000, first.changeVoters(rest))).toMatchObject({ ok: true });
    const next = await writer();
    expect(rest).toContain(next.process);
    // the two others stop in turn, and each comes back, until the new host is the writer
    for (let turn = 0; turn < 40 && hosts.get("d")!.epoch() === undefined; turn += 1) {
      const now = await writer();
      if (now.process === "d") break;
      net.apart.add(now.process);
      await net.clock.advance(4_000);
      net.apart.clear();
      await net.clock.advance(500);
    }
    expect(hosts.get("d")!.epoch()).toBeGreaterThan(2);
  });

  it("refuses a change that is not safe, with the reason", async () => {
    const { hosts, run, writer } = clusterOf();
    const first = await writer();
    const other = hosts.get(FIRST.find((name) => name !== first.process)!)!;
    expect(await other.changeVoters([...FIRST, "d"])).toEqual({ ok: false, refusal: { kind: "not-writer", writer: first.process } });
    const why = async (voters: readonly string[]) => run(3_000, first.changeVoters(voters));
    expect(await why(["a", "b"])).toEqual({ ok: false, refusal: { kind: "voters", why: "too-few" } });
    expect(await why(["a"])).toEqual({ ok: false, refusal: { kind: "voters", why: "too-few" } });
    expect(await why(FIRST)).toEqual({ ok: false, refusal: { kind: "voters", why: "not-one" } });
    expect(await why([...FIRST, "d", "e"])).toEqual({ ok: false, refusal: { kind: "voters", why: "not-one" } });
    // no process has the name `e`, thus it never gets the log
    expect(await why([...FIRST, "e"])).toEqual({ ok: false, refusal: { kind: "voters", why: "behind" } });
    expect(first.state().voters).toBeUndefined();
    first.stop();
    expect(await first.changeVoters([...FIRST, "d"])).toMatchObject({ ok: false, refusal: { kind: "no-epoch" } });
  });

  it("needs the option `joins` for a process that is not in the record, and an elected arbiter", () => {
    const options = { tree: TREE, lease: "group", disk: memoryDisk<AuthorityEvent>(), send: () => undefined, claims: { ttl: 1, grace: 0 } };
    expect(() => openElected({ ...options, process: "d" })).toThrow(RangeError);
    expect(openElected({ ...options, process: "d", joins: true }).voter.role()).toBe("follower");
    const local = openAuthority({ tree: { ...TREE, arbiter: { kind: "local", at: "a" } }, lease: "group", process: "a", log: memoryLog() });
    local.start();
    expect(local.changeVoters(FIRST)).toEqual({ ok: false, refusal: { kind: "not-member", process: "a" } });
  });

  it("reads a stored change of the voters, and refuses one with a bad name", () => {
    const event = { id: "1", at: "2026-12-25T00:00:00.000Z", type: "voters", lease: "group", epoch: 1, writer: "a", voters: ["a", "b", "c"] };
    expect(parseAuthorityEvent(event)).toBe(event);
    expect(() => parseAuthorityEvent({ ...event, voters: ["a", 7, "c"] })).toThrow(/voters.*1/u);
    expect(() => parseAuthorityEvent({ ...event, voters: "abc" })).toThrow(/a list of names/u);
  });

  it("gives a span, a count of the changes and the count of the voters", async () => {
    const telemetry = captureTelemetry();
    captures.push(telemetry);
    const meter = telemetry.meterProvider.getMeter("elected-test");
    const { run, writer } = clusterOf({ record: authorityMetrics(meter).record, recordVoter: electedMetrics(meter).recordVoter });
    const traced = tracedElected(await writer(), { tracer: telemetry.tracerProvider.getTracer("elected-test") });
    await run(1_000, traced.changeVoters([...FIRST, "d"]));
    await run(1_000, traced.changeVoters(["a", "b"]));
    expect((await telemetry.spans()).map((span) => [span.name, span.attributes["authority.outcome"], span.attributes["authority.voters"]])).toEqual([
      ["authority change-voters", "kept", ["a", "b", "c", "d"]],
      ["authority change-voters", "voters", ["a", "b"]],
    ]);
    const points = (await telemetry.metricPoints()).map((point) => [point.name, point.attributes]);
    expect(points).toContainEqual(["authority.voters.changes", { "authority.kind": "elected" }]);
    expect(points).toContainEqual(["authority.voter.count", {}]);
    expect(points).toContainEqual(["authority.refusals", { "authority.kind": "elected", "authority.action": "voters", "error.type": "voters" }]);
  });
});
