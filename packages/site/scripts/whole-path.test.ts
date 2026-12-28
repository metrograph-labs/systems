/**
 * The page of the whole path puts the stages of one connection on one timeline. These tests hold the
 * combinator of the stages, the exit of each preset, the times of each stage on the whole timeline, and
 * the knobs of the page. Each stage has the lenses of its own page, thus its lanes are the lanes of that page.
 */
import { quantity, valueIn, type Quantity } from "@mark1russell7/quantity";
import { describe, expect, it } from "vitest";
import { bandOf, controlsOf, lanesOf, sequence, shiftBand, shiftExit, shiftLane, type Band, type Lane, type Stage } from "../src/model/lens.ts";
import { QUEUE_LENSES } from "../src/model/lenses/accept-queue.ts";
import { EGRESS_LENSES } from "../src/model/lenses/egress.ts";
import { MEMORY_LENSES } from "../src/model/lenses/memory.ts";
import { PORT_LENSES } from "../src/model/lenses/ports.ts";
import { s } from "../src/model/path.ts";
import { LENSES } from "../src/model/request.ts";
import { LINKED_KNOBS, STAGES, WHOLE_DEFAULTS, WHOLE_PRESETS, cardKnobs, linked, wholePath, type WholeSettings } from "../src/model/whole-path.ts";

const sec = (q: Quantity): number => valueIn(q, "s");
const ends = (band: Band | null): [number, number] | null => (band === null ? null : [sec(band.low), sec(band.high)]);

const preset = (id: string): WholeSettings => {
  const found = WHOLE_PRESETS.find((p) => p.id === id);
  if (found === undefined) throw new Error(`no preset ${id}`);
  return found.settings;
};

/** This function gives a lane with one band and one mark, for the tests of the combinator. */
const lane = (id: string, at: number): Lane => ({
  id,
  verdict: "detects",
  band: bandOf(s(at), s(at + 0.5)),
  summary: `${id} acts`,
  facts: [],
  marks: [{ t: s(at), kind: "send", label: "send" }],
  measured: [],
  warning: null,
});

/** This function gives a stage of one lane that passes or ends at `at`. */
const stage = (id: string, at: number, kind: "pass" | "end"): Stage<null> => ({
  id,
  title: id,
  short: id,
  lenses: [{ id, names: { title: id, label: id, short: id, term: null }, knobs: [], lanes: () => [lane(id, at)] }],
  exit: () => (kind === "pass" ? { kind, at: bandOf(s(at), s(at + 1)), label: `${id} passes` } : { kind, at: bandOf(s(at)), label: `${id} ends` }),
});

describe("the combinator of the stages", () => {
  it("moves a band by each end of a band", () => {
    expect(ends(shiftBand(bandOf(s(1), s(2)), bandOf(s(10), s(20))))).toEqual([11, 22]);
  });

  it("moves a mark by the low end of the start, and keeps an end with no time", () => {
    const moved = shiftLane(lane("a", 1), bandOf(s(10), s(12)));
    expect(ends(moved.band)).toEqual([11, 13.5]);
    expect(sec(moved.marks[0]!.t)).toBe(11);
    expect(shiftExit({ kind: "end", at: null, label: "never" }, bandOf(s(10)))).toEqual({ kind: "end", at: null, label: "never" });
  });

  it("starts the first stage at 0 s and each next stage at the pass of the stage before", () => {
    const [a, b, c] = sequence([stage("a", 1, "pass"), stage("b", 2, "pass"), stage("c", 3, "pass")], null);
    expect(ends(a!.start)).toEqual([0, 0]);
    expect(ends(b!.start)).toEqual([1, 2]);
    expect(ends(c!.start)).toEqual([3, 5]);
    // the own lanes keep the time of the stage, and the lanes on the whole timeline move
    expect(ends(c!.own[0]!.band)).toEqual([3, 3.5]);
    expect(ends(c!.lanes[0]!.band)).toEqual([6, 8.5]);
    expect(c!.exit?.kind === "pass" ? ends(c!.exit.at) : null).toEqual([6, 9]);
  });

  it("gives no start and no lanes to the stages after an end", () => {
    const [a, b, c] = sequence([stage("a", 1, "pass"), stage("b", 2, "end"), stage("c", 3, "pass")], null);
    expect(a!.exit?.kind).toBe("pass");
    expect(b!.exit?.kind).toBe("end");
    expect(c).toEqual({ stage: expect.objectContaining({ id: "c" }), start: null, own: [], lanes: [], exit: null });
  });
});

