/**
 * This reader makes chain records from the output of `nft -j list ruleset`. The format is in `libnftables-json(5)`. An
 * expression that the reader does not know stays in the record as text, and a walk that needs it stops there.
 */
import type { NetfilterChain, NetfilterField, NetfilterPattern, NetfilterRule, NetfilterStatement, NetfilterVerdict } from "@mark1russell7/automata";
import { fieldOf, isRecord, numberOf, recordOf, textOf } from "@mark1russell7/optional/read";

/** The records of a ruleset, and what the reader does not know. */
export interface Ruleset {
  readonly chains: readonly NetfilterChain[];
  /** the expressions that stay as text, each one time */
  readonly unknown: readonly string[];
}

type Family = NetfilterChain["family"];
type Sets = ReadonlyMap<string, readonly unknown[]>;

const FAMILIES: readonly Family[] = ["ip", "ip6", "inet", "arp", "bridge", "netdev"];
const PORTS: ReadonlySet<string> = new Set(["tcp", "udp", "sctp", "dccp", "udplite"]);
const META: Readonly<Record<string, NetfilterField>> = { l4proto: "protocol", nfproto: "family", iifname: "in", iif: "in", oifname: "out", oif: "out", mark: "mark" };

/** This function gives one short line for an expression that the reader does not know. */
const rawText = (value: unknown): string => {
  const text = JSON.stringify(value) ?? "";
  return text.length > 60 ? `${text.slice(0, 57)}...` : text;
};

/** This function gives the one key of an expression, and its value. */
const only = (value: unknown): readonly [string, unknown] | null => {
  if (!isRecord(value)) return null;
  const keys = Object.keys(value);
  return keys.length === 1 ? [keys[0]!, value[keys[0]!]] : null;
};

/** The left side of a compare: its fields, the protocol that it needs, and a mask or a count of random choices. */
interface Left {
  readonly fields: readonly NetfilterField[];
  readonly protocol?: string;
  readonly mask?: number;
  readonly buckets?: number;
}

const leftOf = (value: unknown): Left | null => {
  const [kind, body] = only(value) ?? ["", undefined];
  if (kind === "payload") {
    const [protocol, field] = [textOf(body, "protocol"), textOf(body, "field")];
    if (protocol === undefined) return null;
    const port = field === "sport" ? "source-port" : field === "dport" ? "destination-port" : null;
    if (port !== null) return protocol === "th" ? { fields: [port] } : PORTS.has(protocol) ? { fields: [port], protocol } : null;
    if (protocol !== "ip" && protocol !== "ip6") return null;
    if (field === "saddr") return { fields: ["source"] };
    if (field === "daddr") return { fields: ["destination"] };
    return field === "protocol" || field === "nexthdr" ? { fields: ["protocol"] } : null;
  }
  if (kind === "meta") {
    const key = textOf(body, "key") ?? "";
    return Object.hasOwn(META, key) ? { fields: [META[key]!] } : null;
  }
  if (kind === "ct") return textOf(body, "key") === "state" && fieldOf(body, "dir") === undefined ? { fields: ["state"] } : null;
  if (kind === "numgen") {
    const mod = numberOf(body, "mod");
    return mod === undefined || mod < 1 || (numberOf(body, "offset") ?? 0) !== 0 ? null : { fields: ["draw"], buckets: mod };
  }
  if (kind === "&" && Array.isArray(body) && typeof body[1] === "number") {
    const inner = leftOf(body[0]);
    return inner !== null && inner.fields.length === 1 && inner.fields[0] === "mark" ? { ...inner, mask: body[1] } : null;
  }
  if (kind === "concat" && Array.isArray(body)) {
    const parts = body.map(leftOf);
    if (!parts.every((part) => part !== null && part.mask === undefined && part.buckets === undefined)) return null;
    const known = parts as readonly Left[];
    const protocol = known.find((part) => part.protocol !== undefined)?.protocol;
    return { fields: known.flatMap((part) => part.fields), ...(protocol === undefined ? {} : { protocol }) };
  }
  return null;
};

