// The disk of a voter in a file of SQLite. The tests compare it with the disk in memory, start a group of three files again
// and again, and stop when a host with a lost, a copied or a double disk can give a vote.

import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seedOf } from "@mark1russell7/rigor-generators";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { openDatabase } from "@mark1russell7/sqlite";
import { sqliteTrace } from "@mark1russell7/sqlite/otel";
import { context } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import type { AuthorityEvent, Lease } from "./authority.ts";
import { parseAuthorityEvent } from "./authority-sqlite.ts";
import type { Elected, VoterDisk } from "./elected.ts";
import { memoryDisk, openElected, openVoter } from "./elected.ts";
import { groupOf, type Name, NAMES, netOf } from "./elected-fixture.ts";
import { createVoterDisk, openVoterDisk } from "./elected-sqlite.ts";
import { seeded } from "./fakes.ts";
import { tracedElected } from "./otel.ts";

const ends: (() => unknown)[] = [];
afterEach(async () => {
  for (const end of ends.splice(0).reverse()) await end();
});

type Options = NonNullable<Parameters<typeof openDatabase>[1]>;
/** This function gives a folder of files, and a function that opens a connection to one of them. */
const files = (): { readonly path: (name: string) => string; readonly open: (name: string, options?: Options) => ReturnType<typeof openDatabase> } => {
  const folder = mkdtempSync(join(tmpdir(), "voter-"));
  ends.push(() => rmSync(folder, { recursive: true, force: true }));
  const path = (name: string): string => join(folder, `${name}.sqlite`);
  return {
    path,
    open: (name, options = {}) => {
      const db = openDatabase(path(name), { busyTimeoutMs: 1000, synchronous: "NORMAL", ...options });
      ends.push(() => (db.isOpen ? db.close() : undefined));
      return db;
    },
  };
};

const parse = (value: unknown): string => {
  if (typeof value !== "string") throw new TypeError("not a text");
  return value;
};
const A = { group: "g", process: "a", parse };
const code = (value: string) => expect.objectContaining({ name: "VoterDiskError", code: value });

