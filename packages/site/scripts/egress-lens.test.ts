/**
 * The lenses of the egress queue agree with the cells EQ.1 to EQ.7. Each preset of a cell gives the
 * qdisc and the bursts of the cell. The page sends each datagram that the cell sends. The page drops
 * each datagram that the cell drops, for the same reason. The cell adds the jitter of its sends and the
 * noise of the machine. Thus its band of each departure holds the departure of the page. The ring of a
 * network card has no cell: a veth has no ring. Its cases check the story of the page.
 */
import { convert, quantity, valueIn } from "@mark1russell7/quantity";
import { describe, expect, it } from "vitest";
import { EGRESS_SPECS, lawsOf, type EgressSpec } from "../../cells/src/egress.ts";
import { controlsOf, lanesOf } from "../src/model/lens.ts";
import { EGRESS_DEFAULTS, EGRESS_LENSES, EGRESS_PRESETS, egressModel, headlineOf, netemOf, ringOf, tbfOf, type EgressSettings } from "../src/model/lenses/egress.ts";

const MS = 1_000_000;

/** This function gives the preset of the page for a cell. */
const presetOf = (spec: EgressSpec): EgressSettings => {
  const preset = EGRESS_PRESETS.find((p) => p.cell === spec.plan);
  if (preset === undefined) throw new Error(`no preset for the cell ${spec.plan}`);
  return preset.settings;
};

/** This function gives the outcome of a datagram in words: sent, or dropped and why. */
const word = (outcome: { readonly kind: string; readonly why?: string }): string => (outcome.kind === "sent" ? "sent" : `dropped at the ${outcome.why}`);

const lanes = (settings: EgressSettings) => lanesOf(Object.values(EGRESS_LENSES), settings);
const verdictOf = (settings: EgressSettings, id: string): string | undefined => lanes(settings).find((lane) => lane.id === id)?.verdict;

describe("the lenses of the egress queue and the cells", () => {
  it("has one preset for each cell, and the cells set IP_RECVERR", () => {
    expect(EGRESS_PRESETS.flatMap((p) => (p.cell === null ? [] : [p.cell]))).toEqual(EGRESS_SPECS.map((spec) => spec.plan));
    for (const spec of EGRESS_SPECS) expect(presetOf(spec).recverr).toBe(true);
  });

  it.each(EGRESS_SPECS.map((spec) => [spec.plan, spec] as const))("%s: the preset gives the qdisc and the bursts of the cell", (_, spec) => {
    const settings = presetOf(spec);
    expect(settings.qdisc).toBe(spec.queue.kind);
    if (spec.queue.kind === "netem") expect(netemOf(settings)).toEqual({ latency: 0, ...spec.queue.netem });
    else expect(tbfOf(settings)).toEqual(spec.queue.tbf);
    expect(settings.train.map((burst) => ({ at: valueIn(burst.at, "ms"), count: burst.frames, payload: valueIn(burst.payload, "B") }))).toEqual(spec.bursts);
  });

  it.each(EGRESS_SPECS.map((spec) => [spec.plan, spec] as const))("%s: each datagram has the outcome of the cell, and each departure is inside the band of the cell", (_, spec) => {
    const model = egressModel(presetOf(spec));
    const laws = lawsOf(spec);
    expect(model.frames.map((frame) => word(frame.outcome))).toEqual(laws.map(word));
    model.frames.forEach((frame, index) => {
      const law = laws[index]!;
      if (frame.outcome.kind !== "sent" || law.kind !== "sent") return;
      const start = spec.bursts[frame.burst - 1]!.at * MS;
      const left = (frame.outcome.at - start) / 1e9;
      expect(left).toBeGreaterThanOrEqual(valueIn(law.left.low, "s"));
      expect(left).toBeLessThanOrEqual(valueIn(law.left.high, "s"));
    });
  });

  it("gives the times of EQ.1: one full frame each 12.112 ms", () => {
    const model = egressModel(presetOf(EGRESS_SPECS[0]!));
    expect(model.frameTime).toBe(12_112_000);
    expect(model.drain).toBe(10 * 12_112_000);
    expect(model.peak.packets).toBe(10);
  });

  it("knows a drop at the program only with IP_RECVERR", () => {
    const eq2 = presetOf(EGRESS_SPECS[1]!);
    const silent = EGRESS_PRESETS.find((p) => p.id === "silent")!.settings;
    expect(egressModel(silent).limitDrops).toBe(10);
    expect(verdictOf(eq2, "program")).toBe("detects");
    expect(verdictOf(silent, "program")).toBe("silent");
    expect(verdictOf(eq2, "qdisc")).toBe("detects");
    expect(verdictOf(silent, "qdisc")).toBe("detects");
    expect(headlineOf(eq2)).toContain("ENOBUFS");
    expect(headlineOf(silent)).toContain("does not know");
  });

  it("drops a frame longer than the bucket of tbf before its queue", () => {
    const model = egressModel(presetOf(EGRESS_SPECS[6]!));
    expect(model.sizeDrops).toBe(1);
    expect(model.limitDrops).toBe(0);
    expect(model.maxSize).toBe(1500);
  });

  it("sends each datagram of the defaults of Linux, with no drop and a silent program", () => {
    const model = egressModel(EGRESS_DEFAULTS);
    expect(model.sent).toBe(10);
    expect(model.firstDrop).toBeNull();
    expect(lanes(EGRESS_DEFAULTS).map((lane) => [lane.id, lane.verdict])).toEqual([
      ["program", "silent"],
      ["qdisc", "silent"],
      ["device", "recovers"],
    ]);
  });

  it("warns on the device when a payload is larger than the MTU less the headers of UDP and IP", () => {
    const big = { ...EGRESS_DEFAULTS, train: [{ ...EGRESS_DEFAULTS.train[0]!, payload: quantity(1473, "B") }] };
    expect(lanes(EGRESS_DEFAULTS).find((lane) => lane.id === "device")?.warning).toBeNull();
    expect(lanes(big).find((lane) => lane.id === "device")?.warning).not.toBeNull();
  });

  it("converts the rate of the qdisc in bytes", () => {
    expect(netemOf(EGRESS_DEFAULTS).rate).toBe(125_000);
    expect(valueIn(convert(quantity(10, "Mbit/s"), "B/s"), "B/s")).toBe(1_250_000);
  });

  it("shows each knob of the settings on one lens", () => {
    const controls = controlsOf<EgressSettings>(Object.values(EGRESS_LENSES));
    const shown = [...controls.values()].flat();
    expect(new Set(shown).size).toBe(shown.length);
    expect([...shown].sort()).toEqual(Object.keys(EGRESS_DEFAULTS).sort());
  });
});