/** This function reads the right side of a compare. A name with `@` is a set of the table. */
const patternOf = (value: unknown, sets: Sets): NetfilterPattern | null => {
  if (typeof value === "number") return value;
  if (typeof value === "string") {
    if (!value.startsWith("@")) return value;
    const items = sets.get(value.slice(1));
    return items === undefined ? null : patternOf({ set: items }, sets);
  }
  if (Array.isArray(value)) return patternOf({ set: value }, sets);
  const [kind, body] = only(value) ?? ["", undefined];
  if (kind === "prefix") {
    const [prefix, length] = [textOf(body, "addr"), numberOf(body, "len")];
    return prefix === undefined || length === undefined ? null : { prefix, length };
  }
  if (kind === "elem") return patternOf(fieldOf(body, "val"), sets);
  if (!Array.isArray(body)) return null;
  if (kind === "range") {
    const [from, to] = body as unknown[];
    const known = (each: unknown): each is string | number => typeof each === "string" || typeof each === "number";
    return known(from) && known(to) ? { from, to } : null;
  }
  if (kind !== "set" && kind !== "concat") return null;
  const parts = body.map((each) => patternOf(each, sets));
  if (parts.includes(null)) return null;
  return kind === "set" ? { any: parts as NetfilterPattern[] } : { all: parts as NetfilterPattern[] };
};

const PLAIN: ReadonlySet<string> = new Set(["accept", "drop", "return", "continue", "reject", "masquerade"]);

/** This function reads a verdict. A statement that is not a verdict gives `null`. */
const verdictOf = (statement: unknown): NetfilterVerdict | null => {
  const [kind, body] = only(statement) ?? ["", undefined];
  if (PLAIN.has(kind)) return { kind } as NetfilterVerdict;
  if (kind === "jump" || kind === "goto") {
    const chain = textOf(body, "target");
    return chain === undefined ? { kind: "unknown", text: rawText(statement) } : { kind, chain };
  }
  if (kind === "dnat" || kind === "snat" || kind === "redirect") {
    const [address, port] = [fieldOf(body, "addr"), fieldOf(body, "port")];
    if ((address !== undefined && typeof address !== "string") || (port !== undefined && typeof port !== "number")) return { kind: "unknown", text: rawText(statement) };
    return { kind, ...(address === undefined ? {} : { address }), ...(port === undefined ? {} : { port }) };
  }
  if (kind === "xt" && textOf(body, "type") === "target") return textOf(body, "name") === "MASQUERADE" ? { kind: "masquerade" } : { kind: "unknown", text: rawText(statement) };
  return null;
};

/** The statements that do not change the way of a packet. */
const NOTES: ReadonlySet<string> = new Set(["counter", "log", "flow", "comment"]);

/** This function reads the new value of a mark: a number, or a number with the old mark through `|`, `^` or `&`. */
const markOf = (value: unknown): NetfilterStatement | null => {
  if (typeof value === "number") return { kind: "mark", value };
  const [op, body] = only(value) ?? ["", undefined];
  if (!Array.isArray(body) || typeof body[1] !== "number" || leftOf(body[0])?.fields[0] !== "mark") return null;
  const bits = body[1];
  if (op === "|") return { kind: "mark", value: bits, keep: ~bits >>> 0 };
  if (op === "^") return { kind: "mark", value: bits, keep: 0xffffffff };
  return op === "&" ? { kind: "mark", value: 0, keep: bits } : null;
};

