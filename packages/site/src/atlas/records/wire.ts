/** The parts of the physical layer: the media, the parts that put symbols on them, and the port of a switch. */
import { UP_DOWN, manPage, type Part, type Source } from "../part.ts";

const standard = (clause: string): Source => ({ text: `IEEE Std 802.3, ${clause}` });

/** The states of a medium: it carries symbols, it is cut, or it changes bits. */
const MEDIUM = [
  { id: "up", label: "carries symbols", tone: "good" },
  { id: "cut", label: "cut", tone: "critical" },
  { id: "errors", label: "has errors", tone: "warning" },
] as const;

/** The states of a part that finds a signal. */
const SIGNAL = [
  { id: "up", label: "has a signal", tone: "good" },
  { id: "no-signal", label: "has no signal", tone: "critical" },
  { id: "half", label: "uses half duplex", tone: "warning" },
  { id: "errors", label: "gets wrong symbols", tone: "warning" },
] as const;

export const WIRE_PARTS: readonly Part[] = [
  {
    id: "fiber",
    level: "wire",
    title: "An optical fiber",
    short: "Fiber",
    shape: "cable",
    what: "A thread of glass that carries light. A pair has one fiber for each direction.",
    ports: ["one module", "the other module"],
    states: MEDIUM,
    facts: [{ label: "Reach of 10GBASE-LR", value: "10 km", source: standard("clause 52") }],
  },
  {
    id: "dac",
    level: "wire",
    title: "A direct-attach cable",
    short: "DAC",
    shape: "cable",
    what: "A copper cable with a module at each end. It carries the signal of the SerDes with no light, for a few metres.",
    ports: ["one cage", "the other cage"],
    states: MEDIUM,
    facts: [{ label: "Reach of 100GBASE-CR4", value: "5 m", source: standard("clause 92") }],
  },
  {
    id: "radio",
    level: "wire",
    title: "A radio channel",
    short: "Radio",
    shape: "cable",
    what: "All stations of a channel share the air. A station listens before it sends, and the receiver sends an ACK for each frame.",
    ports: ["each station of the channel"],
    states: MEDIUM,
    facts: [{ label: "Access to the channel", value: "CSMA/CA, with an ACK for each frame", source: { text: "IEEE Std 802.11, clause 10" } }],
  },
  {
    id: "transceiver",
    level: "wire",
    title: "A transceiver module",
    short: "Transceiver",
    shape: "port",
    what: "The module in the cage of a card. Its laser makes light from the electrical signal, and its receiver makes the signal again.",
    inside: "nic",
    ports: ["the SerDes", "the fiber"],
    states: SIGNAL,
    facts: [{ label: "The command that reads its light levels", value: "ethtool -m", source: manPage("ethtool", 8) }],
  },
  {
    id: "phy",
    level: "wire",
    title: "A PHY",
    short: "PHY",
    shape: "chip",
    what: "The PHY makes symbols from bits, and bits from symbols. It negotiates the speed and the duplex, and it finds the loss of the signal.",
    inside: "nic",
    ports: ["the MAC", "the medium"],
    states: SIGNAL,
    facts: [
      { label: "The negotiation", value: "clause 28: the highest common mode wins", source: standard("clause 28 and annex 28B") },
      { label: "The command that shows the result", value: "ethtool: Speed, Duplex and Link detected", source: manPage("ethtool", 8) },
    ],
  },
  {
    id: "serdes",
    level: "wire",
    title: "A SerDes lane",
    short: "SerDes",
    shape: "chip",
    what: "The SerDes puts the parallel bits of the chip on one fast serial lane, and it makes them parallel again. A link of 100 Gbit/s has 4 lanes of 25 Gbit/s.",
    inside: "nic",
    ports: ["the MAC", "the module"],
    states: SIGNAL,
    facts: [{ label: "Symbols of one lane at 25 Gbit/s", value: "25.78125 GBd", source: standard("clause 107") }],
  },
  {
    id: "mac",
    level: "card",
    title: "The MAC of the card",
    short: "MAC",
    shape: "chip",
    what: "The MAC adds the preamble, the checksum and the gap to a frame. At the receiver, it drops a frame with a wrong checksum.",
    inside: "nic",
    ports: ["the FIFO of the card", "the PHY"],
    states: [
      { id: "up", label: "sends and receives", tone: "good" },
      { id: "no-carrier", label: "has no carrier", tone: "critical" },
      { id: "drops", label: "drops frames with a wrong checksum", tone: "warning" },
    ],
    facts: [
      { label: "Bytes that it adds to a frame", value: "24: 8 of preamble, 4 of checksum and 12 of gap", source: standard("clause 3 and clause 4") },
      { label: "Counter of the drops", value: "rx_crc_errors", source: manPage("ip-link", 8) },
    ],
  },
  {
    id: "switch-port",
    level: "path",
    title: "The port of a switch",
    short: "Switch port",
    shape: "port",
    what: "One port with its own MAC, its own PHY and its own queues. The far end of the cable of most hosts is a port of a switch.",
    inside: "switch",
    ports: ["the cable", "the fabric of the switch"],
    states: UP_DOWN,
    facts: [{ label: "The states of the port in a spanning tree", value: "discarding, learning and forwarding", source: { text: "IEEE Std 802.1Q, clause 13" } }],
  },
];
