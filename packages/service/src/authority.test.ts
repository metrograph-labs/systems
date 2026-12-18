// The arbiter of a lease (SYS-166): the record, its checks at each depth, the default rule, and the one writer of each epoch.

import { machineProblems } from "@mark1russell7/algebra";
import { replay, type Transition } from "@mark1russell7/algebra/replay";
import { describe, expect, it } from "vitest";
import type { Arbiter, AuthorityRecord, GrantFrame, Lease } from "./authority.ts";
import {
  AUTHORITY_MACHINES,
  arbiterOf,
  defaultArbiter,
  domainOf,
  grantInbox,
  leaseProblems,
  memoryLog,
  needsAgreement,
  openAuthority,
  processesOf,
  splitterOf,
  walkLeases,
} from "./authority.ts";
import type { LogEntry } from "./logger.ts";

const lease = (id: string, size: number, children: Lease[] = [], extra: Partial<Lease> = {}): Lease => ({ id, size: { memory: size }, holder: id, children, ...extra });

/** The tree of the model: a set of hosts, a host, a VM, a job, and the leases of the job. */
const model = (): Lease =>
  lease("all", 120, [
    lease("host-a", 60, [lease("vm", 24, [lease("job", 6, [lease("test", 3), lease("build", 2)]), lease("job2", 6)], { machine: "vm" }), lease("runner", 6, [], { machine: "runner" })], {
      machine: "host-a",
    }),
    lease("host-b", 60, [], { machine: "host-b" }),
  ]);

const at = (top: Lease, id: string): Lease => walkLeases(top).find((each) => each.lease.id === id)!.lease;

describe("the record of a lease and its checks", () => {
  it("gives each lease once, at any depth, with no recursion", () => {
    let deep: Lease = lease("leaf", 1);
    for (let i = 0; i < 20_000; i += 1) deep = lease(`l${i}`, 1, [deep]);
    const all = walkLeases(deep);
    expect(all).toHaveLength(20_001);
    expect(all.at(-1)).toMatchObject({ depth: 20_000, lease: { id: "leaf" } });
    expect(leaseProblems(deep)).toEqual([]);
  });

  it("finds the children that do not fit, a size that is not whole, two equal ids and an inline top", () => {
    const top = lease("top", 10, [lease("a", 6, [lease("a1", 4), lease("a2", 3)]), lease("b", 5), lease("a", 1.5)], { arbiter: { kind: "inline" } });
    expect(leaseProblems(top).map((finding) => [finding.lease, finding.rule])).toEqual([
      ["top", "fits"],
      ["top", "top-arbiter"],
      ["a", "fits"],
      ["a", "unique-id"],
      ["a", "whole-size"],
    ]);
  });

  it("counts a resource that the lease does not name as 0", () => {
    const top: Lease = { id: "top", size: { memory: 4 }, holder: "x", children: [{ id: "c", size: { memory: 1, slots: 1 }, holder: "y", children: [] }] };
    expect(leaseProblems(top)).toEqual([{ lease: "top", rule: "fits", text: "the children of top use 1 of slots, and the lease has 0" }]);
  });

  it("refuses a dedicated arbiter with no standby, or with a standby on the machine of the primary", () => {
    const of = (arbiter: Arbiter) => leaseProblems(lease("top", 1, [], { arbiter })).map((finding) => finding.rule);
    expect(of({ kind: "dedicated", primary: "a", standby: [], promote: "by-hand" })).toEqual(["standby"]);
    expect(of({ kind: "dedicated", primary: "a", standby: ["a"], promote: "by-hand" })).toEqual(["standby"]);
    expect(of({ kind: "dedicated", primary: "a", standby: ["b", "b"], promote: "by-hand" })).toEqual(["standby"]);
    expect(of({ kind: "dedicated", primary: "a", standby: ["b"], promote: "by-hand" })).toEqual([]);
  });

  it("needs agreement only for two or more processes on two or more machines", () => {
    expect(processesOf({ kind: "inline" })).toEqual([]);
    expect(needsAgreement({ kind: "inline" })).toBe(false);
    expect(needsAgreement({ kind: "local", at: "a" })).toBe(false);
    expect(needsAgreement({ kind: "dedicated", primary: "a", standby: ["a"], promote: "by-hand" })).toBe(false);
    expect(needsAgreement({ kind: "dedicated", primary: "a", standby: ["b"], promote: "by-hand" })).toBe(true);
  });
});

