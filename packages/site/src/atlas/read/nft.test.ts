import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { NetfilterStatement } from "@mark1russell7/automata";
import { readRuleset, ruleText, type Ruleset } from "./nft.ts";
import { KUBE_RULES, ROUTER_RULES, SERVER_RULES } from "../samples/rulesets.ts";

const CHAIN = { chain: { family: "inet", table: "t", name: "in", type: "filter", hook: "input", prio: 0, policy: "drop" } };
const read = (expr: unknown[], more: unknown[] = []): Ruleset => readRuleset({ nftables: [CHAIN, { rule: { family: "inet", table: "t", chain: "in", expr } }, ...more] });
const statements = (...expr: unknown[]): readonly NetfilterStatement[] => read(expr).chains[0]!.rules[0]!.statements;
const match = (left: unknown, right: unknown, op = "=="): unknown => ({ match: { op, left, right } });
const dport = { payload: { protocol: "tcp", field: "dport" } };
const mark = { meta: { key: "mark" } };

describe("the reader of nft", () => {
  it("reads the base of a chain, its handle and its comment", () => {
    const { chains } = readRuleset({ nftables: [CHAIN, { chain: { family: "inet", table: "t", name: "side" } }, { rule: { family: "inet", table: "t", chain: "side", handle: 7, comment: "a note", expr: [] } }] });
    expect(chains).toEqual([
      { family: "inet", table: "t", name: "in", base: { type: "filter", hook: "input", priority: 0, policy: "drop" }, rules: [] },
      { family: "inet", table: "t", name: "side", rules: [{ statements: [], handle: 7, comment: "a note" }] },
    ]);
    expect(ruleText(chains[1]!.rules[0]!)).toBe("a note");
  });

  it("adds the protocol that a port needs", () => {
    expect(statements(match(dport, 22))).toEqual([
      { kind: "match", fields: ["protocol"], op: "==", pattern: "tcp" },
      { kind: "match", fields: ["destination-port"], op: "==", pattern: 22 },
    ]);
    expect(statements(match({ payload: { protocol: "th", field: "sport" } }, 22))).toHaveLength(1);
  });

  it("reads each form of the right side", () => {
    const right = (value: unknown): unknown => (statements(match({ payload: { protocol: "ip", field: "saddr" } }, value))[0] as { pattern?: unknown }).pattern;
    expect(right("10.0.0.1")).toBe("10.0.0.1");
    expect(right({ prefix: { addr: "10.0.0.0", len: 8 } })).toEqual({ prefix: "10.0.0.0", length: 8 });
    expect(right({ range: ["10.0.0.1", "10.0.0.9"] })).toEqual({ from: "10.0.0.1", to: "10.0.0.9" });
    expect(right({ set: ["10.0.0.1", { elem: { val: "10.0.0.2", timeout: 60 } }] })).toEqual({ any: ["10.0.0.1", "10.0.0.2"] });
    expect(right("@absent")).toBeUndefined();
  });

  it("finds a set that comes after its rule, in the same table only", () => {
    const set = (table: string): unknown => ({ set: { family: "inet", table, name: "ports", type: "inet_service", elem: [22, 80] } });
    expect(read([match(dport, "@ports")], [set("t")]).chains[0]!.rules[0]!.statements[1]).toMatchObject({ pattern: { any: [22, 80] } });
    expect(read([match(dport, "@ports")], [set("other")]).unknown).toHaveLength(1);
  });

  it("reads the changes of a mark", () => {
    const set = (value: unknown): unknown => statements({ mangle: { key: mark, value } })[0];
    expect(set(5)).toEqual({ kind: "mark", value: 5 });
    expect(set({ "|": [mark, 0x4000] })).toEqual({ kind: "mark", value: 0x4000, keep: 0xffffbfff });
    expect(set({ "^": [mark, 1] })).toEqual({ kind: "mark", value: 1, keep: 0xffffffff });
    expect(set({ "&": [mark, 0xff] })).toEqual({ kind: "mark", value: 0, keep: 0xff });
    expect(set({ jhash: {} })).toMatchObject({ kind: "verdict", verdict: { kind: "unknown" } });
    expect(statements(match({ "&": [mark, 0x4000] }, 0))[0]).toEqual({ kind: "match", fields: ["mark"], op: "==", mask: 0x4000, pattern: 0 });
  });

  it("reads each verdict, and the names of iptables", () => {
    const verdict = (value: unknown): unknown => (statements(value)[0] as { verdict?: unknown }).verdict;
    expect(["accept", "drop", "return", "continue", "reject", "masquerade"].map((kind) => verdict({ [kind]: null }))).toEqual(["accept", "drop", "return", "continue", "reject", "masquerade"].map((kind) => ({ kind })));
    expect(verdict({ jump: { target: "side" } })).toEqual({ kind: "jump", chain: "side" });
    expect(verdict({ dnat: { addr: "10.0.0.2", port: 80 } })).toEqual({ kind: "dnat", address: "10.0.0.2", port: 80 });
    expect(verdict({ redirect: null })).toEqual({ kind: "redirect" });
    expect(verdict({ xt: { type: "target", name: "MASQUERADE" } })).toEqual({ kind: "masquerade" });
    for (const other of [{ xt: { type: "target", name: "LOG2" } }, { dnat: { addr: { map: {} } } }, { jump: {} }, { tproxy: { port: 1 } }]) expect(verdict(other)).toMatchObject({ kind: "unknown" });
  });

  it("keeps each expression that it does not know as text, one time", () => {
    const limit = { limit: { rate: 5, per: "second" } };
    const { unknown } = read([limit, limit, match({ ct: { key: "helper" } }, "ftp"), { counter: null }, { accept: null }]);
    expect(unknown).toEqual(['{"limit":{"rate":5,"per":"second"}}', '{"match":{"op":"==","left":{"ct":{"key":"helper"}},"right...']);
    for (const left of [{ payload: { protocol: "tcp", field: "flags" } }, { payload: { protocol: "arp", field: "saddr" } }, { meta: { key: "constructor" } }, { numgen: { mode: "random", mod: 2, offset: 0 } }, { "&": [dport, 1] }, { concat: [dport, { jhash: {} }] }, 5]) expect(read([match(left, 1)]).unknown).toHaveLength(1);
  });

  it("refuses a value that is not a ruleset", () => {
    expect(() => readRuleset({})).toThrow(TypeError);
    expect(() => readRuleset({ nftables: [{ rule: { family: "ip", table: "t", chain: "no", expr: [] } }] })).toThrow("a rule is in a chain that the output does not have: no");
    expect(readRuleset({ nftables: [null, 1, "x", { flowtable: {} }] }).chains).toEqual([]);
  });

  it("never throws on the expression of a rule", () => {
    fc.assert(
      fc.property(fc.array(fc.jsonValue({ maxDepth: 4 }), { maxLength: 5 }), (expr) => {
        for (const rule of read(expr).chains[0]!.rules) expect(typeof ruleText(rule)).toBe("string");
      }),
      { seed: 159 },
    );
  });

  it("knows each expression of the samples", () => {
    for (const rules of [SERVER_RULES, ROUTER_RULES, KUBE_RULES]) {
      const { chains, unknown } = readRuleset(rules);
      expect(unknown).toEqual([]);
      expect(chains.length).toBeGreaterThan(2);
    }
  });
});

