import { describe, expect, it } from "vitest";
import { checkLadder } from "@mark1russell7/rigor-bench";
import { SCHEDULED_CELLS } from "./all.ts";
import { LADDER_CELLS, RUNGS } from "./ladder.ts";
import { RECOVERY_CELLS, RECOVERY_RUNGS } from "./recovery.ts";
import { FAILED_REQUESTS, TENANT_LADDER } from "./tenant-ladder.ts";

describe("the ladder of the reference service", () => {
  it("is a valid ladder with each rung of the load", () => {
    expect(checkLadder(TENANT_LADDER)).toEqual([]);
    expect(TENANT_LADDER.rungs.map((rung) => rung.at["tenants"])).toEqual(RUNGS.map((rung) => rung.tenants));
  });

  it("limits the failed requests of each rung to 1 less its availability", () => {
    expect(TENANT_LADDER.rungs.map((rung) => rung.budgets.find((budget) => budget.measure === FAILED_REQUESTS)?.limit)).toEqual([0.01, 0.005, 0.001, 0.001]);
  });

  it("has the budgets of the recovery on each rung with drills, and on no other rung", () => {
    const withRecovery = TENANT_LADDER.rungs.filter((rung) => rung.budgets.some((budget) => budget.measure === "rto")).map((rung) => rung.at["tenants"]);
    expect(withRecovery).toEqual(RECOVERY_RUNGS.map((rung) => rung.tenants));
  });

  it("names only cells that a scheduled run holds, thus a locked rung has a gate", () => {
    const names = [...LADDER_CELLS, ...RECOVERY_CELLS].map((cell) => cell.name);
    for (const rung of TENANT_LADDER.rungs) {
      const cells = [...rung.test.matchAll(/(?:LADDER|RD)[.][a-z0-9.]+/g)].map(([name]) => name);
      expect(cells.length, rung.name).toBeGreaterThan(0);
      for (const prefix of cells) {
        const matches = names.filter((name) => name.startsWith(prefix) && !/^[a-z0-9]/.test(name.slice(prefix.length)));
        expect(matches.length, prefix).toBeGreaterThan(0);
        for (const name of matches) expect([SCHEDULED_CELLS["night"], SCHEDULED_CELLS["drills"]].some((selection) => selection?.test(name)), name).toBe(true);
      }
    }
  });

  // `vitest run src/tenant-ladder.test.ts -u` writes the file after a change of a rung.
  it("is equal to the file that other repositories read", async () => {
    await expect(`${JSON.stringify(TENANT_LADDER, null, 2)}\n`).toMatchFileSnapshot("../../../ladders/tenants.json");
  });
});