describe("the default rule and who splits a lease", () => {
  it("gives dedicated to a top over two machines, local to a machine, and inline to a lease in a machine", () => {
    const top = model();
    expect(defaultArbiter(top, undefined)).toEqual({ kind: "dedicated", primary: "host-a", standby: ["host-b"], promote: "by-hand" });
    expect(defaultArbiter(at(top, "vm"), at(top, "host-a"))).toEqual({ kind: "local", at: "vm" });
    expect(defaultArbiter(at(top, "job"), at(top, "vm"))).toEqual({ kind: "inline" });
    expect(defaultArbiter(lease("one", 1, [lease("m", 1, [], { machine: "m" })]), undefined)).toEqual({ kind: "local", at: "m" });
    expect(defaultArbiter(lease("bare", 1), undefined)).toEqual({ kind: "local", at: "bare" });
    expect(arbiterOf(lease("job", 1, [], { arbiter: { kind: "local", at: "vm" } }), at(top, "vm"))).toEqual({ kind: "local", at: "vm" });
  });

  it("gives the arbiter of the nearest lease that is not inline, and the domain of that arbiter", () => {
    const top = model();
    expect(splitterOf(top, "test")?.lease.id).toBe("vm");
    expect(splitterOf(top, "job")?.lease.id).toBe("vm");
    expect(splitterOf(top, "vm")?.lease.id).toBe("vm");
    expect(splitterOf(top, "nothing")).toBeUndefined();
    expect(domainOf(top, "vm").map((each) => each.id).sort()).toEqual(["build", "job", "job2", "test", "vm"]);
    expect(domainOf(top, "nothing")).toEqual([]);
  });
});

describe("the log in memory", () => {
  it("keeps a position for each event, and gives a duplicate, a conflict or a refusal", () => {
    const log = memoryLog();
    const event = { id: "e1", at: "t", type: "epoch", lease: "x", epoch: 1, writer: "a", reason: "start" } as const;
    expect(log.append(event)).toEqual({ kind: "added", seq: 1 });
    expect(log.append(event)).toEqual({ kind: "duplicate", seq: 1 });
    expect(log.append({ ...event, writer: "b" })).toEqual({ kind: "conflict", seq: 1, stored: event });
    expect(log.append({ ...event, id: "e2" }, () => "no")).toEqual({ kind: "refused", problem: "no" });
    expect(log.head()).toBe(1);
    expect([...log.entries({ after: 1 })]).toEqual([]);
  });
});

/** An arbiter rig: one log, a list of the transitions, the records and the log entries. */
const rig = (top: Lease, id: string) => {
  const log = memoryLog();
  const transitions: Transition[] = [];
  const records: AuthorityRecord[] = [];
  const entries: LogEntry[] = [];
  const open = (process: string) =>
    openAuthority({
      tree: top,
      lease: id,
      process,
      log,
      now: () => "2026-12-18T00:00:00.000Z",
      onTransition: (each) => transitions.push(each),
      record: (each) => records.push(each),
      logger: { log: (level, message, fields) => entries.push({ level, message, fields }) },
    });
  return { log, transitions, records, entries, open };
};

