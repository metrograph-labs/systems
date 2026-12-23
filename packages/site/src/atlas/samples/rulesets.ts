/**
 * The sample rulesets of the page of the kernel, in the format of `nft -j list ruleset`. A person wrote them for this
 * page, and no real host has them. The addresses are of the documentation ranges and of private ranges.
 */

type Json = Readonly<Record<string, unknown>>;

const payload = (protocol: string, field: string): Json => ({ payload: { protocol, field } });
const meta = (key: string): Json => ({ meta: { key } });
const match = (left: Json, right: unknown, op = "=="): Json => ({ match: { op, left, right } });
const chain = (family: string, table: string, name: string, base: Json = {}): Json => ({ chain: { family, table, name, ...base } });
const rule = (family: string, table: string, name: string, ...expr: Json[]): Json => ({ rule: { family, table, chain: name, expr } });
const accept: Json = { accept: null };
const drop: Json = { drop: null };
const counter: Json = { counter: { packets: 0, bytes: 0 } };
const state = (...states: string[]): Json => match({ ct: { key: "state" } }, states, "in");

const inServer = (...expr: Json[]): Json => rule("inet", "filter", "input", ...expr);
const inRouter = (name: string, ...expr: Json[]): Json => rule("ip", name === "forward" ? "filter" : "nat", name, ...expr);

/** A server: its input drops each packet that no rule accepts. */
export const SERVER_RULES: Json = {
  nftables: [
    { metainfo: { json_schema_version: 1 } },
    { table: { family: "inet", name: "filter" } },
    chain("inet", "filter", "input", { type: "filter", hook: "input", prio: 0, policy: "drop" }),
    chain("inet", "filter", "forward", { type: "filter", hook: "forward", prio: 0, policy: "drop" }),
    chain("inet", "filter", "output", { type: "filter", hook: "output", prio: 0, policy: "accept" }),
    { set: { family: "inet", table: "filter", name: "blocked", type: "ipv4_addr", flags: ["interval"], elem: [{ prefix: { addr: "198.51.100.0", len: 24 } }] } },
    inServer(state("established", "related"), accept),
    inServer(state("invalid"), drop),
    inServer(match(meta("iifname"), "lo"), accept),
    inServer(match(payload("ip", "saddr"), "@blocked"), counter, drop),
    inServer(match(meta("l4proto"), "icmp"), accept),
    inServer(match(payload("tcp", "dport"), { set: [22, 443] }), accept),
    inServer(match(payload("udp", "dport"), 53), accept),
    inServer(counter),
  ],
};

/** A router at home: it hides the hosts of the inside behind its own address, and it sends one port to a host inside. */
export const ROUTER_RULES: Json = {
  nftables: [
    { metainfo: { json_schema_version: 1 } },
    { table: { family: "ip", name: "nat" } },
    { table: { family: "ip", name: "filter" } },
    chain("ip", "nat", "prerouting", { type: "nat", hook: "prerouting", prio: -100, policy: "accept" }),
    chain("ip", "nat", "postrouting", { type: "nat", hook: "postrouting", prio: 100, policy: "accept" }),
    chain("ip", "filter", "forward", { type: "filter", hook: "forward", prio: 0, policy: "drop" }),
    inRouter("prerouting", match(meta("iifname"), "wan0"), match(payload("tcp", "dport"), 8443), { dnat: { addr: "192.168.1.10", port: 443 } }),
    inRouter("postrouting", match(meta("oifname"), "wan0"), { masquerade: null }),
    inRouter("forward", state("established", "related"), accept),
    inRouter("forward", match(meta("iifname"), "lan0"), match(meta("oifname"), "wan0"), accept),
    inRouter("forward", match(payload("ip", "daddr"), "192.168.1.10"), match(payload("tcp", "dport"), 443), accept),
  ],
};

const KUBE = ["ip", "kube-proxy"] as const;
const mark = 0x4000;
const endpoint = (address: string): string => `endpoint-web-${address}`;
const ENDPOINTS = ["10.244.0.5", "10.244.1.7"];

/** A node of Kubernetes: the rules that kube-proxy writes in its nftables mode, for one Service with two pods. The names are shorter than the real ones. */
export const KUBE_RULES: Json = {
  nftables: [
    { metainfo: { json_schema_version: 1 } },
    { table: { family: "ip", name: "kube-proxy" } },
    chain(...KUBE, "nat-prerouting", { type: "nat", hook: "prerouting", prio: -100, policy: "accept" }),
    chain(...KUBE, "nat-output", { type: "nat", hook: "output", prio: -100, policy: "accept" }),
    chain(...KUBE, "nat-postrouting", { type: "nat", hook: "postrouting", prio: 100, policy: "accept" }),
    chain(...KUBE, "filter-forward", { type: "filter", hook: "forward", prio: -110, policy: "accept" }),
    ...["services", "service-web", ...ENDPOINTS.map(endpoint), "masquerading", "mark-for-masquerade", "no-endpoint"].map((name) => chain(...KUBE, name)),
    {
      map: {
        family: "ip",
        table: "kube-proxy",
        name: "service-ips",
        type: ["ipv4_addr", "inet_proto", "inet_service"],
        map: "verdict",
        elem: [[{ concat: ["10.96.0.80", "tcp", 80] }, { goto: { target: "service-web" } }]],
      },
    },
    {
      map: {
        family: "ip",
        table: "kube-proxy",
        name: "no-endpoint-services",
        type: ["ipv4_addr", "inet_proto", "inet_service"],
        map: "verdict",
        elem: [[{ concat: ["10.96.0.90", "tcp", 80] }, { goto: { target: "no-endpoint" } }]],
      },
    },
    ...["nat-prerouting", "nat-output"].map((name) => rule(...KUBE, name, { jump: { target: "services" } })),
    rule(...KUBE, "nat-postrouting", { jump: { target: "masquerading" } }),
    rule(...KUBE, "filter-forward", state("new"), { vmap: { key: { concat: [payload("ip", "daddr"), meta("l4proto"), payload("th", "dport")] }, data: "@no-endpoint-services" } }),
    rule(...KUBE, "services", { vmap: { key: { concat: [payload("ip", "daddr"), meta("l4proto"), payload("th", "dport")] }, data: "@service-ips" } }),
    // a packet from outside of the pods gets the address of the node, thus the reply comes back through the node
    rule(...KUBE, "service-web", match(payload("ip", "saddr"), { prefix: { addr: "10.244.0.0", len: 16 } }, "!="), { jump: { target: "mark-for-masquerade" } }),
    rule(...KUBE, "service-web", { vmap: { key: { numgen: { mode: "random", mod: 2, offset: 0 } }, data: { set: ENDPOINTS.map((address, index) => [index, { goto: { target: endpoint(address) } }]) } } }),
    ...ENDPOINTS.map((address) => rule(...KUBE, endpoint(address), match(meta("l4proto"), "tcp"), { dnat: { addr: address, port: 8080 } })),
    rule(...KUBE, "mark-for-masquerade", { mangle: { key: meta("mark"), value: { "|": [meta("mark"), mark] } } }),
    rule(...KUBE, "masquerading", match({ "&": [meta("mark"), mark] }, 0), { return: null }),
    rule(...KUBE, "masquerading", { mangle: { key: meta("mark"), value: { "^": [meta("mark"), mark] } } }),
    rule(...KUBE, "masquerading", { masquerade: { flags: "fully-random" } }),
    rule(...KUBE, "no-endpoint", { reject: null }),
  ],
};
