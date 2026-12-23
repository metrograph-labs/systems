/**
 * These functions walk one packet through the rules of netfilter. The rules are data, thus the page of a host and a test
 * read the same records. The sources are Linux v7.0 and `nft(8)`.
 *
 * - The base chains of one hook operate in the sequence of their priorities. An `accept` ends its base chain only, and
 *   the packet goes to the next base chain. A `drop` ends the walk (`net/netfilter/core.c`, `nf_hook_slow`).
 * - A `jump` comes back to the next rule at the end of its chain. A `goto` does not come back. The end of a base chain
 *   gives its policy (`net/netfilter/nf_tables_core.c`, `nft_do_chain`).
 * - A chain of the type `nat` sees only the first packet of a connection. The first change of an address ends the work
 *   of all the NAT chains of the hook. Conntrack does that change for each later packet
 *   (`net/netfilter/nf_nat_core.c`, `nf_nat_inet_fn`).
 * - Conntrack has the priority -200. A chain before it does not know the state of the connection.
 *
 * A rule can use an expression that these functions do not know. When the verdict of the packet needs it, the walk stops
 * with `uncertain`. It does not guess.
 */
import { chooseRoute, inPrefix, readAddress, type Route } from "./address.ts";

export type NetfilterHook = "prerouting" | "input" | "forward" | "output" | "postrouting";

/** The state that conntrack gives to a packet. */
export type ConntrackState = "new" | "established" | "related" | "invalid" | "untracked";

/** What the rules read from a packet. */
export interface NetfilterPacket {
  /** the protocol above IP, for example `tcp` */
  readonly protocol: string;
  readonly source: string;
  readonly destination: string;
  readonly sourcePort?: number;
  readonly destinationPort?: number;
  readonly state: ConntrackState;
  /** the device that the packet came from */
  readonly in?: string;
  /** the device that the packet goes to */
  readonly out?: string;
  readonly mark?: number;
  /** the random draw of a rule that chooses at random, from 0 to 1. The default is 0 */
  readonly draw?: number;
}

/** A value that a rule reads. */
export type NetfilterField = "protocol" | "family" | "source" | "destination" | "source-port" | "destination-port" | "state" | "in" | "out" | "mark" | "draw";

/** What a rule compares a value with. `all` has one pattern for each field of the rule. */
export type NetfilterPattern =
  | string
  | number
  | { readonly prefix: string; readonly length: number }
  | { readonly from: string | number; readonly to: string | number }
  | { readonly any: readonly NetfilterPattern[] }
  | { readonly all: readonly NetfilterPattern[] };

export type NetfilterVerdict =
  | { readonly kind: "accept" | "drop" | "reject" | "return" | "continue" | "masquerade" }
  | { readonly kind: "jump" | "goto"; readonly chain: string }
  | { readonly kind: "dnat" | "snat" | "redirect"; readonly address?: string; readonly port?: number }
  /** a verdict that the reader of the rules does not know */
  | { readonly kind: "unknown"; readonly text: string };

export type NetfilterStatement =
  /** `mask` keeps some bits of a mark before the compare */
  | { readonly kind: "match"; readonly mask?: number; readonly fields: readonly NetfilterField[]; readonly op: "==" | "!=" | "<" | ">" | "<=" | ">="; readonly pattern: NetfilterPattern }
  | { readonly kind: "verdict"; readonly verdict: NetfilterVerdict }
  /** a verdict map: the first entry that matches gives the verdict. `buckets` is the count of a random choice */
  | { readonly kind: "map"; readonly fields: readonly NetfilterField[]; readonly buckets?: number; readonly entries: ReadonlyArray<readonly [NetfilterPattern, NetfilterVerdict]> }
  /** the new mark is the old mark with the bits of `keep` (the default is none), and then an exclusive or with `value` */
  | { readonly kind: "mark"; readonly value: number; readonly keep?: number }
  | { readonly kind: "notrack" }
  /** a statement that does not change the way of the packet, for example a counter */
  | { readonly kind: "note"; readonly text: string }
  /** a condition that the reader of the rules does not know */
  | { readonly kind: "unknown"; readonly text: string };

