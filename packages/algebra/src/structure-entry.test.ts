import { describe, expect, it, vi } from "vitest";

// A bundle that uses only the machines or the clock must not get the structures. Thus an import of one of the two modules in this file fails.
vi.mock("./structure.ts", () => {
  throw new Error("An entry of the package imported the structures");
});
vi.mock("./instants.ts", () => {
  throw new Error("An entry of the package imported the maps of the time");
});

describe("the entry of the structures", () => {
  it("is not an import of the root entry or of another entry", async () => {
    const entries = await Promise.all([
      import("./index.ts"),
      import("./availability.ts"),
      import("./clock.ts"),
      import("./cron.ts"),
      import("./opening-hours.ts"),
      import("./replay.ts"),
      import("./run.ts"),
      import("./schema.ts"),
    ]);
    for (const entry of entries) expect("TYPES" in entry).toBe(false);
  });
});
