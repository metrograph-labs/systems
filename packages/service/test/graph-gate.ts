import { expect, vi } from "vitest";
import type * as Builder from "../src/builder.ts";
import { descriptionOf, graphOf } from "../src/graph.ts";

// Each test file starts with this file. It holds the converter of `src/graph.ts` to each service that a test
// describes, also in `start()` and `run()`: the description goes to a graph and back, with no change. A new field of
// a description that the converter does not know thus fails the test that declares it.
vi.mock("../src/builder.ts", async (original) => {
  const real = await original<typeof Builder>();
  const service: typeof Builder.service = (name) => {
    const builder = real.service(name);
    const describe = builder.describe.bind(builder);
    builder.describe = () => {
      const description = describe();
      expect(descriptionOf(graphOf(description)), `the graph of ${name}`).toEqual(description);
      return description;
    };
    return builder;
  };
  return { ...real, service };
});
