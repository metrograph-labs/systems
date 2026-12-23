/**
 * The terms of the egress copy agree with the law of the cells. A run that follows the law with a fixed late
 * timer has each count of the law, each departure inside its band, and that lateness as its own term.
 */
import { quantity, valueIn } from "@mark1russell7/quantity";
import { udpFrameLength } from "@mark1russell7/automata";
import { describe, expect, it } from "vitest";
import { EGRESS_CELLS, EGRESS_SPECS, LATE, scheduleOf, type EgressSpec } from "../../cells/src/egress.ts";
import type { EgressPrediction, EgressReading } from "../../harness/src/index.ts";
import { egressTermsOf, latenessOf } from "./egress-terms.ts";
import { workflowsOf } from "./terms.ts";

const US = 1000;
const MS = 1_000_000;
const s = (ns: number) => quantity(ns / 1e9, "s");

/** This function gives the reading of a run: its datagrams 5 µs apart, and each departure `late` after its law. */
const readingOf = (spec: EgressSpec, late: number): EgressReading => {
  const sends = spec.bursts.flatMap((burst, index) => Array.from({ length: burst.count }, (_, n) => ({ burst: index, start: burst.at * MS, at: burst.at * MS + n * 5 * US, length: udpFrameLength(burst.payload) })));
  const outcomes = scheduleOf(spec.queue, sends);
  const drops = outcomes.filter((outcome) => outcome.kind === "dropped").length;
  return {
    kind: spec.queue.kind,
    packets: sends.map((send, key) => {
      const outcome = outcomes[key]!;
      const sent = outcome.kind === "sent";
      return { key, burst: send.burst, outcome: sent ? "sent" : "dropped", arrived: s(send.at - send.start), left: sent ? s(outcome.at + late - send.start) : null };
    }),
    spreads: spec.bursts.map((burst) => s((burst.count - 1) * 5 * US)),
    starts: spec.bursts.map((burst) => s(burst.at * MS)),
    counts: { packets: sends.length - drops, drops },
    step: s(0),
  };
};

const lawOf = (index: number): EgressPrediction => {
  const { prediction } = EGRESS_CELLS[index]!;
  if (prediction.detects !== null || prediction.egress === undefined) throw new Error("no law");
  return prediction.egress;
};

describe("the terms of the egress cells", () => {
  it.each(EGRESS_SPECS.map((spec, index) => [spec.plan, spec, index] as const))("%s: a run of the law is inside each band", (_, spec, index) => {
    const terms = egressTermsOf(spec, lawOf(index), [readingOf(spec, 100 * US), readingOf(spec, 300 * US)]);
    expect(terms.filter((term) => term.inside !== true)).toEqual([]);
    expect(terms.every((term) => term.values.length === 2)).toBe(true);
    const last = terms.at(-1)!;
    expect([last.term, last.values, last.high]).toEqual(["the latest departure after its law", [0.0001, 0.0003], valueIn(quantity(LATE, "ns"), "s")]);
  });

  it("names the departures of each burst, and one departure of a burst with one", () => {
    const names = (index: number): string[] => egressTermsOf(EGRESS_SPECS[index]!, lawOf(index), []).map((term) => term.term);
    expect(names(0).slice(2, -1)).toEqual(["the first departure", "the last departure"]);
    expect(names(2).slice(2, -1)).toEqual(["the first departure of burst 1", "the last departure of burst 1", "the first departure of burst 2", "the last departure of burst 2"]);
    // the second burst of EQ.7 is one frame longer than the bucket, thus it has no departure
    expect(names(6).slice(2, -1)).toEqual(["the departure of burst 1", "the departure of burst 3"]);
  });

  it("puts a late timer outside the slack of the cells", () => {
    const spec = EGRESS_SPECS[0]!;
    const term = egressTermsOf(spec, lawOf(0), [readingOf(spec, LATE + MS)]).at(-1)!;
    expect([term.median, term.inside]).toEqual([0.003, false]);
  });

  it("counts a drop of a run against the law, and reads no lateness with no stamp", () => {
    const spec = EGRESS_SPECS[0]!;
    const reading = readingOf(spec, 0);
    const lost: EgressReading = { ...reading, packets: reading.packets.map((packet, key) => (key === 9 ? { ...packet, outcome: "dropped", left: null } : packet)) };
    const [taken, dropped] = egressTermsOf(spec, lawOf(0), [lost]);
    expect([taken?.median, taken?.inside, dropped?.median, dropped?.inside]).toEqual([9, false, 1, false]);
    expect(latenessOf(spec, { ...reading, packets: reading.packets.map((packet) => ({ ...packet, outcome: "unread", left: null })) })).toBeNull();
  });
});

describe("the workflows of a copy", () => {
  it("reads the id of each run from its folder one time", () => {
    expect(workflowsOf(["/tmp/x/000-123/cells-1", "/tmp/x/000-123/cells-2", "/tmp/x/001-77/cells-1", "/tmp/other/cells-1"])).toEqual([123, 77]);
  });
});
