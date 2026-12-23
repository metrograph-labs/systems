/** The kinds of NIC. The hardware kinds are on the level of the card, and the virtual kinds are devices of the kernel. */
import { UP_DOWN, kernelDoc, manPage, type Part, type Source } from "../part.ts";

/** This function gives the source of a file of Linux 7.0. */
const linux = (file: string): Source => ({ text: `Linux v7.0, ${file}` });
const VIRTIO: Source = { text: "VIRTIO 1.2, section 5.1", href: "https://docs.oasis-open.org/virtio/virtio/v1.2/virtio-v1.2.html" };

const CARRIER = [...UP_DOWN, { id: "no-carrier", label: "has no carrier", tone: "critical" }] as const;

export const NIC_PARTS: readonly Part[] = [
  {
    id: "nic-onboard",
    level: "card",
    title: "An onboard NIC",
    short: "Onboard NIC",
    shape: "device",
    what: "A small NIC on the main board, with one port and a few queues.",
    ports: ["PCIe", "the wire"],
    states: CARRIER,
    facts: [{ label: "Queues of the Intel I210", value: "4 to receive and 4 to send", source: { text: "Intel Ethernet Controller I210 datasheet" } }],
  },
  {
    id: "nic-queues",
    level: "card",
    title: "A PCIe NIC with many queues",
    short: "PCIe NIC",
    shape: "device",
    what: "A card in a PCIe slot with many queues. RSS puts each flow on one queue, thus each core has its own queue and no lock.",
    ports: ["PCIe", "the wire"],
    states: CARRIER,
    facts: [
      { label: "The hash of RSS", value: "Toeplitz, over the addresses and the ports", source: kernelDoc("networking/scaling") },
      { label: "The command that sets the count of queues", value: "ethtool -L", source: manPage("ethtool", 8) },
    ],
  },
  {
    id: "nic-rdma",
    level: "card",
    title: "An RDMA NIC",
    short: "RDMA NIC",
    shape: "device",
    what: "The card reads and writes the memory of a program directly. The program gives it work through a queue pair, with no system call for each message.",
    ports: ["PCIe", "the wire"],
    states: CARRIER,
    facts: [{ label: "The interface of user space", value: "the verbs of libibverbs", source: kernelDoc("infiniband/user_verbs") }],
  },
  {
    id: "nic-smart",
    level: "card",
    title: "A smart NIC",
    short: "Smart NIC",
    shape: "device",
    what: "A card with a pipeline that the host can program, in an FPGA or in an ASIC. It does the work of a flow in place of the host.",
    ports: ["PCIe", "the wire"],
    states: CARRIER,
    facts: [{ label: "The interface for the flows", value: "tc flower, with skip_sw", source: manPage("tc-flower", 8) }],
  },
  {
    id: "nic-dpu",
    level: "card",
    title: "A DPU",
    short: "DPU",
    shape: "device",
    what: "A smart NIC with its own cores, its own memory and its own Linux. The host sees only the functions that the DPU gives it.",
    ports: ["PCIe", "the wire", "a port of management"],
    states: CARRIER,
    facts: [{ label: "The devices that stand for its ports", value: "representors, in the switchdev mode", source: kernelDoc("networking/representors") }],
  },
  {
    id: "virtio-net",
    level: "device",
    title: "A virtio-net device",
    short: "virtio-net",
    shape: "device",
    what: "The NIC of a guest that the host makes in software. The guest and the host share its rings in memory.",
    ports: ["the stack of the guest", "a backend on the host"],
    states: CARRIER,
    facts: [
      { label: "Pairs of queues", value: "1 to 32,768, with VIRTIO_NET_F_MQ", source: VIRTIO },
      { label: "A frame of the guest", value: "can have no checksum, with VIRTIO_NET_F_CSUM", source: VIRTIO },
    ],
  },
  {
    id: "veth",
    level: "device",
    title: "A veth pair",
    short: "veth",
    shape: "device",
    what: "Two devices that are the two ends of one virtual cable. A frame that goes into one end comes out of the other end, also in a different network namespace.",
    ports: ["one end", "the other end"],
    states: UP_DOWN,
    facts: [{ label: "A down end", value: "takes the carrier of the other end", source: manPage("veth", 4) }],
  },
  {
    id: "tun",
    level: "device",
    title: "A tun or tap device",
    short: "tun / tap",
    shape: "device",
    what: "A device with a program at its far end. A tun gives IP packets to the program, and a tap gives Ethernet frames.",
    ports: ["the stack", "a file descriptor"],
    states: UP_DOWN,
    facts: [{ label: "Its file", value: "/dev/net/tun", source: kernelDoc("networking/tuntap") }],
  },
  {
    id: "bridge",
    level: "device",
    title: "A bridge",
    short: "Bridge",
    shape: "switch",
    what: "A switch in the kernel. It learns the address behind each port, and it sends each frame to one port or to all ports.",
    ports: ["each of its ports", "the stack"],
    states: UP_DOWN,
    facts: [{ label: "Time that it keeps an address", value: "300 s at the default", source: kernelDoc("networking/bridge") }],
  },
  {
    id: "macvlan",
    level: "device",
    title: "A macvlan device",
    short: "macvlan",
    shape: "device",
    what: "A second device on one NIC, with its own MAC address. A frame goes to the device that has its address.",
    ports: ["the stack", "the device below"],
    states: UP_DOWN,
    facts: [{ label: "Its modes", value: "private, vepa, bridge, passthru and source", source: manPage("ip-link", 8) }],
  },
  {
    id: "ipvlan",
    level: "device",
    title: "An ipvlan device",
    short: "ipvlan",
    shape: "device",
    what: "A second device on one NIC, with the MAC address of that NIC. The IP address selects the device.",
    ports: ["the stack", "the device below"],
    states: UP_DOWN,
    facts: [{ label: "Its modes", value: "l2, l3 and l3s", source: kernelDoc("networking/ipvlan") }],
  },
  {
    id: "bond",
    level: "device",
    title: "A bond",
    short: "Bond",
    shape: "switch",
    what: "One device over two or more NICs. It moves the traffic to a different NIC when a link fails, or it shares the flows between them.",
    ports: ["the stack", "each NIC below"],
    states: [...UP_DOWN, { id: "degraded", label: "has a failed NIC", tone: "warning" }],
    facts: [
      { label: "Its mode at the default", value: "balance-rr", source: kernelDoc("networking/bonding") },
      { label: "Time between two checks of the link", value: "miimon, in milliseconds", source: kernelDoc("networking/bonding") },
    ],
  },
];

