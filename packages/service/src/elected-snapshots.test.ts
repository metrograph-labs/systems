// The snapshots of an elected arbiter: the events that still have an effect give the state of all the events, on a new
// writer, on a host that comes back and on a host that starts again from its file.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeWallClock } from "@mark1russell7/algebra/clock";
import { seedOf } from "@mark1russell7/rigor-generators";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { openDatabase } from "@mark1russell7/sqlite";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import type { AuthorityEvent, AuthorityLog, AuthorityState, Lease } from "./authority.ts";
import { liveEvents, memoryLog, openAuthority } from "./authority.ts";
import { parseAuthorityEvent } from "./authority-sqlite.ts";
import type { Elected, ElectedOptions, VoterDisk, VoterRecord } from "./elected.ts";
import { memoryDisk, openElected } from "./elected.ts";
import { NAMES, type Name, netOf } from "./elected-fixture.ts";
import { createVoterDisk, openVoterDisk } from "./elected-sqlite.ts";
import { seeded } from "./fakes.ts";
import { electedMetrics } from "./otel.ts";

const ends: (() => unknown)[] = [];
afterEach(async () => {
  for (const end of ends.splice(0).reverse()) await end();
});

const boxes = NAMES.map((name): Lease => ({ id: `box-${name}`, size: { vms: 4 }, holder: name, machine: name, children: [] }));
const treeOf = (arbiter: Lease["arbiter"]): Lease => ({ id: "group", size: { vms: 12 }, holder: "group", arbiter, children: boxes });
const LOCAL = treeOf({ kind: "local", at: "a" });

/** The state without its head: a log without its old events has the same one. */
const meaning = ({ epoch, writer, grants, claims, voters }: AuthorityState) => ({ epoch, writer, grants, claims, voters });

/** One action on an arbiter: a new epoch, a grant, a claim or a release. */
const actArb = fc.record({ act: fc.constantFrom("start" as const, "grant" as const, "claim" as const, "claim" as const, "release" as const), box: fc.constantFrom(...NAMES), job: fc.nat({ max: 5 }), vms: fc.nat({ max: 5 }) });

/** This function plays random actions on a log, and gives the entries of the log. */
const played = (acts: readonly (typeof actArb extends fc.Arbitrary<infer T> ? T : never)[]) => {
  const log = memoryLog();
  let arbiter = openAuthority({ tree: LOCAL, lease: "group", process: "a", log });
  arbiter.start();
  for (const { act, box, job, vms } of acts) {
    if (act === "start") {
      arbiter = openAuthority({ tree: LOCAL, lease: "group", process: "a", log });
      arbiter.start();
    } else if (act === "grant") arbiter.grant("group", `box-${box}`, { vms });
    else if (act === "claim") arbiter.claim(`job-${job}`, box);
    else arbiter.release(`job-${job}`, box);
  }
  return [...log.entries()];
};

/** A log whose events up to `base()` are only the live ones. `cut` moves the base. */
const shortLog = (all: readonly { readonly seq: number; readonly event: AuthorityEvent }[]): AuthorityLog & { cut(to: number): void } => {
  let base = 0;
  return {
    append: () => ({ kind: "refused", problem: { kind: "no-epoch" } as never }),
    head: () => all.length,
    base: () => base,
    entries: (options) => [...liveEvents(all.slice(0, base)), ...all.slice(base)].filter(({ seq }) => seq > (options?.after ?? 0)),
    cut: (to) => {
      base = to;
    },
  };
};

describe("the events that still have an effect", () => {
  it("give the state of all the events, for a new reader and for a reader that is behind", () => {
    let removed = 0;
    fc.assert(
      fc.property(fc.array(actArb, { minLength: 5, maxLength: 60 }), fc.nat(), fc.nat(), (acts, first, second) => {
        const all = played(acts);
        const reader = (log: AuthorityLog) => openAuthority({ tree: LOCAL, lease: "group", process: "b", log });
        const whole = shortLog(all);
        const expected = reader(whole).state();
        const log = shortLog(all);
        // this reader has the state of the first events, and then the log removes events that it read and events that it did not
        const early = shortLog(all.slice(0, first % (all.length + 1)));
        const joined: AuthorityLog = { ...log, head: () => early.head(), entries: (options) => (isEarly ? early : log).entries(options), base: () => (isEarly ? 0 : log.base!()) };
        let isEarly = true;
        const late = reader(joined);
        late.state();
        isEarly = false;
        log.cut(second % (all.length + 1));
        removed += all.length - [...log.entries()].length;
        expect(late.state()).toEqual(expected);
        expect(reader(log).state()).toEqual(expected);
        // a second snapshot of a snapshot gives the same events
        expect(liveEvents([...log.entries()])).toEqual(liveEvents(all));
      }),
      { numRuns: 300, seed: seedOf("live-events") },
    );
    expect(removed).toBeGreaterThan(300);
  });

  it("keep each lease, each child and the last change of the voters apart", () => {
    const base = { at: "2026-12-25T00:00:00.000Z", epoch: 1, writer: "a" };
    const events: AuthorityEvent[] = [
      { ...base, id: "1", type: "epoch", lease: "x", reason: "start" },
      { ...base, id: "2", type: "epoch", lease: "y", reason: "start" },
      { ...base, id: "3", type: "voters", lease: "x", voters: ["a", "b", "c"] },
      { ...base, id: "4", type: "claim", lease: "x", job: "j", owner: "o" },
      { ...base, id: "5", type: "claim", lease: "y", job: "j", owner: "o" },
      { ...base, id: "6", type: "grant", lease: "x", split: "s", child: "c", size: { vms: 1 } },
      { ...base, id: "7", type: "grant", lease: "x", split: "t", child: "c", size: { vms: 2 } },
      { ...base, id: "8", type: "release", lease: "y", job: "j", owner: "o" },
      { ...base, id: "9", type: "voters", lease: "x", voters: ["a", "b", "d"] },
      { ...base, id: "10", type: "grant", lease: "x", split: "s", child: "c", size: { vms: 3 } },
    ];
    expect(liveEvents(events.map((event) => ({ event }))).map(({ event }) => event.id)).toEqual(["1", "2", "4", "7", "9", "10"]);
  });
});