export interface NetfilterRule {
  readonly statements: readonly NetfilterStatement[];
  readonly handle?: number;
  readonly comment?: string;
}

export interface NetfilterChain {
  /** the family of the table. `inet` holds the two IP families */
  readonly family: "ip" | "ip6" | "inet" | "arp" | "bridge" | "netdev";
  readonly table: string;
  readonly name: string;
  /** a base chain has a hook. The other chains wait for a jump. A hook that is not one of the five stays as text */
  readonly base?: { readonly type: "filter" | "nat" | "route"; readonly hook: NetfilterHook | (string & {}); readonly priority: number; readonly policy: "accept" | "drop" };
  readonly rules: readonly NetfilterRule[];
}

/** One rule that the packet met. `rule` is its place in the chain, and `null` is the policy at the end of a base chain. */
export interface NetfilterVisit {
  readonly hook: NetfilterHook;
  readonly priority: number;
  readonly chain: NetfilterChain;
  readonly rule: number | null;
  /** the verdict of the rule. `null` tells that the rule does not match, or that it has no verdict */
  readonly verdict: NetfilterVerdict | null;
  readonly matched: boolean | "unknown";
  /** the packet after the rule */
  readonly packet: NetfilterPacket;
}

export type NetfilterResult = "accept" | "drop" | "uncertain";

export interface NetfilterWalk {
  /** the end of the walk. `uncertain` tells that a rule has a condition that the reader of the rules does not know */
  readonly result: NetfilterResult;
  /** the rules that the packet met, in their sequence */
  readonly visits: readonly NetfilterVisit[];
  /** the packet after the hook */
  readonly packet: NetfilterPacket;
}

/** The priority of conntrack at the hooks prerouting and output. */
export const CONNTRACK_PRIORITY = -200;

/** The addresses and the ports that NAT gave to the first packet of a connection. */
export type NetfilterChange = Partial<Pick<NetfilterPacket, "source" | "destination" | "sourcePort" | "destinationPort">>;

/** The priority where conntrack changes a later packet: the destination at the start of the way, and the source at its end. */
const NAT_PRIORITY: Readonly<Record<NetfilterHook, number>> = { prerouting: -100, output: -100, forward: -100, input: 100, postrouting: 100 };

/** The largest depth of jumps that the kernel takes: `NFT_JUMP_STACK_SIZE`. */
const DEPTH = 16;

const isV6 = (packet: NetfilterPacket): boolean => readAddress(packet.destination)?.bits === 128;

/** This function reads one field of a packet. An absent device has an empty name, as in the kernel. */
const packetField = (packet: NetfilterPacket, field: NetfilterField, buckets: number): string | number | undefined => {
  switch (field) {
    case "protocol":
      return packet.protocol;
    case "family":
      return isV6(packet) ? "ipv6" : "ipv4";
    case "source":
      return packet.source;
    case "destination":
      return packet.destination;
    case "source-port":
      return packet.sourcePort;
    case "destination-port":
      return packet.destinationPort;
    case "state":
      return packet.state;
    case "in":
      return packet.in ?? "";
    case "out":
      return packet.out ?? "";
    case "mark":
      return packet.mark ?? 0;
    case "draw":
      return Math.min(buckets - 1, Math.floor((packet.draw ?? 0) * buckets));
  }
};

/** This function gives an order of two values of one kind: two numbers, or two addresses of one family. Other values give `null`. */
const orderOf = (a: string | number, b: string | number): number | null => {
  if (typeof a === "number" && typeof b === "number") return Math.sign(a - b);
  const [x, y] = [readAddress(String(a)), readAddress(String(b))];
  if (x === null || y === null || x.bits !== y.bits) return null;
  return x.value < y.value ? -1 : x.value > y.value ? 1 : 0;
};

