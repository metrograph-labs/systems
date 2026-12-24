// The log of an arbiter in a file of SQLite. Two connections of one file are two processes of the arbiter. The tests
// compare the log with the log in memory, and they stop when a process with an older epoch can write.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seedOf } from "@mark1russell7/rigor-generators";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { eventLog, openDatabase } from "@mark1russell7/sqlite";
import { sqliteTrace } from "@mark1russell7/sqlite/otel";
import { context } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import type { Authority, AuthorityEvent, AuthorityLog, Lease } from "./authority.ts";
import { memoryLog, openAuthority } from "./authority.ts";
import { parseAuthorityEvent, sqliteAuthorityLog } from "./authority-sqlite.ts";
import { tracedAuthorityLog } from "./otel.ts";

const top: Lease = {
  id: "all",
  size: { memory: 10 },
  holder: "rack",
  arbiter: { kind: "dedicated", primary: "a", standby: ["b"], promote: "by-hand" },
  children: [
    { id: "x", size: { memory: 5 }, holder: "x", children: [] },
    { id: "y", size: { memory: 5 }, holder: "y", children: [] },
  ],
};
const wall = { now: () => 1_798_000_000_000 };

const ends: (() => unknown)[] = [];
afterEach(async () => {
  for (const end of ends.splice(0).reverse()) await end();
});

/** This function gives a function that opens one more connection to the same new file. */
const file = (options: Parameters<typeof openDatabase>[1] = {}): (() => ReturnType<typeof openDatabase>) => {
  const folder = mkdtempSync(join(tmpdir(), "authority-"));
  ends.push(() => rmSync(folder, { recursive: true, force: true }));
  return () => {
    const db = openDatabase(join(folder, "leases.sqlite"), { busyTimeoutMs: 1000, synchronous: "NORMAL", ...options });
    ends.push(() => db.close());
    return db;
  };
};

const EPOCH: AuthorityEvent = { id: "e1", at: "2026-12-24T00:00:00.000Z", type: "epoch", lease: "all", epoch: 1, writer: "a", reason: "start" };
const GRANT: AuthorityEvent = { id: "g1", at: "2026-12-24T00:00:01.000Z", type: "grant", lease: "all", epoch: 1, writer: "a", split: "all", child: "x", size: { memory: 3 } };

describe("an arbiter on a log of SQLite", () => {
  it("keeps one writer in each epoch over two connections, and its state stays after a new open", () => {
    const open = file();
    const a = openAuthority({ tree: top, lease: "all", process: "a", log: sqliteAuthorityLog(open()) });
    const b = openAuthority({ tree: top, lease: "all", process: "b", log: sqliteAuthorityLog(open()) });
    expect(a.start()).toMatchObject({ ok: true, epoch: 1 });
    expect(a.grant("all", "x", { memory: 4 })).toMatchObject({ ok: true, epoch: 1, seq: 2 });
    expect(b.promote()).toMatchObject({ ok: true, epoch: 2 });
    expect(a.grant("all", "x", { memory: 5 })).toEqual({ ok: false, refusal: { kind: "stale-epoch", epoch: 2, writer: "b" } });
    expect(b.claim("job", "x")).toMatchObject({ ok: true });

    const again = openAuthority({ tree: top, lease: "all", process: "a", log: sqliteAuthorityLog(open()) }).state();
    expect(again).toMatchObject({ epoch: 2, writer: "b", head: 4 });
    expect(again.grants.get("all")?.get("x")).toEqual({ memory: 4 });
    expect(again.claims.get("job")?.owner).toBe("x");
  });

  it("checks the epoch in the write transaction: a promote between the read and the write of the primary wins", () => {
    const open = file();
    const db = open();
    const b = openAuthority({ tree: top, lease: "all", process: "b", log: sqliteAuthorityLog(open()) });
    const log = sqliteAuthorityLog(db);
    let race = (): void => {};
    const append: AuthorityLog["append"] = (event, accept) => {
      race();
      return log.append(event, accept);
    };
    // the promote comes after the primary read the log, and before its append
    const a = openAuthority({ tree: top, lease: "all", process: "a", log: { ...log, append } });
    a.start();
    race = () => void b.promote();
    expect(a.grant("all", "x", { memory: 1 })).toEqual({ ok: false, refusal: { kind: "stale-epoch", epoch: 2, writer: "b" } });
    expect([...log.entries()].map((each) => each.event.type)).toEqual(["epoch", "epoch"]);
  });

  it("gives the same answers and the same log as the log in memory, for random scripts of two processes", () => {
    const step = fc.record({ op: fc.constantFrom("start", "promote", "grant", "claim", "release", "open"), who: fc.nat({ max: 1 }), child: fc.constantFrom("x", "y"), size: fc.nat({ max: 7 }) });
    const play = (logs: readonly AuthorityLog[], steps: readonly { op: string; who: number; child: string; size: number }[]): unknown => {
      const open = (who: number, instance: string): Authority => openAuthority({ tree: top, lease: "all", process: "ab"[who]!, log: logs[who]!, wall, instance });
      const processes = [open(0, "0"), open(1, "0")];
      const answers = steps.map(({ op, who, child, size }, index) => {
        const at = processes[who]!;
        if (op === "open") processes[who] = open(who, String(index + 1));
        if (op === "start") return at.start();
        if (op === "promote") return at.promote();
        if (op === "grant") return at.grant("all", child, { memory: size });
        if (op === "claim") return at.claim("job", child);
        return op === "release" ? at.release("job", child) : undefined;
      });
      return { answers, log: [...logs[0]!.entries()], head: logs[0]!.head() };
    };
    let kept = 0;
    fc.assert(
      fc.property(fc.array(step, { minLength: 10, maxLength: 40 }), (steps) => {
        const db = openDatabase(":memory:");
        try {
          const memory = memoryLog();
          const expected = play([memory, memory], steps);
          kept += memory.head();
          expect(play([sqliteAuthorityLog(db), sqliteAuthorityLog(db)], steps)).toEqual(expected);
        } finally {
          db.close();
        }
      }),
      { numRuns: 80, seed: seedOf("authority-sqlite-model") },
    );
    expect(kept).toBeGreaterThan(100);
  });
});