/**
 * The support of a feature. `below` is the support of the device below, and `software` is work of the kernel. A NIC of a
 * real host can have a feature that is `off`, or `unknown` when its records do not tell it.
 */
export type Support = "yes" | "no" | "software" | "below" | "off" | "unknown";

/**
 * The record of the features of one NIC. A kind of NIC of the catalog has one, and a NIC of a real host has one too
 * (`../read/host.ts`).
 */
export interface NicFeatures {
  /** the count of the queues, or the rule that gives it */
  readonly queues: string;
  /** the card puts each flow on one queue */
  readonly rss: Support;
  /** the checksum of TCP and UDP */
  readonly checksum: Support;
  /** one large segment of TCP becomes many frames */
  readonly segments: Support;
  /** the time of a frame */
  readonly timestamps: Support;
}

/** The features of each kind of NIC, by the id of its part. */
export const NIC_FEATURES: Readonly<Record<string, NicFeatures & { readonly source: Source }>> = {
  "nic-onboard": { queues: "4 on the Intel I210", rss: "yes", checksum: "yes", segments: "yes", timestamps: "yes", source: linux("drivers/net/ethernet/intel/igb") },
  "nic-queues": { queues: "one pair for each core with ice", rss: "yes", checksum: "yes", segments: "yes", timestamps: "yes", source: linux("drivers/net/ethernet/intel/ice") },
  "nic-rdma": { queues: "one pair for each core, and the queue pairs of each program", rss: "yes", checksum: "yes", segments: "yes", timestamps: "yes", source: linux("drivers/net/ethernet/mellanox/mlx5") },
  "nic-smart": { queues: "one pair for each core, for each function", rss: "yes", checksum: "yes", segments: "yes", timestamps: "yes", source: linux("drivers/net/ethernet/mellanox/mlx5") },
  "nic-dpu": { queues: "one pair for each core, for each function", rss: "yes", checksum: "yes", segments: "yes", timestamps: "yes", source: linux("drivers/net/ethernet/mellanox/mlx5") },
  "virtio-net": { queues: "1 pair, or more with VIRTIO_NET_F_MQ", rss: "yes", checksum: "yes", segments: "yes", timestamps: "software", source: VIRTIO },
  veth: { queues: "1 in use at the default", rss: "no", checksum: "software", segments: "software", timestamps: "software", source: linux("drivers/net/veth.c") },
  tun: { queues: "1, or more with IFF_MULTI_QUEUE", rss: "no", checksum: "software", segments: "software", timestamps: "software", source: linux("drivers/net/tun.c") },
  bridge: { queues: "none: noqueue", rss: "no", checksum: "below", segments: "below", timestamps: "below", source: linux("net/bridge/br_device.c") },
  macvlan: { queues: "the queues of the device below", rss: "below", checksum: "below", segments: "below", timestamps: "below", source: linux("drivers/net/macvlan.c") },
  ipvlan: { queues: "the queues of the device below", rss: "below", checksum: "below", segments: "below", timestamps: "below", source: linux("drivers/net/ipvlan") },
  bond: { queues: "16 to send at the default", rss: "below", checksum: "below", segments: "below", timestamps: "below", source: linux("drivers/net/bonding") },
};
