import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { nightLine } from "../../cells/src/tenant-latency.ts";
import { readOf } from "./flip.ts";

const SCRIPT = fileURLToPath(new URL("tenant-limits.ts", import.meta.url));

describe("the script of the latency limits", () => {
  it("gives the entries of the limits from the logs of 5 nights, and exits with 1 for 4 nights", () => {
    const folder = mkdtempSync(join(tmpdir(), "tenant-limits-"));
    try {
      const logs = [1, 2, 3, 4, 5].map((day) => {
        const file = join(folder, `${day}.log`);
        writeFileSync(file, [1, 10, 100, 1_000].map((tenants) => `2026-12-0${day}T07:00:00Z ${nightLine({ tenants, commit: "abc", at: `2026-12-0${day}T07:00:00.000Z`, replies: 600, p95: day, p99: 10 * day, processor: null })}`).join("\n"));
        return file;
      });
      const five = readOf(SCRIPT, logs);
      expect(five.output).toContain("rung 1: p95 9 ms, p99 90 ms, the worst of 5 nights plus their spread");
      expect(five.output).toContain("  [1000, { p95: 9, p99: 90 }],");
      expect(five.status).toBe(0);
      expect((JSON.parse(readOf(SCRIPT, ["--json", ...logs]).output) as readonly unknown[]).length).toBe(20);
      const four = readOf(SCRIPT, logs.slice(0, 4));
      expect(four.output).toContain("rung 1: no limit, 4 nights, and a limit needs 5");
      expect(four.status).toBe(1);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
    // The test starts three programs. One CI run needed 5.2 s, and the other tests of a script have this limit too.
  }, 30_000);
});
