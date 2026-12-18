// The fault test of the arbiter of a lease (SYS-166), with the plans of rigor-chaos. A dedicated arbiter splits the top
// lease between two hosts. A stop plan stops its primary at a step of its writes. A person then promotes the standby, and
// the old primary wakes up (SIGTERM) or stays down (SIGKILL). A fault plan cuts, copies and reorders the frames of the
// grants on the stream of each host. The log keeps one writer in each epoch, each late write of the old primary gets a
// refusal, and the epoch at each host never goes down.

import { type Fault, faultPlan, stopPlan } from "@mark1russell7/rigor-chaos";
import { describe, expect, it } from "vitest";
import type { GrantFrame, Lease } from "./authority.ts";
import { grantInbox, memoryLog, openAuthority } from "./authority.ts";

const HOSTS = ["host-a", "host-b"] as const;
const SIZE = 64;
const top: Lease = {
  id: "all",
  size: { memory: SIZE * 2 },
  holder: "rack",
  arbiter: { kind: "dedicated", primary: "host-a", standby: ["host-b"], promote: "by-hand" },
  children: HOSTS.map((host) => ({ id: host, size: { memory: SIZE }, holder: host, machine: host, children: [] })),
};

/** The writes of a run. The primary writes these steps, the stop comes at one of them, and the new writer writes the rest. */
const STEPS = 40;
const STOPS = stopPlan({ within: { step: STEPS }, draws: 8, signals: ["SIGKILL", "SIGTERM"] }, "authority-primary-stop");
const FAULTS = faultPlan({ connections: HOSTS.length, perConnection: 5, kinds: { duplicate: 1, reorder: 1, cut: 1 }, within: { frame: STEPS / HOSTS.length }, directions: ["down"] }, "authority-grant-stream");

/**
 * This function applies the frame faults of one connection to a stream of frames, as the proxy applies them to a stream: a
 * cut ends the connection: the frame at the point and each held frame are lost, and the next frames go on a new connection.
 * A copy sends a frame again, and a reorder sends the next frames in the reverse order.
 */
const applyFaults = <T>(frames: readonly T[], faults: readonly Fault[]): T[] => {
  const out: T[] = [];
  const held: T[] = [];
  let holding = 0;
  for (const [index, frame] of frames.entries()) {
    const here = faults.filter((fault) => "frame" in fault.at && fault.at.frame === index);
    if (here.some((fault) => fault.kind === "cut")) {
      held.splice(0);
      holding = 0;
      continue;
    }
    for (const fault of here) if (fault.kind === "reorder" && holding === 0) holding = fault.count;
    const copies = here.reduce((sum, fault) => sum + (fault.kind === "duplicate" ? fault.copies : 0), 0);
    const sent = Array.from({ length: 1 + copies }, () => frame);
    if (holding > 0) {
      held.push(...sent);
      holding -= 1;
      if (holding === 0) out.push(...held.reverse().splice(0));
      continue;
    }
    out.push(...sent);
  }
  out.push(...held.reverse());
  return out;
};

/** The answers of the hosts over each run: the faults made copies and old frames, thus the test is not vacuous. */
const offered = { kept: 0, stale: 0, copy: 0, other: 0 };

describe("a dedicated arbiter under a stop of its primary and faults on the stream of grants", () => {
  it("the plans have stops of both signals and faults of each kind", () => {
    expect(STOPS.stops.length).toBeGreaterThanOrEqual(16);
    expect(new Set(STOPS.stops.map((stop) => stop.signal))).toEqual(new Set(["SIGKILL", "SIGTERM"]));
    expect(new Set(FAULTS.faults.map((fault) => fault.kind))).toEqual(new Set(["duplicate", "reorder", "cut"]));
  });

  for (const stop of STOPS.stops) {
    const at = "step" in stop.at ? stop.at.step : 0;
    it(`keeps one writer in each epoch, and the epoch at each host never goes down: ${stop.signal} at step ${at}`, () => {
      const log = memoryLog();
      const primary = openAuthority({ tree: top, lease: "all", process: "host-a", log, now: () => "t" });
      const standby = openAuthority({ tree: top, lease: "all", process: "host-b", log, now: () => "t" });
      expect(primary.start().ok).toBe(true);
      const streams: Record<string, GrantFrame[]> = { "host-a": [], "host-b": [] };
      const late: boolean[] = [];
      for (let step = 0; step < STEPS; step += 1) {
        const host = HOSTS[step % HOSTS.length]!;
        const size = { memory: (step * 7) % (SIZE + 1) };
        if (step === at) expect(standby.promote()).toMatchObject({ ok: true, epoch: 2, reason: "promote" });
        const writer = step < at ? primary : standby;
        const written = writer.grant("all", host, size);
        expect(written.ok, `step ${step}`).toBe(true);
        if (written.ok) streams[host]!.push(written.frame);
        // the old primary wakes up after a SIGTERM and writes again: the log refuses each write
        if (stop.signal === "SIGTERM" && step >= at) {
          const stale = primary.grant("all", host, size);
          late.push(stale.ok);
          if (!stale.ok) expect(stale.refusal).toEqual({ kind: "stale-epoch", epoch: 2, writer: "host-b" });
        }
      }
      expect(late.every((ok) => !ok)).toBe(true);
      // a primary that stays down does not know of the promote. A primary that wakes up learns it at its first write
      expect(primary.epoch()).toBe(stop.signal === "SIGKILL" ? 1 : undefined);

      // the log: one writer in each epoch, and the epochs go up
      const writers = new Map<number, string>();
      for (const { event } of log.entries()) {
        if (event.type === "epoch") writers.set(event.epoch, event.writer);
        else expect(event.writer).toBe(writers.get(event.epoch));
      }
      expect([...writers]).toEqual([
        [1, "host-a"],
        [2, "host-b"],
      ]);

      // each host gets its stream through the faults of its connection
      HOSTS.forEach((host, connection) => {
        const inbox = grantInbox(host);
        const sent = streams[host]!;
        const delivered = applyFaults(
          sent,
          FAULTS.faults.filter((fault) => fault.connection === connection),
        );
        let epoch = 0;
        for (const frame of delivered) {
          offered[inbox.offer(frame)] += 1;
          const kept = inbox.current()!;
          expect(kept.epoch).toBeGreaterThanOrEqual(epoch);
          epoch = kept.epoch;
          // the host keeps only a grant that the log has, from the writer of its epoch
          const [entry] = [...log.entries({ after: kept.seq - 1 })];
          expect(entry?.event).toMatchObject({ type: "grant", child: host, epoch: kept.epoch, writer: writers.get(kept.epoch) });
        }
        // the host keeps the newest frame that it got
        const newest = delivered.reduce<GrantFrame | undefined>((a, b) => (a === undefined || b.epoch > a.epoch || (b.epoch === a.epoch && b.seq > a.seq) ? b : a), undefined);
        expect(inbox.current()).toEqual(newest);
      });
    });
  }

  it("the faults made the hosts refuse copies and older frames", () => {
    expect(offered.copy).toBeGreaterThan(0);
    expect(offered.stale).toBeGreaterThan(0);
    expect(offered.other).toBe(0);
  });
});