const matches = (values: ReadonlyArray<string | number>, pattern: NetfilterPattern): boolean => {
  if (typeof pattern === "object" && "any" in pattern) return pattern.any.some((each) => matches(values, each));
  if (typeof pattern === "object" && "all" in pattern) return pattern.all.length === values.length && pattern.all.every((each, index) => matches([values[index]!], each));
  const value = values[0]!;
  if (values.length !== 1) return false;
  if (typeof pattern === "object") {
    if ("prefix" in pattern) return typeof value === "string" && inPrefix(value, pattern.prefix, pattern.length);
    const [low, high] = [orderOf(value, pattern.from), orderOf(value, pattern.to)];
    return low !== null && high !== null && low >= 0 && high <= 0;
  }
  if (typeof pattern === "string" && pattern.endsWith("*")) return String(value).startsWith(pattern.slice(0, -1));
  return value === pattern || orderOf(value, pattern) === 0;
};

/** This function gives the families of the addresses in a pattern. A rule on an IPv4 address does not match an IPv6 packet. */
const bitsIn = (pattern: NetfilterPattern): number[] => {
  if (typeof pattern === "number") return [];
  if (typeof pattern === "string") return [readAddress(pattern)?.bits ?? 0];
  if ("prefix" in pattern) return bitsIn(pattern.prefix);
  if ("from" in pattern) return bitsIn(pattern.from);
  return ("any" in pattern ? pattern.any : pattern.all).flatMap(bitsIn);
};

const compare = (packet: NetfilterPacket, statement: NetfilterStatement & { readonly kind: "match" }): boolean => {
  const { mask } = statement;
  const values = statement.fields.map((field) => packetField(packet, field, 1)).map((value) => (mask !== undefined && typeof value === "number" ? (value & mask) >>> 0 : value));
  // the kernel stops the rule when the packet does not have the field, for example a port of ICMP
  if (values.some((value) => value === undefined)) return false;
  const known = values as Array<string | number>;
  const { op, pattern } = statement;
  if (op === "==") return matches(known, pattern);
  const own = known.map((value) => readAddress(String(value))?.bits ?? 0).find((bits) => bits > 0);
  if (op === "!=") return !matches(known, pattern) && (own === undefined || bitsIn(pattern).every((bits) => bits === 0 || bits === own));
  const order = typeof pattern === "object" ? null : orderOf(known[0]!, pattern);
  if (order === null) return false;
  return op === "<" ? order < 0 : op === ">" ? order > 0 : op === "<=" ? order <= 0 : order >= 0;
};

/** This function gives the packet after a change of an address. `own` is the address of the device out, for `masquerade` and `redirect`. */
const changed = (packet: NetfilterPacket, verdict: NetfilterVerdict, own: string): NetfilterPacket => {
  switch (verdict.kind) {
    case "masquerade":
      return { ...packet, source: own };
    case "snat":
      return { ...packet, source: verdict.address ?? packet.source, ...(verdict.port === undefined ? {} : { sourcePort: verdict.port }) };
    case "dnat":
      return { ...packet, destination: verdict.address ?? packet.destination, ...(verdict.port === undefined ? {} : { destinationPort: verdict.port }) };
    case "redirect":
      return { ...packet, destination: own, ...(verdict.port === undefined ? {} : { destinationPort: verdict.port }) };
    default:
      return packet;
  }
};

const NAT: ReadonlySet<string> = new Set(["masquerade", "snat", "dnat", "redirect"]);

const holds = (chain: NetfilterChain, packet: NetfilterPacket): boolean => chain.family === "inet" || chain.family === (isV6(packet) ? "ip6" : "ip");

/** This function gives the base chains of a hook for the family of a packet, in the sequence of their priorities. */
export const chainsAt = (chains: readonly NetfilterChain[], hook: NetfilterHook, packet: NetfilterPacket): NetfilterChain[] =>
  chains.filter((chain) => chain.base?.hook === hook && holds(chain, packet)).sort((a, b) => a.base!.priority - b.base!.priority);

/**
 * This function walks a packet through the base chains of one hook. `own` is the address that `masquerade` and
 * `redirect` write. `stored` is the change that conntrack holds for a later packet of the connection. A jump to an
 * absent chain, or a circle of jumps, throws an `Error`: the kernel refuses such rules.
 */
