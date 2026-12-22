// The port of a page reads the part of a lifecycle tracker that it needs, and the service package does not load a
// tracker (SYS-135). This private package imports both, as for the principal. The typecheck of this file fails when
// the tracker no longer fits the port, or when the port reads a state that the tracker does not have.

import type { PageLifecycleSource } from "@mark1russell7/service/browser";
import type { LifecycleState, PageLifecycle } from "page-lifecycle-tracker";
import { describe, expectTypeOf, it } from "vitest";

describe("the lifecycle source of a page", () => {
  it("takes the tracker of page-lifecycle-tracker as it is", () => {
    expectTypeOf<PageLifecycle>().toExtend<PageLifecycleSource>();
  });

  it("gets the two states of its stop from the tracker", () => {
    expectTypeOf<"frozen" | "terminated">().toExtend<LifecycleState>();
  });
});