describe("a local arbiter: one process, and a restart takes the next epoch", () => {
  it("splits its lease and its inline domain, and refuses children that do not fit", () => {
    const { open, records } = rig(model(), "vm");
    const vm = open("vm");
    expect(vm.grant("vm", "job", { memory: 6 })).toEqual({ ok: false, refusal: { kind: "no-epoch" } });
    expect(vm.start()).toMatchObject({ ok: true, epoch: 1, reason: "start" });
    expect(vm.grant("vm", "job", { memory: 6 })).toMatchObject({ ok: true, epoch: 1, frame: { split: "vm", child: "job", epoch: 1 } });
    expect(vm.grant("job", "test", { memory: 3 })).toMatchObject({ ok: true });
    expect(vm.grant("job", "build", { memory: 4 })).toEqual({ ok: false, refusal: { kind: "no-fit", split: "job", resource: "memory", used: 7, size: 6 } });
    expect(vm.grant("job", "nothing", { memory: 1 })).toEqual({ ok: false, refusal: { kind: "not-child", split: "job", child: "nothing" } });
    expect(vm.grant("host-a", "vm", { memory: 1 })).toEqual({ ok: false, refusal: { kind: "not-in-domain", split: "host-a" } });
    expect(vm.grant("vm", "job2", { memory: -1 })).toEqual({ ok: false, refusal: { kind: "not-whole" } });
    expect(vm.state().grants.get("job")?.get("test")).toEqual({ memory: 3 });
    expect(records.filter((each) => each.kind === "refused").map((each) => each.kind === "refused" && each.refusal.kind)).toEqual([
      "no-epoch",
      "no-fit",
      "not-child",
      "not-in-domain",
      "not-whole",
    ]);
  });

  it("restarts with the next epoch, and the old handle is fenced: one writer in each epoch", () => {
    const { open, transitions, log } = rig(model(), "vm");
    const old = open("vm");
    old.start();
    expect(old.grant("vm", "job", { memory: 6 }).ok).toBe(true);
    const restarted = open("vm");
    expect(restarted.start()).toMatchObject({ ok: true, epoch: 2, reason: "restart" });
    expect(old.grant("vm", "job2", { memory: 6 })).toEqual({ ok: false, refusal: { kind: "stale-epoch", epoch: 2, writer: "vm" } });
    expect(old.epoch()).toBeUndefined();
    expect(old.grant("vm", "job2", { memory: 6 })).toEqual({ ok: false, refusal: { kind: "stale-epoch", epoch: 2, writer: "vm" } });
    expect(restarted.grant("vm", "job2", { memory: 6 }).ok).toBe(true);
    expect(restarted.state()).toMatchObject({ epoch: 2, writer: "vm", head: 4 });
    expect([...log.entries()].map((each) => [each.event.type, each.event.epoch])).toEqual([
      ["epoch", 1],
      ["grant", 1],
      ["epoch", 2],
      ["grant", 2],
    ]);
    expect(replay(AUTHORITY_MACHINES.writer, transitions)).toEqual([]);
    expect(transitions.map((each) => `${each.instance} ${each.from}>${each.to}`)).toContain("vm#vm@0 writing>fenced");
  });

  it("refuses a start of a process on another machine, and an inline lease has no process", () => {
    const { open } = rig(model(), "vm");
    expect(open("host-a").start()).toEqual({ ok: false, refusal: { kind: "not-member", process: "host-a" } });
    expect(open("vm").promote()).toEqual({ ok: false, refusal: { kind: "not-member", process: "vm" } });
    expect(() => rig(model(), "job").open("vm")).toThrow(/inline/);
    expect(() => rig(model(), "nothing").open("vm")).toThrow(/no lease/);
    expect(() => rig(lease("a", 1, [lease("a", 1)]), "a").open("a")).toThrow(/two leases/);
  });
});