export const walkHook = (chains: readonly NetfilterChain[], hook: NetfilterHook, packet: NetfilterPacket, own: string, stored: NetfilterChange = {}): NetfilterWalk => {
  const visits: NetfilterVisit[] = [];
  let now = packet;
  let translated = false;

  const run = (chain: NetfilterChain, priority: number, tracked: boolean, depth: number): NetfilterResult | "end" => {
    if (depth > DEPTH) throw new Error(`the jumps of ${chain.table} go deeper than ${DEPTH}, or in a circle`);
    for (const [index, rule] of chain.rules.entries()) {
      let unknown = false;
      let verdict: NetfilterVerdict | null = null;
      let matched = true;
      // a chain before conntrack does not see the state
      const seen = (): NetfilterPacket => (tracked || now.state === "untracked" ? now : { ...now, state: "invalid" });
      for (const statement of rule.statements) {
        if (statement.kind === "unknown") unknown = true;
        else if (statement.kind === "match") matched = compare(seen(), statement);
        else if (statement.kind === "mark" && !unknown) now = { ...now, mark: (((now.mark ?? 0) & (statement.keep ?? 0)) ^ statement.value) >>> 0 };
        else if (statement.kind === "notrack" && !unknown) now = { ...now, state: "untracked" };
        else if (statement.kind === "mark" || statement.kind === "notrack") verdict = { kind: "unknown", text: "a change of the packet after a condition that is not known" };
        else if (statement.kind === "verdict") verdict = statement.verdict;
        else if (statement.kind === "map") {
          const values = statement.fields.map((field) => packetField(seen(), field, statement.buckets ?? 1));
          const entry = values.some((value) => value === undefined) ? undefined : statement.entries.find(([pattern]) => matches(values as Array<string | number>, pattern));
          if (entry === undefined) matched = false;
          else verdict = entry[1];
        }
        if (!matched || verdict !== null) break;
      }
      if (!matched) {
        visits.push({ hook, priority, chain, rule: index, verdict: null, matched: false, packet: now });
        continue;
      }
      // a rule with no verdict and with no change does nothing, also when a condition of it is not known
      const stops = verdict !== null && (unknown || verdict.kind === "unknown");
      if (!stops && verdict !== null && NAT.has(verdict.kind)) {
        now = changed(now, verdict, own);
        translated = true;
      }
      visits.push({ hook, priority, chain, rule: index, verdict, matched: unknown ? "unknown" : true, packet: now });
      if (stops) return "uncertain";
      if (verdict === null || verdict.kind === "continue") continue;
      if (verdict.kind === "return") return "end";
      if (verdict.kind === "drop" || verdict.kind === "reject") return "drop";
      if (verdict.kind === "jump" || verdict.kind === "goto") {
        const name = verdict.chain;
        const next = chains.find((each) => each.name === name && each.table === chain.table && each.family === chain.family);
        if (next === undefined) throw new Error(`the table ${chain.table} has no chain ${name}`);
        const result = run(next, priority, tracked, depth + 1);
        if (result !== "end" || verdict.kind === "goto") return result;
        continue;
      }
      return "accept";
    }
    return "end";
  };

  const applyStored = (): void => {
    if (now.state === "established" || now.state === "related") now = { ...now, ...stored };
  };
  let applied = false;
  for (const chain of chainsAt(chains, hook, packet)) {
    const { type, priority, policy } = chain.base!;
    if (!applied && priority >= NAT_PRIORITY[hook]) {
      applyStored();
      applied = true;
    }
    if (type === "nat" && (translated || (now.state !== "new" && now.state !== "related"))) continue;
    const tracked = priority >= CONNTRACK_PRIORITY || (hook !== "prerouting" && hook !== "output");
    let result = run(chain, priority, tracked, 0);
    if (result === "end") {
      visits.push({ hook, priority, chain, rule: null, verdict: { kind: policy }, matched: true, packet: now });
      result = policy;
    }
    if (result !== "accept") return { result, visits, packet: now };
  }
  if (!applied) applyStored();
  return { result: "accept", visits, packet: now };
};

/** Where a packet starts, and what the host does with an address. */
export interface NetfilterHost {
  readonly from: "wire" | "program";
  readonly routes: readonly Route[];
  /** the addresses of the host */
  readonly addresses: readonly string[];
  /** the changes that conntrack holds for this connection, from `storedChanges` */
  readonly stored?: Partial<Readonly<Record<NetfilterHook, NetfilterChange>>>;
}