/** Three hosts of an elected arbiter with snapshots, on one fake clock. */
const clusterOf = (own: (name: Name, first: boolean) => Partial<ElectedOptions> & { readonly disk: VoterDisk<AuthorityEvent> }) => {
  const net = netOf();
  const wall = fakeWallClock(1_000_000, net.clock);
  const records: VoterRecord[] = [];
  const hosts = {} as Record<Name, Elected>;
  let opens = 0;
  const open = (name: Name, first: boolean): void => {
    opens += 1;
    hosts[name] = openElected({
      tree: treeOf({ kind: "elected", voters: NAMES }),
      lease: "group",
      process: name,
      send: net.send(name, (to) => hosts[to as Name].voter),
      claims: { ttl: 4_000, grace: 1_000 },
      clock: net.clock,
      wall,
      random: seeded(seedOf(`elected-snapshots/${name}/${opens}`)),
      recordVoter: (record) => records.push(record),
      compactAfter: 10,
      ...own(name, first),
    });
    hosts[name].start();
  };
  for (const name of NAMES) open(name, true);
  const run = async <T>(ms: number, work: Promise<T>): Promise<T> => {
    for (let left = ms; left > 0; left -= 10) await net.clock.advance(10);
    return work;
  };
  const writer = async (): Promise<Elected> => {
    for (let step = 0; step < 1_000 && !NAMES.some((name) => hosts[name].epoch() !== undefined); step += 1) await net.clock.advance(10);
    return hosts[NAMES.find((name) => hosts[name].epoch() !== undefined)!];
  };
  return {
    net,
    hosts,
    records,
    run,
    writer,
    restart: (name: Name): void => {
      hosts[name].stop();
      open(name, false);
    },
    /** This function claims and releases `count` jobs at the writer. */
    churn: async (at: Elected, count: number): Promise<void> => {
      for (let job = 0; job < count; job += 1) {
        const claimed = await run(20, at.claim(`short-${job}`, "o"));
        expect(claimed.ok).toBe(true);
        expect((await run(20, at.release(`short-${job}`, "o"))).ok).toBe(true);
      }
    },
  };
};

/** The log that the group had before it had voters. */
const seedLog = (): readonly AuthorityEvent[] => played([{ act: "grant", box: "a", job: 0, vms: 3 }, { act: "claim", box: "a", job: 1, vms: 0 }]).map(({ event }) => event);