describe("the disk of a voter in SQLite", () => {
  it("keeps the same term, vote and log as the disk in memory, for random writes and new opens", () => {
    const act = fc.oneof(
      fc.record({ op: fc.constant("vote" as const), term: fc.nat({ max: 9 }), vote: fc.option(fc.constantFrom(...NAMES), { nil: undefined }) }),
      fc.record({ op: fc.constant("write" as const), back: fc.nat({ max: 4 }), events: fc.array(fc.string(), { maxLength: 4 }), term: fc.nat({ max: 9 }) }),
      fc.record({ op: fc.constant("open" as const) }),
      fc.record({ op: fc.constant("compact" as const), rest: fc.boolean(), by: fc.nat({ max: 6 }), term: fc.nat({ max: 9 }), seed: fc.string(), voters: fc.uniqueArray(fc.string(), { maxLength: 3 }), kept: fc.array(fc.string(), { maxLength: 3 }) }),
    );
    let cut = 0;
    let short = 0;
    let early = 0;
    fc.assert(
      fc.property(fc.array(fc.string(), { maxLength: 3 }), fc.array(act, { minLength: 5, maxLength: 30 }), (seed, acts) => {
        const db = openDatabase(":memory:");
        try {
          const model = memoryDisk(seed);
          let disk = createVoterDisk(db, { ...A, seed });
          // the voter of another group in the same file does not change
          const other = createVoterDisk(db, { ...A, group: "h", seed: ["kept"] });
          for (const each of acts) {
            if (each.op === "open") disk = openVoterDisk(db, A);
            else
              for (const to of [model, disk]) {
                const { entries, snapshot } = to.load();
                const base = snapshot?.index ?? 0;
                const head = base + entries.length;
                if (each.op === "vote") to.vote(each.term, each.vote);
                else if (each.op === "compact") {
                  // with a rest, the snapshot ends in the log. Without one, it can end behind the log
                  const index = each.rest ? Math.min(head, base + each.by) : base + each.by;
                  short += index > base ? 1 : 0;
                  const { term, voters } = each;
                  to.compact!({ index, term, seed: each.seed, voters, entries: each.kept.slice(0, index).map((event, at) => ({ place: at + 1, term, event })) }, each.rest);
                } else {
                  const events = each.events.map((event) => ({ term: each.term, event }));
                  cut += each.back > 0 && entries.length > 0 ? 1 : 0;
                  to.write(Math.max(base, head - each.back), events);
                  if (base === 0) continue;
                  early += 1;
                  expect(() => to.write(base - 1, events)).toThrow(RangeError);
                }
              }
            expect(disk.load()).toEqual(model.load());
          }
          expect(other.load()).toEqual({ term: 0, vote: undefined, entries: [{ term: 0, event: "kept" }] });
        } finally {
          db.close();
        }
      }),
      { numRuns: 80, seed: seedOf("elected-sqlite-model") },
    );
    expect(cut).toBeGreaterThan(100);
    expect(short).toBeGreaterThan(200);
    expect(early).toBeGreaterThan(200);
  });

  it("commits each write to the disk, also on a connection with synchronous NORMAL", () => {
    const db = files().open("a");
    const pragma = () => (db.prepare("PRAGMA synchronous").get() as { synchronous: number }).synchronous;
    const commits: number[] = [];
    const exec = db.exec.bind(db);
    db.exec = (sql) => {
      if (/^\s*COMMIT/i.test(sql)) commits.push(pragma());
      exec(sql);
    };
    const disk = createVoterDisk(db, A);
    commits.splice(0);
    disk.vote(1, "a");
    disk.write(0, [{ term: 1, event: "one" }]);
    // FULL is 2, and the connection has its own value again after the write
    expect([commits, pragma()]).toEqual([[2, 2], 1]);
  });

  it("does not make a new disk in the place of a lost one", () => {
    const { open } = files();
    expect(() => openVoterDisk(open("a"), A)).toThrow(code("absent"));
    const disk = createVoterDisk(open("a"), { ...A, seed: ["one"] });
    disk.vote(4, "b");
    expect(() => createVoterDisk(open("a"), A)).toThrow(code("present"));
    expect(() => openVoterDisk(open("a"), { ...A, group: "h" })).toThrow(code("absent"));
    // the refused opens did not take the disk
    disk.vote(5, "c");
    expect(openVoterDisk(open("a"), A).load()).toEqual({ term: 5, vote: "c", entries: [{ term: 0, event: "one" }] });
  });

  it("refuses the file of a different process", () => {
    const { open, path } = files();
    const db = open("a");
    createVoterDisk(db, A);
    db.close();
    copyFileSync(path("a"), path("b"));
    expect(() => openVoterDisk(open("b"), { ...A, process: "b" })).toThrow(code("other-process"));
  });

  it("gives the disk to the newest open: a second program of one voter takes no second vote", () => {
    const { open } = files();
    const old = createVoterDisk(open("a"), A);
    const sent: unknown[] = [];
    const voter = openVoter({ group: "g", process: "a", voters: NAMES, disk: old, clock: netOf().clock, send: (_, frame) => sent.push(frame) });
    voter.start();
    ends.push(() => voter.stop());
    const next = openVoterDisk(open("a"), A);
    next.vote(5, "b");
    const ask = { kind: "ask", group: "g", seed: "[0,null]", from: "c", term: 5, pre: false, index: 0, last: 0 } as const;
    expect(() => voter.receive(ask)).toThrow(code("opened-again"));
    expect(() => old.write(0, [{ term: 5, event: "x" }])).toThrow(code("opened-again"));
    expect(sent).toEqual([]);
    expect(next.load()).toEqual({ term: 5, vote: "b", entries: [] });
  });

  it("names a log with a gap, a missing end or a bad event, and refuses a write that makes a gap", () => {
    const { open } = files();
    const disk = createVoterDisk(open("a"), { ...A, seed: ["one", "two", "three"] });
    expect(() => disk.write(4, [{ term: 1, event: "five" }])).toThrow(RangeError);
    expect(disk.load().entries).toHaveLength(3);
    const loads = (sql: string): void => {
      const { open: other } = files();
      const own = other("a");
      createVoterDisk(own, { ...A, seed: ["one", "two", "three"] });
      own.exec(sql);
      expect(() => openVoterDisk(own, A).load(), sql).toThrow(code("broken"));
    };
    loads("DELETE FROM service_voter_entry WHERE place = 2");
    loads("DELETE FROM service_voter_entry WHERE place = 3");
    loads("UPDATE service_voter_entry SET place = 5 WHERE place = 2");
    loads("UPDATE service_voter_entry SET event = '7' WHERE place = 1");
    loads("UPDATE service_voter_entry SET event = '{' WHERE place = 1");
    loads("UPDATE service_voter SET term = -1");
    const shortened = (sql: string): void =>
      loads(
        `DELETE FROM service_voter_entry WHERE place < 3;
         INSERT INTO service_voter_snapshot VALUES ('g', 2, 1, 'seed', '["a"]');
         INSERT INTO service_voter_kept VALUES ('g', 2, 1, '"two"');
         ${sql}`,
      );
    shortened("DELETE FROM service_voter_snapshot");
    shortened("UPDATE service_voter_snapshot SET place = 1");
    shortened("UPDATE service_voter_snapshot SET term = -1");
    shortened("UPDATE service_voter_snapshot SET voters = '[7]'");
    shortened("UPDATE service_voter_snapshot SET voters = '['");
    shortened("UPDATE service_voter_kept SET place = 3");
    shortened("UPDATE service_voter_kept SET place = 0");
    shortened("UPDATE service_voter_kept SET event = '7'");
  });

  it("adds the tables of the snapshots to a file of an earlier version, and refuses a snapshot past its log", () => {
    const db = files().open("a");
    const disk = createVoterDisk(db, { ...A, seed: ["one", "two"] });
    disk.vote(3, "b");
    // the file as the earlier version left it: the first step of the schema only
    db.exec("DROP TABLE service_voter_snapshot; DROP TABLE service_voter_kept; UPDATE schema_versions SET version = 1");
    const next = openVoterDisk(db, A);
    expect(next.load()).toEqual({ term: 3, vote: "b", entries: [{ term: 0, event: "one" }, { term: 0, event: "two" }] });
    const snapshot = { index: 3, term: 1, seed: "s", voters: ["a"], entries: [{ place: 2, term: 0, event: "two" }] };
    expect(() => next.compact!(snapshot, true)).toThrow(RangeError);
    expect(next.load().snapshot).toBe(undefined);
    next.compact!(snapshot, false);
    expect(next.load()).toEqual({ term: 3, vote: "b", entries: [], snapshot });
  });
});

