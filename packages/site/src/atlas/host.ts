/**
 * One frame between a program and a card. The settings give the direction, the size, the place of each part on the two
 * NUMA nodes, the PCIe link and the coalescing. The times come from the laws of `@mark1russell7/automata`, over the costs
 * of `HOST_COSTS`. Those costs are assumptions of this page, and no run of this repository measured them.
 */
import { ethernetWireTime, hostReceive, hostSend, pcieRate, receiveSchedule, type HostCosts, type HostPath, type PcieLink, type ReceiveSchedule, type ReceiveStepId, type SendStepId } from "@mark1russell7/automata";
import type { PartFact } from "./part.ts";
import type { Scene, SceneLink, SceneNode } from "./scene.ts";
import { inSequence, type Step, type Story } from "./story.ts";

/** The costs of the sample machine: assumptions with a usual order of size, in nanoseconds and in bytes per second. */
export const HOST_COSTS: HostCosts = { call: 100, stack: 1500, cache: 5, memory: 90, cross: 60, mmio: 100, dmaRead: 800, dmaWrite: 400, interrupt: 1500, wake: 3000, copyRate: 10_000_000_000 };

type NumaNode = 0 | 1;

export interface HostSettings {
  readonly direction: "send" | "receive";
  /** the bytes of the frame, with its header */
  readonly bytes: number;
  readonly program: NumaNode;
  readonly interrupt: NumaNode;
  readonly card: NumaNode;
  readonly generation: PcieLink["generation"];
  readonly lanes: number;
  /** the rate of the wire, in Gbit/s */
  readonly wire: number;
  /** `rx-usecs` or `tx-usecs`, in microseconds */
  readonly usecs: number;
  /** `rx-frames` or `tx-frames`. 0 is no limit */
  readonly frames: number;
  /** the descriptors of the receive ring */
  readonly ring: number;
  /** the frames of the train that arrives at the rate of the wire */
  readonly train: number;
}

export const HOST_DEFAULTS: HostSettings = { direction: "send", bytes: 1514, program: 0, interrupt: 0, card: 0, generation: 3, lanes: 8, wire: 10, usecs: 0, frames: 0, ring: 256, train: 32 };

export const HOST_PRESETS: ReadonlyArray<{ readonly id: string; readonly label: string; readonly settings: Partial<HostSettings> }> = [
  { id: "send", label: "One send", settings: {} },
  { id: "receive", label: "One receive", settings: { direction: "receive" } },
  { id: "far", label: "Program on the far node", settings: { direction: "receive", program: 1 } },
  { id: "irq", label: "Interrupt on the far node", settings: { direction: "receive", interrupt: 1 } },
  { id: "coalesce", label: "Coalescing, 50 µs", settings: { direction: "receive", usecs: 50 } },
  { id: "full", label: "A ring that is too small", settings: { direction: "receive", usecs: 50, ring: 16, train: 48 } },
];

/** NAPI takes the cost of one access to the memory and the work of the stack for each frame of a train. */
const PER_FRAME = HOST_COSTS.memory + HOST_COSTS.stack;
const NS_PER_US = 1000;
const GBIT = 125_000_000;

const linkOf = (settings: HostSettings): PcieLink => ({ generation: settings.generation, lanes: settings.lanes, payload: 256 });
const wireTime = (settings: HostSettings): number => ethernetWireTime(settings.bytes, settings.wire * GBIT);

/** This function gives the schedule of the train of frames in the receive ring. */
export const trainOf = (settings: HostSettings): ReceiveSchedule => {
  const gap = wireTime(settings);
  return receiveSchedule(Array.from({ length: settings.train }, (_, index) => index * gap), { descriptors: settings.ring, delay: settings.usecs * NS_PER_US, frames: settings.frames, interrupt: HOST_COSTS.interrupt, perFrame: PER_FRAME });
};

/** This function gives one sentence for the train: its interrupts, its drops and the largest time in the ring. */
export const trainText = (schedule: ReceiveSchedule): string => {
  const dropped = schedule.outcomes.filter((outcome) => outcome.kind === "dropped").length;
  const longest = Math.max(0, ...schedule.outcomes.map((outcome) => (outcome.kind === "received" ? outcome.done - outcome.at : 0)));
  const interrupts = schedule.interrupts.length;
  return `${schedule.outcomes.length} frames give ${interrupts} ${interrupts === 1 ? "interrupt" : "interrupts"}. The ring holds up to ${schedule.most} frames, and it drops ${dropped}. The longest time to the end of NAPI is ${(longest / NS_PER_US).toFixed(1)} µs.`;
};

const side = (node: NumaNode): "a" | "b" => (node === 0 ? "a" : "b");
const ASSUMED = { text: "An assumption of this page, not a measurement" };
const LAW = { text: "The laws of this site, `@mark1russell7/automata`" };