describe("the exits of the presets", () => {
  it("defaults: the connection reaches the request, and the fault starts at its start", () => {
    const result = wholePath(preset("defaults"));
    const [memory, ports, queue, nic, request] = result.stages;
    for (const stage of [memory, ports, queue, nic]) expect(stage!.exit?.kind).toBe("pass");
    expect(request!.start).not.toBeNull();
    expect(result.fault).not.toBeNull();
    expect(sec(result.fault!.start)).toBe(sec(request!.start!.low));
  });

  it("oom: the OOM killer takes the client after its sleeps, and the client opens no connection", () => {
    const result = wholePath(preset("oom"));
    const [memory, ports, , nic, request] = result.stages;
    expect(memory!.exit).toMatchObject({ kind: "end", label: expect.stringContaining("OOM killer") });
    expect(memory!.own.map((own) => [own.id, own.verdict])).toEqual([["programs", "silent"], ["cache", "detects"], ["throttle", "detects"], ["pressure", "detects"], ["oom", "detects"]]);
    for (const later of [ports, nic, request]) expect(later).toMatchObject({ start: null, lanes: [] });
    expect(result.headline).toContain("opens no connection");
  });

  it("goes on when the OOM killer takes a different program of the cgroup", () => {
    const result = wholePath({ ...WHOLE_DEFAULTS, programs: [...WHOLE_DEFAULTS.programs, { name: "a job", size: quantity(180, "MiB"), adj: 1000 }] });
    expect(result.stages[0]!.own.find((own) => own.id === "oom")!.verdict).toBe("detects");
    expect(result.stages[0]!.exit?.kind).toBe("pass");
  });

  it("nic: the request waits behind the ten frames that the qdisc keeps", () => {
    const result = wholePath(preset("nic"));
    const [, , queue, nic, request] = result.stages;
    // ten frames of 1,514 bytes at 1 Mbit/s, as in the cell EQ.2
    expect(sec(request!.start!.low) - sec(nic!.start!.low)).toBeCloseTo(0.12112, 9);
    expect(nic!.start).toEqual((queue!.exit as { at: Band }).at);
    expect(nic!.own.map((own) => own.id)).toEqual(["program", "qdisc", "device"]);
    expect(result.first.nic).toBe("qdisc");
  });

  it("ports: the connect gets EADDRNOTAVAIL, and the later stages have no lanes", () => {
    const result = wholePath(preset("ports"));
    const [memory, ports, queue, , request] = result.stages;
    expect(ports!.exit).toMatchObject({ kind: "end", label: expect.stringContaining("EADDRNOTAVAIL") });
    expect(queue!.start).toBeNull();
    expect(request!.start).toBeNull();
    expect(result.fault).toBeNull();
    expect(result.lanes).toEqual([...memory!.lanes, ...ports!.lanes]);
    expect(result.headline).toContain("never reaches the target");
  });

  it.each([
    ["syn", "ETIMEDOUT"],
    ["abort", "ECONNRESET"],
  ])("%s: the queue ends the connect with %s", (id, error) => {
    const result = wholePath(preset(id));
    const [, , queue, , request] = result.stages;
    expect(queue!.exit).toMatchObject({ kind: "end", label: expect.stringContaining(error) });
    expect(request!.start).toBeNull();
    expect(result.headline).toContain("The request never starts");
  });

  it("drain: the queue passes after the accept at 2.5 s, and the request starts then", () => {
    const result = wholePath(preset("drain"));
    const [, , queue, , request] = result.stages;
    expect(queue!.exit?.kind).toBe("pass");
    expect(sec(request!.start!.low)).toBeGreaterThanOrEqual(2.5);
    expect(result.headline).toContain("the fault starts then");
    expect(result.headline).toContain("The request goes to the wire");
    // an idle connection sends no request
    const idle = wholePath({ ...WHOLE_DEFAULTS, inFlight: false }).headline;
    expect(idle).toContain("The connection is ready at");
    expect(idle).not.toContain("goes to the wire");
  });

  it("partition: the reply comes after the partition heals", () => {
    const result = wholePath(preset("partition"));
    const request = result.stages[4];
    expect(request!.exit?.kind).toBe("pass");
    expect(sec(result.fault!.end!) - sec(result.fault!.start)).toBeCloseTo(3.5, 9);
  });
});

describe("each stage on the whole timeline", () => {
  it.each(WHOLE_PRESETS.map((p) => [p.id, p.settings] as const))("%s: the lanes of each stage are the lanes of its page, moved by its start", (_, settings) => {
    const pages = [Object.values(MEMORY_LENSES), Object.values(PORT_LENSES), Object.values(QUEUE_LENSES), Object.values(EGRESS_LENSES), LENSES];
    const result = wholePath(settings);
    result.stages.forEach((staged, n) => {
      expect(staged.stage.lenses).toEqual(pages[n]);
      if (staged.start === null) return;
      expect(staged.own).toEqual(lanesOf(pages[n]!, linked(settings)));
      expect(staged.lanes).toEqual(staged.own.map((own) => shiftLane(own, staged.start!)));
    });
    expect(result.lanes).toEqual(result.stages.flatMap((staged) => staged.lanes));
  });

  it("sends at once with a request in flight, and sends nothing on an idle connection", () => {
    expect(linked({ ...WHOLE_DEFAULTS, inFlight: true }).send).toBe("connected");
    expect(linked({ ...WHOLE_DEFAULTS, inFlight: false }).send).toBe("never");
  });
});

describe("the knobs of the page", () => {
  const controls = controlsOf(STAGES.flatMap((staged) => staged.lenses));
  const knobs = [...controls.values()].flat();

  it("shows each knob on one card only", () => {
    expect(new Set(knobs).size).toBe(knobs.length);
  });

  it("names each linked setting as a knob of a lens, thus the page has a knob to hide", () => {
    for (const name of LINKED_KNOBS) expect(knobs).toContain(name);
  });

  it.each(WHOLE_PRESETS.map((p) => [p.id, p.settings] as const))("%s: each knob is on one card, and no card has a linked knob", (_, settings) => {
    const result = wholePath(settings);
    const shown = [...cardKnobs(result).values()].flat();
    // a qdisc with no ring behind it has no card of the ring, thus the knobs of the ring alone go
    const gone = result.stages[3]!.start !== null && settings.qdisc !== "pfifo" ? ["ringSize", "bql", "interruptGap"] : [];
    expect([...shown].sort()).toEqual(knobs.filter((name) => !LINKED_KNOBS.has(name) && !gone.includes(name)).sort());
  });

  it("gives the rate of the link to the card of the ring, or to the card of the NIC when the qdisc has no ring", () => {
    const cardOf = (id: string): string | undefined => [...cardKnobs(wholePath(preset(id)))].find(([, names]) => names.includes("rate"))?.[0];
    expect(cardOf("defaults")).toBe("ring");
    expect(cardOf("nic")).toBe("nic");
  });
});