describe("a dedicated arbiter: a primary, a standby and a promote by hand", () => {
  it("takes the next epoch at the promote, refuses each late write of the old primary, and the primary does not take the lease back", () => {
    const { open, transitions, entries } = rig(model(), "all");
    const primary = open("host-a");
    const standby = open("host-b");
    expect(standby.start()).toEqual({ ok: false, refusal: { kind: "not-writer", writer: "host-a" } });
    expect(primary.start()).toMatchObject({ ok: true, epoch: 1, reason: "start" });
    expect(primary.grant("all", "host-a", { memory: 60 }).ok).toBe(true);
    expect(standby.promote()).toMatchObject({ ok: true, epoch: 2, reason: "promote" });
    expect(primary.grant("all", "host-b", { memory: 60 })).toEqual({ ok: false, refusal: { kind: "stale-epoch", epoch: 2, writer: "host-b" } });
    expect(open("host-a").start()).toEqual({ ok: false, refusal: { kind: "not-writer", writer: "host-b" } });
    expect(standby.grant("all", "host-b", { memory: 60 }).ok).toBe(true);
    expect(primary.promote()).toMatchObject({ ok: true, epoch: 3, reason: "promote" });
    expect(standby.grant("all", "host-b", { memory: 1 }).ok).toBe(false);
    expect(open("elsewhere").promote()).toEqual({ ok: false, refusal: { kind: "not-member", process: "elsewhere" } });
    expect(replay(AUTHORITY_MACHINES.writer, transitions)).toEqual([]);
    expect(entries.filter((each) => each.level === "warn").map((each) => each.fields["refusal"])).toEqual(["not-writer", "stale-epoch", "not-writer", "stale-epoch", "not-member"]);
    expect(entries.find((each) => each.message === "the arbiter took an epoch")?.fields).toEqual({ lease: "all", process: "host-a", epoch: 1, reason: "start" });
  });

  it("fences a writer when another program wrote a newer epoch, and gives a conflict for an id that the log has", () => {
    const top = model();
    const log = memoryLog();
    const a = openAuthority({ tree: top, lease: "all", process: "host-a", log, now: () => "t" });
    a.start();
    // another program wrote the event of the next epoch with the same id
    log.append({ id: JSON.stringify(["all", "epoch", 2]), at: "t", type: "epoch", lease: "all", epoch: 2, writer: "host-b", reason: "promote" });
    expect(a.grant("all", "host-a", { memory: 1 })).toEqual({ ok: false, refusal: { kind: "stale-epoch", epoch: 2, writer: "host-b" } });
    expect(a.epoch()).toBeUndefined();
    // an event of another lease holds the id of the next epoch
    log.append({ id: JSON.stringify(["all", "epoch", 3]), at: "t", type: "epoch", lease: "other", epoch: 3, writer: "host-b", reason: "start" });
    expect(a.promote()).toEqual({ ok: false, refusal: { kind: "conflict", id: JSON.stringify(["all", "epoch", 3]) } });
  });
});

describe("the holder of a child lease keeps the newest grant", () => {
  const frame = (epoch: number, seq: number, child = "job"): GrantFrame => ({ lease: "vm", split: "vm", child, epoch, seq, size: { memory: seq } });

  it("refuses an older frame, a copy and a frame of another child", () => {
    const transitions: Transition[] = [];
    const inbox = grantInbox("job", (each) => transitions.push(each));
    expect(inbox.current()).toBeUndefined();
    expect(inbox.offer(frame(1, 4))).toBe("kept");
    expect(inbox.offer(frame(1, 4))).toBe("copy");
    expect(inbox.offer(frame(1, 2))).toBe("stale");
    expect(inbox.offer(frame(2, 1))).toBe("kept");
    expect(inbox.offer(frame(1, 9))).toBe("stale");
    expect(inbox.offer(frame(3, 1, "job2"))).toBe("other");
    expect(inbox.current()).toEqual(frame(2, 1));
    expect(replay(AUTHORITY_MACHINES.holder, transitions)).toEqual([]);
  });
});

describe("the machine documents", () => {
  it("have no problems", () => {
    for (const doc of Object.values(AUTHORITY_MACHINES)) expect(machineProblems(doc), doc.id).toEqual([]);
  });
});