/** This function gives the settings of a preset by its id. */
const byId = (id: string): EgressSettings => EGRESS_PRESETS.find((p) => p.id === id)!.settings;

describe("the lens of the ring of a network card", () => {
  const WIRE = 12_304;
  const on = byId("ring");
  const off = byId("ring-hidden");

  it("gives a lane only for a pfifo: a qdisc with a rate keeps the ring empty", () => {
    expect(lanes(EGRESS_DEFAULTS).map((lane) => lane.id)).not.toContain("ring");
    expect(lanes(on).map((lane) => lane.id)).toEqual(["program", "qdisc", "ring", "device"]);
    expect(egressModel(EGRESS_DEFAULTS).ring).toBeNull();
    expect(egressModel(EGRESS_DEFAULTS).frames.every((frame) => frame.wire === null)).toBe(true);
  });

  it("differs only in the byte queue limits between its two presets", () => {
    expect({ ...on, bql: false }).toEqual(off);
    expect(ringOf(on)).toEqual({ limit: 20, rate: 125_000_000, descriptors: 256, interval: 162_000, bql: {} });
    expect(ringOf(off).bql).toBeNull();
  });

  it("fills the pfifo and drops with the byte queue limits", () => {
    const model = egressModel(on);
    // one frame goes to the ring at once, and 20 frames fill the pfifo
    expect([model.sent, model.limitDrops, model.firstDrop?.n]).toEqual([21, 19, 22]);
    expect(model.peak.packets).toBe(20);
    expect(verdictOf(on, "qdisc")).toBe("detects");
    // Linux sets IP_RECVERR off, thus the program does not know
    expect(verdictOf(on, "program")).toBe("silent");
  });

  it("hides the queue in the ring with no byte queue limits", () => {
    const model = egressModel(off);
    expect([model.sent, model.limitDrops, model.peak.packets]).toEqual([40, 0, 0]);
    expect(model.ring?.peak.packets).toBe(40);
    // the last frame waits for the 39 frames before it, and the qdisc counts none of that time
    expect(model.ring?.longestWait).toBe(39 * WIRE);
    expect([model.firstLeave, model.drain, model.ring?.idle]).toEqual([WIRE, 40 * WIRE, 0]);
    expect(verdictOf(off, "qdisc")).toBe("silent");
  });

  it("leaves the wire idle while the byte limit is small", () => {
    const ring = egressModel(on).ring!;
    expect(ring.idle).toBeGreaterThan(0);
    // with no gap between the interrupts, each frame follows the frame before it
    expect(egressModel({ ...on, interruptGap: quantity(0, "us") }).ring?.idle).toBe(0);
  });

  it("ends the story at the last interrupt, after the last frame on the wire", () => {
    for (const settings of [on, off]) {
      const model = egressModel(settings);
      expect(model.end).toBe(model.ring?.completions.at(-1)?.at);
      expect(model.end).toBeGreaterThanOrEqual(model.drain!);
      expect(model.backlog.at(-1)?.packets).toBe(0);
      expect(model.ring?.backlog.at(-1)?.packets).toBe(0);
    }
  });

  it("prints a time of the wire in microseconds", () => {
    expect(lanes(off).find((lane) => lane.id === "qdisc")?.facts.find((fact) => fact.label === "One frame on the wire")?.value).toBe("1,514 B in 12.3 µs");
    expect(headlineOf(off)).toBe("pfifo limit 20 sends each of the 40 datagrams. The last frame leaves at 492.2 µs.");
  });
});