describe("an elected arbiter with snapshots", () => {
  it("keeps the log short, and a host that comes back has the state of the writer", async () => {
    const seed = seedLog();
    const cluster = clusterOf(() => ({ disk: memoryDisk(seed) }));
    const writer = await cluster.writer();
    const slow = NAMES.find((name) => name !== writer.process)!;
    expect((await cluster.run(500, writer.claim("ends", "o"))).ok).toBe(true);
    expect(cluster.hosts[slow].state().claims.has("ends")).toBe(true);
    cluster.net.apart.add(slow);
    expect((await cluster.run(50, writer.release("ends", "o"))).ok).toBe(true);
    const stays = await cluster.run(50, writer.claim("stays", "o"));
    await cluster.churn(writer, 40);
    expect(writer.voter.head()).toBeGreaterThan(80);
    expect(writer.voter.entries().length).toBeLessThanOrEqual(21);
    // the epochs, the grant and the two jobs with an owner. A job that ended has no event
    expect(writer.voter.snapshot()!.entries.length).toBeLessThanOrEqual(5);

    cluster.net.apart.clear();
    await cluster.net.clock.advance(1_500);
    expect(cluster.records.some((record) => record.kind === "snapshot" && record.way === "installed" && record.process === slow)).toBe(true);
    const back = cluster.hosts[slow].state();
    expect(meaning(back)).toEqual(meaning(writer.state()));
    // the claim of a job that ended is not there, although this host read it before the cut
    expect([...back.claims.keys()].sort()).toEqual(["job-1", "stays"]);
    expect(back.grants.get("group")?.get("box-a")).toEqual({ vms: 3 });

    // a second claim of the same owner gives the first claim, and its event is in the snapshot
    expect(stays.ok && stays.seq <= writer.voter.base()).toBe(true);
    const again = await cluster.run(100, writer.claim("stays", "o"));
    expect(again.ok && stays.ok && again.claim).toEqual(stays.ok && stays.claim);

    // the next writer has only the snapshot and the newest events
    writer.stop();
    const next = await cluster.writer();
    expect(next.process).not.toBe(writer.process);
    expect(next.epoch()).toBe(3);
    expect(await cluster.run(100, next.claim("stays", "other"))).toMatchObject({ ok: false, refusal: { kind: "claimed", owner: "o" } });
  });

  it("starts again from the snapshot in a file, with the seed of the group", async () => {
    const folder = mkdtempSync(join(tmpdir(), "snapshots-"));
    ends.push(() => rmSync(folder, { recursive: true, force: true }));
    const seed = seedLog();
    const cluster = clusterOf((name, first) => {
      const db = openDatabase(join(folder, `${name}.sqlite`), { busyTimeoutMs: 1000, synchronous: "NORMAL" });
      ends.push(() => (db.isOpen ? db.close() : undefined));
      const voter = { group: "group", process: name, parse: parseAuthorityEvent };
      return { disk: first ? createVoterDisk(db, { ...voter, seed }) : openVoterDisk(db, voter) };
    });
    let writer = await cluster.writer();
    await cluster.churn(writer, 25);
    await cluster.net.clock.advance(200);
    const before = meaning(writer.state());
    // one host starts again alone: its file has only a part of the seed, and the two others still accept its messages
    cluster.restart(NAMES.find((name) => name !== writer.process)!);
    await cluster.net.clock.advance(1_000);
    expect(cluster.records.filter((record) => record.kind === "dropped")).toEqual([]);
    for (const name of NAMES) cluster.restart(name);
    for (const name of NAMES) expect(cluster.hosts[name].voter.base()).toBeGreaterThan(20);
    writer = await cluster.writer();
    const after = meaning(writer.state());
    expect({ grants: after.grants, claims: after.claims }).toEqual({ grants: before.grants, claims: before.claims });
    expect(after.epoch).toBe(before.epoch + 1);
    // a claim from the snapshot has the position of its event
    expect(await cluster.run(100, writer.claim("job-1", "a"))).toMatchObject({ ok: true, seq: 3, claim: { seq: 3 } });
    expect(cluster.records.filter((record) => record.kind === "dropped")).toEqual([]);
    await cluster.churn(writer, 3);
  });

  it("keeps all its events without the option", async () => {
    const cluster = clusterOf(() => ({ disk: memoryDisk<AuthorityEvent>(), compactAfter: undefined }));
    const writer = await cluster.writer();
    await cluster.churn(writer, 30);
    expect([writer.voter.base(), writer.voter.entries(0).length]).toEqual([0, 61]);
    expect(cluster.records.some((record) => record.kind === "compacted" || record.kind === "snapshot")).toBe(false);
  });

  it("gives the compactions, the snapshots and the count of their events as metrics", async () => {
    const telemetry = captureTelemetry();
    ends.push(() => telemetry.shutdown());
    const meters = electedMetrics(telemetry.meterProvider.getMeter("snapshots-test"));
    const cluster = clusterOf(() => ({ disk: memoryDisk<AuthorityEvent>(), recordVoter: meters.recordVoter }));
    const writer = await cluster.writer();
    const slow = NAMES.find((name) => name !== writer.process)!;
    cluster.net.apart.add(slow);
    await cluster.churn(writer, 30);
    cluster.net.apart.clear();
    await cluster.net.clock.advance(1_500);
    meters.recordVoter({ kind: "compacted", group: "group", process: "a", term: 1, ok: false, index: 5, entries: 900 });
    const points = (await telemetry.metricPoints()).map(({ name, attributes }) => [name, attributes]);
    expect(points).toContainEqual(["authority.voter.compactions", { "authority.outcome": "ok" }]);
    expect(points).toContainEqual(["authority.voter.compactions", { "authority.outcome": "failed" }]);
    expect(points).toContainEqual(["authority.voter.snapshots", { "authority.snapshot.way": "sent" }]);
    expect(points).toContainEqual(["authority.voter.snapshots", { "authority.snapshot.way": "installed" }]);
    expect(points).toContainEqual(["authority.voter.snapshot.entries", {}]);
  });
});
