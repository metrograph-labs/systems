/**
 * Many flows through a card with a flow table. The first packet of a flow goes to the slow path: a virtual switch on the
 * host, or on the cores of the card. The switch installs an entry, and the card then does the work of the flow. The law is
 * `flowTableSchedule` of `@mark1russell7/automata`.
 */
import { flowTableSchedule, type FlowOutcome, type FlowReason, type FlowTableSchedule } from "@mark1russell7/automata";
import type { PartFact } from "./part.ts";
import type { Scene, SceneLink } from "./scene.ts";
import { inSequence, type Step, type Story } from "./story.ts";

export interface FlowSettings {
  /** the virtual switch operates on the host, or on the cores of a DPU */
  readonly slow: "host" | "card";
  readonly flows: number;
  /** the packets of each flow */
  readonly packets: number;
  /** the time between two packets of one flow, in microseconds */
  readonly gap: number;
  /** the entries of the table */
  readonly capacity: number;
  /** the time to install an entry, in microseconds */
  readonly install: number;
  /** the time with no packet that removes an entry, in milliseconds */
  readonly idle: number;
  /** the packet of the story: the flow and its packet, from 1 */
  readonly flow: number;
  readonly packet: number;
}

export const FLOW_DEFAULTS: FlowSettings = { slow: "host", flows: 8, packets: 12, gap: 100, capacity: 64, install: 250, idle: 10_000, flow: 1, packet: 1 };

export const FLOW_PRESETS: ReadonlyArray<{ readonly id: string; readonly label: string; readonly settings: Partial<FlowSettings> }> = [
  { id: "first", label: "The first packet", settings: {} },
  { id: "later", label: "A later packet", settings: { packet: 8 } },
  { id: "installing", label: "Before the entry operates", settings: { packet: 2 } },
  { id: "full", label: "A table that is too small", settings: { flows: 12, capacity: 6, flow: 9, packet: 6 } },
  { id: "dpu", label: "The slow path in the card", settings: { slow: "card" } },
];

const US = 1000;
const MS = 1_000_000;

/** This function gives the path of each packet. The flows start one after the other, in the time of one gap. */
export const flowsOf = (settings: FlowSettings): FlowTableSchedule => {
  const { flows, packets, gap } = settings;
  const list = Array.from({ length: packets * flows }, (_, index) => ({ flow: String((index % flows) + 1), at: Math.floor(index / flows) * gap * US + Math.floor(((index % flows) * gap * US) / flows) }));
  return flowTableSchedule(list, { capacity: settings.capacity, install: settings.install * US, idle: settings.idle * MS });
};

/** This function gives the packet of the story: its flow and its number are in the range of the settings. */
export const chosenPacket = (settings: FlowSettings, schedule: FlowTableSchedule): FlowOutcome => schedule.outcomes[(Math.min(settings.packet, settings.packets) - 1) * settings.flows + Math.min(settings.flow, settings.flows) - 1]!;

export const REASONS: Readonly<Record<FlowReason, string>> = {
  hit: "The card has an entry, thus no core sees the packet.",
  first: "The card has no entry. The virtual switch finds the action and installs an entry.",
  installing: "The virtual switch asked for an entry, and the entry does not operate yet.",
  full: "The table is full, thus each packet of this flow takes the slow path.",
};

const PAGE = { text: "The settings of this page" };
const LAW = { text: "The laws of this site, `@mark1russell7/automata`" };

/** This function gives the scene and the story of one packet, with the paths of all the packets. */
export const flowOf = (settings: FlowSettings): { readonly scene: Scene; readonly story: Story; readonly schedule: FlowTableSchedule; readonly packet: FlowOutcome } => {
  const schedule = flowsOf(settings);
  const packet = chosenPacket(settings, schedule);
  const { reason } = packet;
  const dpu = settings.slow === "card";
  const slow = packet.path === "slow";
  const count = (label: string, value: number, source: PartFact["source"]): PartFact => ({ label, value: value.toLocaleString("en-US"), source });
  const link = (from: string, to: string, kind: SceneLink["kind"]): SceneLink => ({ from, to, kind });
  const slowState = { state: slow ? "up" : "idle" };
  const scene: Scene = {
    id: dpu ? "flows-dpu" : "flows",
    title: dpu ? "A DPU with a flow table, and the slow path on its own cores" : "A smart NIC with a flow table, and the slow path on the host",
    kind: "sample",
    nodes: [
      { id: "guest-stack", part: "guest-stack" },
      { id: "vswitch", part: "vswitch", ...slowState },
      ...(dpu ? [{ id: "card-cores", part: "card-cores", ...slowState }] : []),
      { id: "representor", part: "representor", ...slowState },
      { id: "flow-table", part: "flow-table", state: reason === "hit" ? "hit" : reason === "full" ? "full" : "miss", facts: [count("Entries that it can hold", settings.capacity, PAGE), count("Largest count of entries in use", schedule.most, LAW)] },
      { id: "vf", part: "vf" },
      { id: "cable", part: "cable" },
    ],
    links: [
      link("cable", "flow-table", "wire"),
      link("flow-table", "vf", "bus"),
      link("vf", "guest-stack", "memory"),
      ...(dpu ? [link("flow-table", "card-cores", "bus"), link("card-cores", "representor", "call")] : [link("flow-table", "representor", "bus")]),
      link("representor", "vswitch", "call"),
    ],
  };
  const step = (from: string, to: string, label: string, more: Partial<Step> = {}): Step => ({ token: "packet", from, to, label, takes: 0, ...more });
  const up = dpu ? { via: ["card-cores"] } : {};
  const steps: Step[] = [step("cable", "flow-table", "A packet comes from the wire, and the card looks for its flow.", { verdict: reason === "hit" ? "match" : "no match" })];
  if (slow) {
    steps.push(step("flow-table", "representor", dpu ? "The packet goes to the cores of the card." : "The packet goes to the host.", up), step("representor", "vswitch", "The virtual switch looks through all its rules."));
    if (reason === "first") steps.push(step("vswitch", "flow-table", "The virtual switch installs an entry for the flow.", { token: "descriptor", via: dpu ? ["representor", "card-cores"] : ["representor"] }));
    steps.push(step("vswitch", "representor", "The virtual switch sends the packet to the port of the guest."), step("representor", "flow-table", "The packet goes back into the card.", up));
  }
  steps.push(step("flow-table", "vf", "The card does the action: it gives the packet to the function of the guest."), step("vf", "guest-stack", "The function writes the packet into the memory of the guest."));
  const share = schedule.outcomes.filter((outcome) => outcome.path === "card").length;
  const refused = new Set(schedule.outcomes.filter((outcome) => outcome.reason === "full").map((outcome) => outcome.flow)).size;
  return {
    scene,
    story: { headline: `${REASONS[reason]} In all, the card does ${share} of ${schedule.outcomes.length} packets.${refused === 0 ? "" : ` The table has no room for ${refused} of ${settings.flows} flows.`}`, hops: inSequence(steps) },
    schedule,
    packet,
  };
};