const statementsOf = (statement: unknown, sets: Sets): NetfilterStatement[] => {
  const verdict = verdictOf(statement);
  if (verdict !== null) return [{ kind: "verdict", verdict }];
  const [kind, body] = only(statement) ?? ["", undefined];
  const guard = (left: Left): NetfilterStatement[] => (left.protocol === undefined ? [] : [{ kind: "match", fields: ["protocol"], op: "==", pattern: left.protocol }]);
  if (kind === "match") {
    const left = leftOf(fieldOf(body, "left"));
    const pattern = patternOf(fieldOf(body, "right"), sets);
    const said = textOf(body, "op") ?? "==";
    const op = said === "in" ? "==" : (["==", "!=", "<", ">", "<=", ">="] as const).find((each) => each === said);
    if (left === null || left.buckets !== undefined || pattern === null || op === undefined) return [{ kind: "unknown", text: rawText(statement) }];
    return [...guard(left), { kind: "match", fields: left.fields, op, pattern, ...(left.mask === undefined ? {} : { mask: left.mask }) }];
  }
  if (kind === "vmap") {
    const left = leftOf(fieldOf(body, "key"));
    const data = fieldOf(body, "data");
    const items = typeof data === "string" ? sets.get(data.replace(/^@/, "")) : fieldOf(data, "set");
    const entries = (Array.isArray(items) ? items : []).map((item: unknown) => (Array.isArray(item) ? ([patternOf(item[0], sets), verdictOf(item[1])] as const) : ([null, null] as const)));
    if (left === null || left.mask !== undefined || !Array.isArray(items) || entries.some(([pattern, end]) => pattern === null || end === null)) return [{ kind: "verdict", verdict: { kind: "unknown", text: rawText(statement) } }];
    return [...guard(left), { kind: "map", fields: left.fields, entries: entries as Array<[NetfilterPattern, NetfilterVerdict]>, ...(left.buckets === undefined ? {} : { buckets: left.buckets }) }];
  }
  if (kind === "mangle" && leftOf(fieldOf(body, "key"))?.fields[0] === "mark") {
    const mark = markOf(fieldOf(body, "value"));
    if (mark !== null) return [mark];
  }
  if (kind === "notrack") return [{ kind: "notrack" }];
  if (NOTES.has(kind) || (kind === "xt" && textOf(body, "name") === "comment")) return [{ kind: "note", text: kind }];
  // a limit and a match of iptables are conditions. Each other statement can change the packet, thus it is a verdict
  if (kind === "limit" || kind === "xt") return [{ kind: "unknown", text: rawText(statement) }];
  return [{ kind: "verdict", verdict: { kind: "unknown", text: rawText(statement) } }];
};

const familyOf = (value: unknown): Family | undefined => FAMILIES.find((each) => each === textOf(value, "family"));
const keyOf = (family: Family, table: string, name: string): string => `${family} ${table} ${name}`;

/** This function reads the value of a parsed `nft -j list ruleset`. A value of a different form throws a `TypeError`. */
export const readRuleset = (value: unknown): Ruleset => {
  const items = fieldOf(value, "nftables");
  if (!Array.isArray(items)) throw new TypeError("the output of nft has no list with the name nftables");
  const tables = new Map<string, Map<string, readonly unknown[]>>();
  const setsOf = (family: Family, table: string): Map<string, readonly unknown[]> => {
    const key = `${family} ${table}`;
    const sets = tables.get(key) ?? new Map<string, readonly unknown[]>();
    tables.set(key, sets);
    return sets;
  };
  // the sets come first, because a rule can name a set that is after it in the list
  for (const item of items) {
    const set = recordOf(item, "set") ?? recordOf(item, "map");
    const [family, table, name] = [familyOf(set), textOf(set, "table"), textOf(set, "name")];
    const elements = fieldOf(set, "elem");
    if (family !== undefined && table !== undefined && name !== undefined) setsOf(family, table).set(name, Array.isArray(elements) ? elements : []);
  }
  const chains = new Map<string, NetfilterChain & { readonly rules: NetfilterRule[] }>();
  const unknown = new Set<string>();
  for (const item of items) {
    const chain = recordOf(item, "chain");
    const [family, table, name] = [familyOf(chain), textOf(chain, "table"), textOf(chain, "name")];
    if (family !== undefined && table !== undefined && name !== undefined) {
      const [type, hook, priority] = [textOf(chain, "type"), textOf(chain, "hook"), numberOf(chain, "prio")];
      const base: Pick<NetfilterChain, "base"> = hook === undefined ? {} : { base: { type: type === "nat" || type === "route" ? type : "filter", hook, priority: priority ?? 0, policy: textOf(chain, "policy") === "drop" ? "drop" : "accept" } };
      chains.set(keyOf(family, table, name), { family, table, name, ...base, rules: [] });
    }
    const rule = recordOf(item, "rule");
    const owner = familyOf(rule);
    if (owner === undefined) continue;
    const holder = chains.get(keyOf(owner, textOf(rule, "table") ?? "", textOf(rule, "chain") ?? ""));
    if (holder === undefined) throw new TypeError(`a rule is in a chain that the output does not have: ${textOf(rule, "chain") ?? "no name"}`);
    const expressions = fieldOf(rule, "expr");
    const statements = (Array.isArray(expressions) ? expressions : []).flatMap((each) => statementsOf(each, setsOf(owner, holder.table)));
    for (const each of statements) {
      if (each.kind === "unknown") unknown.add(each.text);
      if (each.kind === "verdict" && each.verdict.kind === "unknown") unknown.add(each.verdict.text);
    }
    const [handle, comment] = [numberOf(rule, "handle"), textOf(rule, "comment")];
    holder.rules.push({ statements, ...(handle === undefined ? {} : { handle }), ...(comment === undefined ? {} : { comment }) });
  }
  return { chains: [...chains.values()], unknown: [...unknown] };
};