describe("the words of a rule", () => {
  it("name the fields and the verdict", () => {
    const text = (...expr: unknown[]): string => ruleText(read(expr).chains[0]!.rules[0]!);
    expect(text(match(dport, { set: [1, 2, 3, 4, 5, 6] }), { counter: null }, { accept: null })).toBe("protocol tcp, to port 1 or 2 or 3 or 4 or 2 more, accept");
    expect(text(match({ payload: { protocol: "ip", field: "saddr" } }, { prefix: { addr: "10.0.0.0", len: 8 } }, "!="), { dnat: { addr: "10.0.0.2", port: 80 } })).toBe("from != 10.0.0.0/8, dnat to 10.0.0.2 port 80");
    expect(text({ vmap: { key: { numgen: { mode: "inc", mod: 2 } }, data: { set: [[0, { accept: null }]] } } })).toBe("a random choice in a map of 1");
    expect(text({ mangle: { key: mark, value: 16 } }, { notrack: null }, { goto: { target: "side" } })).toBe("sets the mark with 0x10, no conntrack, goto side");
    expect(text({ limit: 1 }, { queue: null })).toBe('not known: {"limit":1}, not known: {"queue":null}');
    expect(text(match({ concat: [{ meta: { key: "l4proto" } }, dport] }, { concat: ["tcp", { range: [1, 9] }] }))).toBe("protocol tcp, protocol + to port tcp + 1-9");
    expect(text({ counter: null })).toBe("counts the packet");
  });
});
