import { describe, expect, it, vi } from "vitest";

// A bundle that uses only the amounts must not get the structures. Thus an import of one of the two modules in this file fails.
vi.mock("./structure.ts", () => {
  throw new Error("The root entry of the package imported the structures");
});
vi.mock("./amount.ts", () => {
  throw new Error("The root entry of the package imported the exact amounts");
});

describe("the entry of the structures", () => {
  it("is not an import of the root entry, of the entry of the times or of the schemas", async () => {
    const [root, time, schema] = await Promise.all([import("./index.ts"), import("./time.ts"), import("./schema.ts")]);
    for (const entry of [root, time, schema]) expect("TYPES" in entry).toBe(false);
  });
});