// ---------------------------------------------------------------------------------------------
// the rules as text
// ---------------------------------------------------------------------------------------------

const FIELD_TEXT: Readonly<Record<NetfilterField, string>> = {
  protocol: "protocol",
  family: "family",
  source: "from",
  destination: "to",
  "source-port": "from port",
  "destination-port": "to port",
  state: "state",
  in: "in",
  out: "out",
  mark: "mark",
  draw: "random",
};

const patternText = (pattern: NetfilterPattern): string => {
  if (typeof pattern !== "object") return String(pattern);
  if ("prefix" in pattern) return `${pattern.prefix}/${pattern.length}`;
  if ("from" in pattern) return `${pattern.from}-${pattern.to}`;
  if ("all" in pattern) return pattern.all.map(patternText).join(" + ");
  const shown = pattern.any.slice(0, 4).map(patternText).join(" or ");
  return pattern.any.length > 4 ? `${shown} or ${pattern.any.length - 4} more` : shown;
};

/** This function gives the words of a verdict. */
export const verdictText = (verdict: NetfilterVerdict): string => {
  if (verdict.kind === "jump" || verdict.kind === "goto") return `${verdict.kind} ${verdict.chain}`;
  if (verdict.kind === "unknown") return `not known: ${verdict.text}`;
  if (verdict.kind === "dnat" || verdict.kind === "snat" || verdict.kind === "redirect") return [verdict.kind, "to", [verdict.address, verdict.port].filter((each) => each !== undefined).join(" port ")].join(" ");
  return verdict.kind;
};

const statementText = (statement: NetfilterStatement): string => {
  switch (statement.kind) {
    case "match":
      return `${statement.fields.map((field) => FIELD_TEXT[field]).join(" + ")} ${statement.op === "==" ? "" : `${statement.op} `}${patternText(statement.pattern)}`;
    case "map":
      return `${statement.buckets === undefined ? statement.fields.map((field) => FIELD_TEXT[field]).join(" + ") : "a random choice"} in a map of ${statement.entries.length}`;
    case "mark":
      return `sets the mark with 0x${statement.value.toString(16)}`;
    case "notrack":
      return "no conntrack";
    case "verdict":
      return verdictText(statement.verdict);
    default:
      return statement.kind === "note" ? "" : `not known: ${statement.text}`;
  }
};

/** This function gives one line of text for a rule. A rule with no words for a reader gives its comment, or "no condition". */
export const ruleText = (rule: NetfilterRule): string => rule.statements.map(statementText).filter((text) => text !== "").join(", ") || (rule.comment ?? "counts the packet");
