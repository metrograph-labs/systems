/** The devices of a host that are not a kind of NIC, and the chains that wait for a jump. A real host has them (`../real.ts`). */
import { UP_DOWN, manPage, type Part } from "../part.ts";

const CARRIER = [...UP_DOWN, { id: "no-carrier", label: "has no carrier", tone: "critical" }] as const;

export const DEVICE_PARTS: readonly Part[] = [
  {
    id: "loopback",
    level: "device",
    title: "The loopback device",
    short: "lo",
    shape: "device",
    what: "Each packet that a program sends to an address of its own host goes through this device. No card sees it.",
    ports: ["the stack"],
    states: UP_DOWN,
    facts: [{ label: "Its prefix", value: "127.0.0.0/8", source: { text: "RFC 1122, section 3.2.1.3", href: "https://www.rfc-editor.org/rfc/rfc1122#section-3.2.1.3" } }],
  },
  {
    id: "vlan",
    level: "device",
    title: "A VLAN device",
    short: "VLAN",
    shape: "device",
    what: "The device adds the tag of one VLAN to each frame, and it gives the frame to the device below. It gets only the frames with this tag.",
    ports: ["the stack", "the device below"],
    states: CARRIER,
    facts: [{ label: "The command that makes one", value: "ip link add link eth0 name eth0.20 type vlan id 20", source: manPage("ip-link", 8) }],
  },
  {
    id: "tunnel",
    level: "device",
    title: "A tunnel",
    short: "Tunnel",
    shape: "device",
    what: "The device puts each packet into a new packet to the other end of the tunnel. The new packet goes through the routes again.",
    ports: ["the stack", "the routes"],
    states: CARRIER,
    facts: [{ label: "Kinds of tunnels", value: "vxlan, geneve, gre, ipip and wireguard", source: manPage("ip-link", 8) }],
  },
  {
    id: "kernel-device",
    level: "device",
    title: "A device of another kind",
    short: "Device",
    shape: "device",
    what: "A network interface with a kind that the atlas has no part for. The card shows the kind that the kernel gives.",
    ports: ["the stack"],
    states: CARRIER,
    facts: [{ label: "The command that shows its kind", value: "ip -d link", source: manPage("ip-link", 8) }],
  },
  {
    id: "chain",
    level: "stack",
    title: "A chain with no hook",
    short: "Chain",
    shape: "table",
    what: "A list of rules that waits for a jump from another chain. At its end, the packet goes back to the rule after the jump.",
    ports: ["a jump", "a return"],
    states: [
      { id: "up", label: "has rules", tone: "good" },
      { id: "none", label: "has no rules", tone: "idle" },
    ],
    facts: [{ label: "The verdicts that go to it", value: "jump and goto", source: manPage("nft", 8) }],
  },
];
