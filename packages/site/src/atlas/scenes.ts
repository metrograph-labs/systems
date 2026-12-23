/** The sample scenes of the atlas, and their stories. Each page of the atlas adds its own scene. */
import { CONNECT_DEFAULTS, connectOf } from "./connect.ts";
import { DATAPLANES, dataplaneOf } from "./dataplane.ts";
import { FAILOVER_DEFAULTS, failoverOf } from "./failover.ts";
import { FLOW_DEFAULTS, flowOf } from "./flows.ts";
import { GUEST_PATHS, guestScene } from "./guest.ts";
import { HOST_SCENES } from "./host.ts";
import { IDEAS } from "./ideas.ts";
import { KERNEL_DEFAULTS, kernelOf } from "./kernel.ts";
import { KINDS_SCENE } from "./kinds.ts";
import { FAULT_SCENES } from "./lab.ts";
import { cardView, cardsOf, chainsView, devicesView, readHost } from "./real.ts";
import { SAMPLE_HOST } from "./samples/host.ts";
import { WIRE_SCENES } from "./wire.ts";
import type { Scene } from "./scene.ts";
import { inSequence, type Story } from "./story.ts";

/** One request, from the program to the switch: a part of each level. */
export const REQUEST_SCENE: Scene = {
  id: "request",
  title: "One request, from the program to the switch",
  kind: "sample",
  nodes: ["program", "socket", "tcp", "routes", "qdisc", "tx-ring", "nic", "cable", "switch"].map((part) => ({ id: part, part })),
  links: [
    { from: "program", to: "socket", kind: "call" },
    { from: "socket", to: "tcp", kind: "call" },
    { from: "tcp", to: "routes", kind: "lookup" },
    { from: "routes", to: "qdisc", kind: "call" },
    { from: "qdisc", to: "tx-ring", kind: "memory" },
    { from: "tx-ring", to: "nic", kind: "bus" },
    { from: "nic", to: "cable", kind: "wire" },
    { from: "cable", to: "switch", kind: "wire" },
  ],
};

/** The steps of the request have no law on this page, thus each step takes one part of the player and no time. */
export const REQUEST_STORY: Story = {
  headline: "One request goes through nine parts before it is at the switch.",
  hops: inSequence([
    { token: "call", from: "program", to: "socket", label: "The program writes the request to the socket.", takes: 0 },
    { token: "packet", from: "socket", to: "tcp", label: "TCP takes the bytes and makes a segment.", takes: 0 },
    { token: "packet", from: "tcp", to: "routes", label: "The kernel looks for the route of the destination.", takes: 0 },
    { token: "packet", from: "routes", to: "qdisc", label: "The packet waits in the queue of the device.", takes: 0 },
    { token: "descriptor", from: "qdisc", to: "tx-ring", label: "The driver writes a descriptor into the ring.", takes: 0 },
    { token: "packet", from: "tx-ring", to: "nic", label: "The card reads the descriptor and the frame.", takes: 0 },
    { token: "symbols", from: "nic", to: "cable", label: "The card puts the frame on the wire as symbols.", takes: 0 },
    { token: "symbols", from: "cable", to: "switch", label: "The switch makes the frame from the symbols.", takes: 0 },
  ]),
};

const sampleHost = readHost(SAMPLE_HOST);
const REAL_SCENES: readonly Scene[] = [devicesView(sampleHost).scene, chainsView(sampleHost)!.scene, cardView(cardsOf(sampleHost)[1]!).scene];

/** Each scene of the atlas. The gauge reads this list. */
export const SCENES: readonly Scene[] = [
  REQUEST_SCENE,
  ...WIRE_SCENES,
  KINDS_SCENE,
  ...HOST_SCENES,
  kernelOf(KERNEL_DEFAULTS).scene,
  connectOf(CONNECT_DEFAULTS).scene,
  ...GUEST_PATHS.map(({ id }) => guestScene(id)),
  failoverOf(FAILOVER_DEFAULTS).scene,
  flowOf(FLOW_DEFAULTS).scene,
  flowOf({ ...FLOW_DEFAULTS, slow: "card" }).scene,
  ...DATAPLANES.map((dataplane) => dataplaneOf({ dataplane, event: "packet" }).scene),
  ...FAULT_SCENES,
  ...IDEAS.map(({ scene }) => scene),
  ...REAL_SCENES,
];