/** The hooks that a packet goes through, each with its walk, and the end of the packet. */
export interface NetfilterPath {
  /** the hooks that the packet met, each with its walk, in their sequence */
  readonly hooks: ReadonlyArray<NetfilterWalk & { readonly hook: NetfilterHook }>;
  /** where the packet ends: at a program of the host, on the wire, or at a drop. `no route` tells that no route matches */
  readonly end: "program" | "wire" | "drop" | "uncertain" | "no route";
  /** the packet at its end */
  readonly packet: NetfilterPacket;
}

/**
 * This function walks a packet through the hooks of a host. A packet from the wire meets `prerouting`. Then the route of
 * its destination, which NAT can change, gives `input` or `forward`. A packet that leaves meets `postrouting`.
 * A packet of a program has its route before `output`, and a new route when NAT changes its destination there.
 */
export const netfilterPath = (chains: readonly NetfilterChain[], packet: NetfilterPacket, host: NetfilterHost): NetfilterPath => {
  const hooks: Array<NetfilterWalk & { readonly hook: NetfilterHook }> = [];
  const isOwn = (address: string): boolean => host.addresses.some((each) => orderOf(each, address) === 0);
  const same = (address: string): string => host.addresses.find((each) => readAddress(each)?.bits === readAddress(address)?.bits) ?? address;
  let now = packet;
  const walk = (hook: NetfilterHook): NetfilterResult => {
    const result = walkHook(chains, hook, now, same(now.destination), host.stored?.[hook]);
    hooks.push({ hook, ...result });
    now = result.packet;
    return result.result;
  };
  const end = (at: NetfilterPath["end"]): NetfilterPath => ({ hooks, end: at, packet: now });
  const route = (): boolean => {
    if (isOwn(now.destination)) {
      now = { ...now, out: "lo" };
      return true;
    }
    const chosen = chooseRoute(host.routes, now.destination);
    if (chosen !== null) now = { ...now, out: chosen.device };
    return chosen !== null;
  };

  if (host.from === "program") {
    if (!route()) return end("no route");
    const result = walk("output");
    if (result !== "accept") return end(result);
    if (!route()) return end("no route");
  } else {
    const result = walk("prerouting");
    if (result !== "accept") return end(result);
    if (isOwn(now.destination)) {
      const input = walk("input");
      return end(input === "accept" ? "program" : input);
    }
    if (!route()) return end("no route");
    const forward = walk("forward");
    if (forward !== "accept") return end(forward);
  }
  const result = walk("postrouting");
  return end(result === "accept" ? (now.out === "lo" ? "program" : "wire") : result);
};

/** The changes that conntrack keeps for a connection, by the hook where each change was made. A hook with no change is absent. */
export interface NetfilterStoredChanges {
  /** the change at `prerouting` */
  prerouting?: NetfilterChange;
  /** the change at `input` */
  input?: NetfilterChange;
  /** the change at `forward` */
  forward?: NetfilterChange;
  /** the change at `output` */
  output?: NetfilterChange;
  /** the change at `postrouting` */
  postrouting?: NetfilterChange;
}

/** This function gives the changes that conntrack keeps after the first packet of a connection, for each later packet in the same direction. */
export const storedChanges = (first: NetfilterPacket, path: NetfilterPath): NetfilterStoredChanges => {
  const stored: NetfilterStoredChanges = {};
  let before = first;
  for (const { hook, packet } of path.hooks) {
    const change: { -readonly [K in keyof NetfilterChange]: NetfilterChange[K] } = {};
    if (packet.source !== before.source) change.source = packet.source;
    if (packet.destination !== before.destination) change.destination = packet.destination;
    if (packet.sourcePort !== undefined && packet.sourcePort !== before.sourcePort) change.sourcePort = packet.sourcePort;
    if (packet.destinationPort !== undefined && packet.destinationPort !== before.destinationPort) change.destinationPort = packet.destinationPort;
    if (Object.keys(change).length > 0) stored[hook] = change;
    before = packet;
  }
  return stored;
};