/** The scene of the settings: the left half is node 0, and the right half is node 1. */
export const hostScene = (settings: HostSettings): Scene => {
  const { program, interrupt, card } = settings;
  const nodeFact = (node: NumaNode): PartFact => ({ label: "NUMA node", value: String(node), source: { text: "The settings of this page" } });
  const place = (id: string, part: string, node: NumaNode, more: Partial<SceneNode> = {}): SceneNode => ({ id, part, side: side(node), ...more, facts: [nodeFact(node), ...(more.facts ?? [])] });
  const link = (from: string, to: string, kind: SceneLink["kind"]): SceneLink => ({ from, to, kind });
  const rate: PartFact = { label: "Rate of the link", value: `${(pcieRate(linkOf(settings)) / 1e9).toFixed(2)} GB/s, generation ${settings.generation} with ${settings.lanes} lanes`, source: LAW };
  return {
    id: "host-path",
    title: "One frame between a program and a card, on a machine with two NUMA nodes",
    kind: "sample",
    nodes: [
      place("program", "program", program),
      place("ring", settings.direction === "send" ? "tx-ring" : "rx-ring", card),
      place("core-app", "core", program, { label: "Core, program", facts: [{ label: "Rate of a copy", value: `${HOST_COSTS.copyRate / 1e9} GB/s`, source: ASSUMED }] }),
      place("core-irq", "core", interrupt, { label: "Core, IRQ", facts: [{ label: "From the message to NAPI", value: `${HOST_COSTS.interrupt} ns`, source: ASSUMED }] }),
      place("cache", "cache", program, { label: "Its caches" }),
      place("memory-0", "memory", 0, { label: "Memory 0" }),
      place("memory-1", "memory", 1, { label: "Memory 1" }),
      place("controller-0", "memory-controller", 0, { label: "Controller 0" }),
      place("controller-1", "memory-controller", 1, { label: "Controller 1" }),
      place("root", "root-complex", card, { facts: [rate] }),
      place("iommu", "iommu", card),
      place("bar", "bar", card),
      place("dma", "dma", card, { facts: [{ label: "Round trip of a read", value: `${HOST_COSTS.dmaRead} ns, with no data`, source: ASSUMED }] }),
      place("msix", "msix", card),
      place("cable", "cable", card),
    ],
    links: [
      link("program", "core-app", "call"),
      link("core-app", "cache", "memory"),
      link("cache", "controller-0", "memory"),
      link("cache", "controller-1", "memory"),
      link("controller-0", "memory-0", "memory"),
      link("controller-1", "memory-1", "memory"),
      link("core-app", "ring", "memory"),
      link("core-irq", "ring", "memory"),
      link("core-irq", "core-app", "call"),
      link("core-app", "root", "bus"),
      link("core-irq", "root", "bus"),
      link("root", "iommu", "bus"),
      link("iommu", "memory-0", "memory"),
      link("iommu", "memory-1", "memory"),
      link("iommu", "ring", "memory"),
      link("root", "bar", "bus"),
      link("root", "dma", "bus"),
      link("root", "msix", "bus"),
      link("dma", "cable", "wire"),
    ],
  };
};

/** The move of each step of a send: the token, the nodes and the sentence. `P` is the memory of the program. */
const sendMoves = (at: { readonly program: string; readonly controller: string }): Readonly<Record<SendStepId, Omit<Step, "takes">>> => ({
  call: { token: "call", from: "program", to: "core-app", label: "The program calls send." },
  copy: { token: "packet", from: "core-app", via: ["cache", at.controller], to: at.program, label: "The core copies the data into the buffer of the socket." },
  stack: { token: "packet", from: "core-app", to: "core-app", label: "TCP, IP and the qdisc make the frame." },
  descriptor: { token: "descriptor", from: "core-app", to: "ring", label: "The driver writes a descriptor with the address of the frame." },
  doorbell: { token: "call", from: "core-app", via: ["root"], to: "bar", label: "The driver writes the doorbell by MMIO." },
  "read-descriptor": { token: "descriptor", from: "ring", via: ["iommu", "root"], to: "dma", label: "The card is the bus master. It reads the descriptor by DMA." },
  "read-data": { token: "packet", from: at.program, via: ["iommu", "root"], to: "dma", label: "The card reads the frame by DMA." },
  completion: { token: "descriptor", from: "dma", via: ["root", "iommu"], to: "ring", label: "The card writes the completion into the ring." },
  held: { token: "interrupt", from: "msix", to: "msix", label: "The card holds the interrupt for more frames." },
  interrupt: { token: "interrupt", from: "msix", via: ["root"], to: "core-irq", label: "The MSI-X message starts NAPI on the core of the interrupt." },
  free: { token: "descriptor", from: "ring", to: "core-irq", label: "NAPI reads the completion and frees the buffer." },
});