describe("a group of voters on three files", () => {
  it("keeps each event that counts when each host starts again from its file", async () => {
    const { open } = files();
    const group = groupOf({
      disks: (name, first) => (first ? createVoterDisk : openVoterDisk)(open(name), { ...A, process: name }),
    });
    const kept: string[] = [];
    for (let round = 0; round < 6; round += 1) {
      await group.net.clock.advance(3_000);
      const [leader] = group.leaders() as [Name];
      const settled = group.voters[leader].settled(group.voters[leader].propose(`event ${round}`)!, 1_000);
      await group.net.clock.advance(300);
      expect(await settled).toBe("kept");
      kept.push(`event ${round}`);
      // one time the leader starts again, one time a follower, and one time all of them
      for (const name of round % 3 === 2 ? NAMES : [round % 3 === 0 ? leader : NAMES.find((each) => each !== leader)!]) group.restart(name);
      for (const name of NAMES) expect(group.voters[name].entries().map((entry) => entry.event)).toEqual(kept);
    }
    const wins = group.records.flatMap((record) => (record.kind === "role" && record.to === "leader" ? [record.term] : []));
    expect(wins.length).toBeGreaterThan(2);
    expect(new Set(wins).size).toBe(wins.length);
  });

  it("puts the transaction of SQLite under the span of the action of an arbiter, in one trace", async () => {
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    ends.push(() => context.disable());
    const telemetry = captureTelemetry();
    ends.push(() => telemetry.shutdown());
    const tracer = telemetry.tracerProvider.getTracer("voter-test");
    const { open } = files();
    const tree: Lease = { id: "group", size: { vms: 2 }, holder: "group", arbiter: { kind: "elected", voters: NAMES }, children: [] };
    const net = netOf();
    const hosts = {} as Record<Name, Elected>;
    for (const name of NAMES) {
      const db = open(name, { trace: sqliteTrace({ tracer, namespace: name }) });
      const disk: VoterDisk<AuthorityEvent> = createVoterDisk(db, { group: "group", process: name, parse: parseAuthorityEvent });
      hosts[name] = openElected({ tree, lease: "group", process: name, disk, send: net.send(name, (to) => hosts[to as Name].voter), claims: { ttl: 4_000, grace: 1_000 }, clock: net.clock, random: seeded(seedOf(`elected-sqlite/${name}`)) });
      hosts[name].start();
    }
    await net.clock.advance(5_000);
    const writer = NAMES.find((name) => hosts[name].epoch() !== undefined)!;
    await telemetry.reset();
    const claimed = tracedElected(hosts[writer], { tracer }).claim("job", "a");
    await net.clock.advance(300);
    expect(await claimed).toMatchObject({ ok: true });
    const spans = await telemetry.spans();
    const action = spans.find((span) => span.name === "authority claim")!;
    const below = spans.filter((span) => span.spanContext().traceId === action.spanContext().traceId && span.attributes["sqlite.transaction.kind"] !== undefined);
    expect(below.map((span) => span.attributes["db.namespace"])).toContain(writer);
  });
});
