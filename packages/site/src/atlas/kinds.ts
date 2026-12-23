/** One host with each kind of NIC. The virtual devices are above the hardware that carries their frames. */
import type { Scene } from "./scene.ts";
import { inSequence, type Story } from "./story.ts";

export const KINDS_SCENE: Scene = {
  id: "nic-kinds",
  title: "One host with each kind of NIC",
  kind: "sample",
  nodes: [
    ...["virtio-net", "tun", "veth", "bridge", "macvlan", "ipvlan", "bond", "nic-onboard", "nic-queues", "nic-rdma", "nic-smart", "nic-dpu"].map((part) => ({ id: part, part })),
    { id: "cable", part: "cable" },
    { id: "switch-port", part: "switch-port" },
  ],
  links: [
    { from: "virtio-net", to: "tun", kind: "memory" },
    { from: "tun", to: "bridge", kind: "call" },
    { from: "veth", to: "bridge", kind: "call" },
    { from: "bridge", to: "bond", kind: "call" },
    { from: "bond", to: "nic-onboard", kind: "bus" },
    { from: "bond", to: "nic-queues", kind: "bus" },
    { from: "macvlan", to: "nic-rdma", kind: "bus" },
    { from: "ipvlan", to: "nic-smart", kind: "bus" },
    ...["nic-onboard", "nic-queues", "nic-rdma", "nic-smart", "nic-dpu"].map((from) => ({ from, to: "cable", kind: "wire" as const })),
    { from: "cable", to: "switch-port", kind: "wire" },
  ],
};

export const KINDS_STORY: Story = {
  headline: "A frame of a guest goes through four virtual devices before it is at a card.",
  hops: inSequence([
    { token: "packet", from: "virtio-net", to: "tun", label: "The backend on the host takes the frame of the guest and gives it to a tap.", takes: 0 },
    { token: "packet", from: "tun", to: "bridge", label: "The tap is a port of the bridge.", takes: 0 },
    { token: "packet", from: "bridge", to: "bond", label: "The bridge knows the port of the address.", takes: 0 },
    { token: "packet", from: "bond", to: "nic-queues", label: "The bond selects one of its two cards.", takes: 0 },
    { token: "symbols", from: "nic-queues", to: "cable", label: "The card puts the frame on the wire.", takes: 0 },
    { token: "symbols", from: "cable", to: "switch-port", label: "The port of the switch gets the frame.", takes: 0 },
  ]),
};