/** The move of each step of a receive. `card` is the memory of the node of the card. */
const receiveMoves = (at: { readonly card: string; readonly controller: string }): Readonly<Record<ReceiveStepId, Omit<Step, "takes">>> => ({
  "write-data": { token: "packet", from: "dma", via: ["root", "iommu"], to: at.card, label: "The card writes the frame into an empty buffer by DMA." },
  "write-descriptor": { token: "descriptor", from: "dma", via: ["root", "iommu"], to: "ring", label: "The card marks the descriptor as done." },
  held: { token: "interrupt", from: "msix", to: "msix", label: "The card holds the interrupt for more frames." },
  interrupt: { token: "interrupt", from: "msix", via: ["root"], to: "core-irq", label: "The MSI-X message starts NAPI on the core of the interrupt." },
  poll: { token: "descriptor", from: "ring", to: "core-irq", label: "NAPI polls the ring and takes the frame." },
  stack: { token: "packet", from: "core-irq", to: "core-irq", label: "IP and TCP put the data in the buffer of the socket." },
  wake: { token: "call", from: "core-irq", to: "core-app", label: "The kernel wakes the program." },
  copy: { token: "packet", from: at.card, via: [at.controller, "cache"], to: "core-app", label: "The core copies the data to the program." },
  call: { token: "call", from: "core-app", to: "program", label: "The call returns to the program." },
});

/** This function gives the scene and the story of the settings. */
export const hostOf = (settings: HostSettings): { readonly scene: Scene; readonly story: Story } => {
  const { direction, bytes, program, interrupt, card, usecs, frames } = settings;
  // one frame alone waits the full delay, or no time when each frame gives an interrupt
  const path: HostPath = { bytes, costs: HOST_COSTS, places: { program, interrupt, card }, link: linkOf(settings), held: frames === 1 ? 0 : usecs * NS_PER_US };
  const timed = <Id extends string>(steps: ReadonlyArray<{ readonly id: Id; readonly takes: number; readonly copies: number; readonly cross: boolean }>, moves: Readonly<Record<Id, Omit<Step, "takes">>>): Array<Step & { readonly id: Id }> =>
    steps.filter((step) => step.id !== "held" || step.takes > 0).map(({ id, takes, copies, cross }) => ({ id, ...moves[id], takes, ...(copies > 0 ? { copies } : {}), ...(cross ? { cross } : {}) }));
  const wire = wireTime(settings);
  let steps: Step[];
  if (direction === "send") {
    const moves = sendMoves({ program: `memory-${program}`, controller: `controller-${program}` });
    steps = timed(hostSend(path), moves).flatMap(({ id, ...step }): Step[] => (id === "completion" ? [{ token: "symbols", from: "dma", to: "cable", label: "The card sends the frame on the wire.", takes: wire }, step] : [step]));
  } else {
    const moves = receiveMoves({ card: `memory-${card}`, controller: `controller-${card}` });
    steps = [{ token: "symbols", from: "cable", to: "dma", label: "The frame comes from the wire.", takes: wire }, ...timed(hostReceive(path), moves).map(({ id: _id, ...step }): Step => step)];
  }
  const hops = inSequence(steps);
  const crosses = hops.filter((hop) => hop.cross === true).length;
  const slowest = steps.reduce((most, step) => (step.takes > most.takes ? step : most));
  return {
    scene: hostScene(settings),
    story: { headline: `${direction === "send" ? "One send" : "One receive"} copies the data one time and goes ${crosses === 0 ? "never" : crosses === 1 ? "one time" : `${crosses} times`} between the two nodes. Its longest step: ${slowest.label}`, hops },
  };
};

/** The scene of the memory that a group of processes uses. */
export const MEMORY_SCENE: Scene = {
  id: "host-memory",
  title: "The memory of a group of processes",
  kind: "sample",
  nodes: [
    { id: "program", part: "program" },
    { id: "core", part: "core" },
    { id: "alu", part: "alu" },
    { id: "cgroup", part: "cgroup", state: "high" },
    { id: "page-cache", part: "page-cache", state: "reclaimed" },
    { id: "memory", part: "memory" },
  ],
  links: [
    { from: "program", to: "core", kind: "call" },
    { from: "core", to: "alu", kind: "bus" },
    { from: "alu", to: "cgroup", kind: "memory" },
    { from: "cgroup", to: "page-cache", kind: "memory" },
    { from: "page-cache", to: "memory", kind: "memory" },
    { from: "cgroup", to: "memory", kind: "memory" },
  ],
};

export const MEMORY_STORY: Story = {
  headline: "The kernel counts each page of the group. It takes the page cache back before it stops a process.",
  hops: inSequence([
    { token: "call", from: "program", to: "core", label: "The program touches a new page.", takes: 0 },
    { token: "call", from: "core", to: "alu", label: "The store of the register has no page: a page fault.", takes: 0 },
    { token: "call", from: "alu", to: "cgroup", label: "The kernel charges the page to the cgroup.", takes: 0, verdict: "above memory.high" },
    { token: "packet", from: "cgroup", to: "page-cache", label: "The kernel takes a clean page of a file back.", takes: 0 },
    { token: "packet", from: "page-cache", to: "memory", label: "The page is free again.", takes: 0 },
    { token: "packet", from: "memory", to: "cgroup", label: "The program gets the page, and its task sleeps.", takes: 0 },
  ]),
};

/** Each scene of the host, for the gauge. */
export const HOST_SCENES: readonly Scene[] = [hostScene(HOST_DEFAULTS), { ...hostScene({ ...HOST_DEFAULTS, direction: "receive" }), id: "host-receive" }, MEMORY_SCENE];