describe("the log of an arbiter in SQLite", () => {
  it("keeps two logs of one file apart, and gives the entries after a position", () => {
    const db = file()();
    const first = sqliteAuthorityLog(db);
    const second = sqliteAuthorityLog(db, { table: "other" });
    first.append(EPOCH);
    first.append(GRANT);
    expect([...first.entries({ after: 1 })]).toEqual([{ seq: 2, event: GRANT }]);
    expect([second.head(), first.head()]).toEqual([0, 2]);
  });

  it("gives a duplicate for the same event and a conflict for another event with its id, as the log in memory", () => {
    for (const log of [memoryLog(), sqliteAuthorityLog(file()())]) {
      log.append(EPOCH);
      expect(log.append({ ...EPOCH })).toEqual({ kind: "duplicate", seq: 1 });
      expect(log.append({ ...EPOCH, writer: "b" })).toEqual({ kind: "conflict", seq: 1, stored: EPOCH });
    }
  });

  it("operates again after an append that threw, and the failed event is not in the log", () => {
    const log = sqliteAuthorityLog(file()());
    log.append(EPOCH);
    const full = (): never => {
      throw new RangeError("the disk is full");
    };
    expect(() => log.append(GRANT, full)).toThrow("the disk is full");
    expect(log.append(GRANT)).toEqual({ kind: "added", seq: 2 });
  });

  it("refuses a log with a prune or a redaction, because its events do not give the state", () => {
    const open = file();
    const db = open();
    const raw = eventLog(db, { table: "authority", parse: parseAuthorityEvent });
    const log = sqliteAuthorityLog(db);
    log.append(EPOCH);
    log.append(GRANT);
    raw.redact("g1", { reason: "a test" });
    expect(() => log.append(GRANT)).toThrow(expect.objectContaining({ code: "redacted" }));
    expect(() => sqliteAuthorityLog(open())).toThrow(expect.objectContaining({ code: "redacted" }));
    raw.prune({ through: EPOCH.at });
    expect(() => log.append(EPOCH)).toThrow(expect.objectContaining({ code: "pruned" }));
    expect(() => sqliteAuthorityLog(open())).toThrow(expect.objectContaining({ code: "pruned" }));
  });

  it("names the bad field of a stored value that is not an event", () => {
    expect(parseAuthorityEvent(GRANT)).toBe(GRANT);
    for (const [value, words] of [
      [null, "$ is null"],
      [{ ...EPOCH, type: "vote" }, "$.type"],
      [{ ...EPOCH, epoch: 0 }, "$.epoch"],
      [{ ...EPOCH, reason: "luck" }, "$.reason"],
      [{ ...GRANT, size: { memory: -1 } }, "$.size.memory"],
      [{ ...GRANT, type: "claim", job: "j" }, "$.owner"],
    ] as const)
      expect(() => parseAuthorityEvent(value), words).toThrow(expect.objectContaining({ code: "not-an-event", message: expect.stringContaining(words) }));
  });

  it("puts the transaction of SQLite under the span of the append, in one trace", async () => {
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    ends.push(() => context.disable());
    const telemetry = captureTelemetry();
    ends.push(() => telemetry.shutdown());
    const tracer = telemetry.tracerProvider.getTracer("authority-test");
    const db = file({ trace: sqliteTrace({ tracer, namespace: "leases" }) })();
    const log = tracedAuthorityLog(sqliteAuthorityLog(db), { tracer, system: "sqlite" });
    tracer.startActiveSpan("round", (span) => {
      log.append(EPOCH);
      span.end();
    });
    const spans = await telemetry.spans();
    const append = spans.find((span) => span.name === "append authority")!;
    const below = spans.filter((span) => span.parentSpanContext?.spanId === append.spanContext().spanId);
    expect(append.attributes).toMatchObject({ "db.system.name": "sqlite", "authority.outcome": "added" });
    expect(below.map((span) => span.attributes["sqlite.transaction.kind"]).filter((kind) => kind !== undefined)).toHaveLength(1);
    expect(new Set(spans.map((span) => span.spanContext().traceId)).size).toBe(1);
  });
});
