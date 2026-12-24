// The terms of the law of one egress cell, from the readings of its counted runs. This file has no input and no
// output, thus its test needs no record.

import { valueIn } from "@mark1russell7/quantity";
import { udpFrameLength } from "@mark1russell7/automata";
import { LATE, scheduleOf, type EgressSpec } from "../../cells/src/egress.ts";
import type { EgressPacketLaw, EgressPrediction, EgressReading } from "../../harness/src/index.ts";
import type { QueueTerm } from "../src/components/QueueResults.tsx";
import { round, secondsOf } from "./records.ts";
import { termOf } from "./terms.ts";

type Sent = Extract<EgressPacketLaw, { kind: "sent" }>;

const nanos = (time: EgressReading["step"]): number => Math.round(valueIn(time, "ns"));

/**
 * This function gives the most that a departure of one run comes after its law, in seconds. The law here takes
 * the measured arrivals of the run, and not the corners of the prediction. Thus the value holds only the timer
 * of the qdisc and the path to the device. It is the value that sets the late slack of the cells.
 */
export const latenessOf = (spec: Pick<EgressSpec, "queue" | "bursts">, reading: EgressReading): number | null => {
  let last = 0;
  const packets = reading.packets.map((packet) => {
    // two stamps of one time can differ by the rounding of the record: an arrival does not go back
    last = Math.max(last, nanos(reading.starts[packet.burst]!) + nanos(packet.arrived));
    return { at: last, length: udpFrameLength(spec.bursts[packet.burst]!.payload) };
  });
  const late = scheduleOf(spec.queue, packets).flatMap((outcome, index) => {
    const packet = reading.packets[index]!;
    return outcome.kind === "sent" && packet.left !== null ? [nanos(reading.starts[packet.burst]!) + nanos(packet.left) - outcome.at] : [];
  });
  return late.length === 0 ? null : round(Math.max(...late) / 1e9);
};

/** This function gives each term of the law of one cell. Each reading is in the sequence of the runs. */
export const egressTermsOf = (spec: Pick<EgressSpec, "queue" | "bursts">, law: EgressPrediction, readings: readonly EgressReading[]): QueueTerm[] => {
  const dropped = law.packets.filter((packet) => packet.kind === "dropped").length;
  const drops = (reading: EgressReading): number => reading.packets.filter((packet) => packet.outcome === "dropped").length;
  const taken = law.packets.length - dropped;
  let from = 0;
  const bursts = law.bursts.flatMap((burst, index) => {
    const keys = law.packets.slice(from, from + burst.count).flatMap((packet, n) => (packet.kind === "sent" ? [{ key: from + n, left: (packet as Sent).left }] : []));
    from += burst.count;
    const name = law.bursts.length === 1 ? "" : ` of burst ${index + 1}`;
    const time = (which: string, at: (typeof keys)[number]): QueueTerm =>
      termOf(`the ${which}departure${name}`, "s", secondsOf(at.left.low)!, secondsOf(at.left.high)!, readings.map((reading) => secondsOf(reading.packets.find((packet) => packet.key === at.key)?.left)));
    const first = keys[0];
    if (first === undefined) return [];
    return keys.length === 1 ? [time("", first)] : [time("first ", first), time("last ", keys.at(-1)!)];
  });
  return [
    termOf("the datagrams that the qdisc takes", "count", taken, taken, readings.map((reading) => reading.packets.length - drops(reading))),
    termOf("the datagrams that the qdisc drops", "count", dropped, dropped, readings.map(drops)),
    ...bursts,
    termOf("the latest departure after its law", "s", 0, LATE / 1e9, readings.map((reading) => latenessOf(spec, reading))),
  ];
};
