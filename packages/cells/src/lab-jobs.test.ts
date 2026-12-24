import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const WORKFLOWS = join(ROOT, ".github", "workflows");
const workflows = new Map(readdirSync(WORKFLOWS).filter((name) => name.endsWith(".yml")).map((name) => [name, readFileSync(join(WORKFLOWS, name), "utf8")]));

/** The test files of each package, by the path from the root. */
const testFiles = (): string[] =>
  readdirSync(join(ROOT, "packages")).flatMap((name) => {
    const src = join(ROOT, "packages", name, "src");
    return existsSync(src) ? (readdirSync(src, { recursive: true }) as string[]).filter((path) => path.endsWith(".test.ts")).map((path) => join("packages", name, "src", path)) : [];
  });

/** These switches need no job: the one starts a debug run by hand, and the other compares three collectors on a quiet host. */
const BY_HAND: readonly string[] = ["CELLS_DEBUG", "LOOM_PROBER_COMPARE"];

/** The switches of the lab tests: a test reads its variable of the environment, and it operates only with the value 1. */
const switches = new Map<string, string>();
for (const path of testFiles()) for (const [, name = ""] of readFileSync(join(ROOT, path), "utf8").matchAll(/process\.env\["([A-Z][A-Z0-9_]*)"\] === "1"/g)) switches.set(name, path);

describe("the jobs of the labs", () => {
  it("start each lab test that has a switch, because a test that no job starts holds nothing", () => {
    expect(switches.size).toBeGreaterThan(3);
    const started = (name: string): boolean => [...workflows.values()].some((text) => new RegExp(`\\b${name}(?:: "1"|=1)`).test(text));
    expect([...switches].filter(([name]) => !BY_HAND.includes(name) && !started(name))).toEqual([]);
    expect(BY_HAND.filter((name) => !switches.has(name) || started(name))).toEqual([]);
  });

  it("start each gate that is a script of its own, and the summary check of the workflow needs the job", () => {
    const gates = [
      { workflow: "page.yml", job: "laws", runs: "node packages/service/test/page/gate.ts chromium webkit" },
      { workflow: "bgp.yml", job: "bgp", runs: "src/bgp-tier.test.ts" },
      { workflow: "cells.yml", job: "tenants", runs: "packages/site/scripts/tenants.ts --flip" },
      { workflow: "cells.yml", job: "probe", runs: "packages/site/scripts/coverage-merge.ts harness" },
      { workflow: "vm-run-test.yml", job: "proxmox", runs: "/lab/packages/harness/vm/proxmox-guest.ts" },
    ];
    for (const { workflow, job, runs } of gates) {
      const text = workflows.get(workflow) ?? "";
      const body = new RegExp(`\n  ${job}:\n[\\s\\S]*?(?=\n  [a-z-]+:\n|$)`).exec(text)?.[0] ?? "";
      expect(body, `${workflow}, ${job}`).toContain(runs);
      const needs = [...text.matchAll(/\n    needs: \[([^\]]*)\]/g)].at(-1)?.[1]?.split(", ") ?? [];
      expect(needs, workflow).toContain(job);
    }
  });
});
