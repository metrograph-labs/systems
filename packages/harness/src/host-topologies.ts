import type { Quantity } from "@mark1russell7/quantity";
import type { ClientImage, Hop, Topology } from "./cell.ts";
import { shippedSource } from "./image.ts";

/**
 * These topologies state the host faults as data, one topology for each part of a host. Each one has the router `gw`
 * between the client and the target, thus the client has a default route. `playFaults` applies the faults of a topology, and
 * a lab that needs other times or other forms copies the record.
 */

/** This router is a plain NAT router: it has no fault of its own. */
const GATEWAY: Hop = { name: "gw", kind: "router", form: "none", idle: { value: 60, unit: "s" } };

/** This function gives a time in seconds. */
const at = (value: number): Quantity => ({ value, unit: "s" });

/** This command keeps a sibling up that serves nothing. The shell stops at once on a TERM. */
const IDLE = ["/bin/sh", "-c", "trap 'exit 0' TERM; echo ready; while :; do sleep 3600 & wait $!; done"];

/** This client has the plain tools of the services image, and it does nothing by itself. `Probe.exec` starts a tool in it. */
export const HOST_CLIENT: ClientImage = { image: shippedSource("services"), command: IDLE };

/** This name is the one name that the resolver of `resolver` answers, with an address of the documentation prefix. */
export const RESOLVER_NAME = "lab.test";
/** This address is the answer of the resolver. */
export const RESOLVER_ANSWER = "192.0.2.1";

/** This time is how far the false clock of `clock` goes: longer than the two days of a certificate of a lab. */
const CLOCK_SHIFT = 72 * 3600;

/** These names are the parts of a host that a topology of `HOST_TOPOLOGIES` puts a fault on. */
export const HOST_TOPOLOGY_NAMES = ["link", "address", "resolver", "lease", "ipv6", "clock", "radio"] as const;
export type HostTopologyName = (typeof HOST_TOPOLOGY_NAMES)[number];

/** These are the host faults of the harness, by the part of the host. Each one ends. */
export const HOST_TOPOLOGIES: Readonly<Record<HostTopologyName, Topology>> = {
  /** The link of the client goes down, and comes up again. */
  link: { name: "host-link", hops: [GATEWAY], faults: [{ fault: { kind: "link-down" }, start: at(1), end: at(4) }] },
  /** The host `twin` takes the address of the client. The host `peer` has no fault, and its table of neighbors shows the owner of the address. */
  address: {
    name: "host-address",
    hops: [GATEWAY],
    host: {
      siblings: [
        { name: "twin", side: "client", image: shippedSource("services"), command: IDLE, ready: "ready" },
        { name: "peer", side: "client", image: shippedSource("services"), command: IDLE, ready: "ready" },
      ],
    },
    faults: [{ fault: { kind: "address-conflict", sibling: "twin" }, start: at(1), end: at(6) }],
  },
  /** The resolver beside the target is slow, then silent. The path to the target has no fault. */
  resolver: {
    name: "host-resolver",
    hops: [GATEWAY],
    host: {
      siblings: [
        {
          name: "resolver",
          side: "target",
          image: shippedSource("services"),
          command: ["dnsmasq", "--keep-in-foreground", "--log-facility=-", "--user=root", "--no-resolv", "--no-hosts", `--address=/${RESOLVER_NAME}/${RESOLVER_ANSWER}`],
          ready: "started",
        },
      ],
    },
    faults: [
      { fault: { kind: "sibling-netem", sibling: "resolver", netem: "delay 500ms" }, start: at(1), end: at(6) },
      { fault: { kind: "sibling", sibling: "resolver", fault: "silence" }, start: at(8), end: at(14) },
    ],
  },
  /** The DHCP server is silent, then it gives a lease with no router, then a lease with a router that no host is. */
  lease: {
    name: "host-lease",
    hops: [GATEWAY],
    host: { dhcp: { lease: at(3600) } },
    faults: [
      { fault: { kind: "lease", form: "silent" }, start: at(1), end: at(10) },
      { fault: { kind: "lease", form: "no-router" }, start: at(20), end: at(25) },
      { fault: { kind: "lease", form: "dead-router" }, start: at(35), end: at(40) },
    ],
  },
  /** The client loses its route of IPv6, then it takes the notice of a false router. IPv4 has no fault. */
  ipv6: {
    name: "host-ipv6",
    hops: [GATEWAY],
    host: { ipv6: true },
    faults: [
      { fault: { kind: "ipv6", form: "no-route" }, start: at(1), end: at(5) },
      { fault: { kind: "ipv6", form: "false-router" }, start: at(8), end: at(20) },
    ],
  },
  /** The wall clock of the client is three days ahead, then three days behind. */
  clock: {
    name: "host-clock",
    hops: [GATEWAY],
    host: { clock: true },
    faults: [
      { fault: { kind: "clock", offset: at(CLOCK_SHIFT) }, start: at(2), end: at(6) },
      { fault: { kind: "clock", offset: at(-CLOCK_SHIFT) }, start: at(10), end: at(14) },
    ],
  },
  /** The client hears its access point with a weak signal, then on a busy channel. Then the access point refuses its passphrase. */
  radio: {
    name: "host-radio",
    hops: [GATEWAY],
    host: { radio: { ssid: "lab", passphrase: "lab-passphrase", signal: -50 } },
    faults: [
      { fault: { kind: "radio", fault: { form: "weak", signal: -85 } }, start: at(1), end: at(6) },
      { fault: { kind: "radio", fault: { form: "busy", use: 0.9 } }, start: at(10), end: at(20) },
      { fault: { kind: "radio", fault: { form: "refused" } }, start: at(30), end: at(45) },
    ],
  },
};
