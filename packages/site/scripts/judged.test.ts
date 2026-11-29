/**
 * Each finding that the harness gives for any cell has a text for the page. A page with no texts of its own
 * (pg.ts) thus does not stop at a finding such as "nothing detected it: idle_timeout never fired".
 */
import { describe, expect, it } from "vitest";
import { findingOf } from "./judged.ts";

describe("findingOf", () => {
  it("tells each finding of the harness with no text of the page", () => {
    expect(findingOf("nothing detected it: idle_timeout never fired")).toBe("nothing detected the fault: the timer idle_timeout did not fire");
    expect(findingOf("detected after 1.25 s, where it should recover")).toBe("the fault was detected after 1.25 s, where the prediction has a recovery");
    expect(findingOf("detected after 0.5 s, where the reply should come")).toBe("the fault was detected after 0.5 s, where the prediction has a reply");
    expect(findingOf("detected after 3 s, where nothing should")).toBe("the fault was detected after 3 s, where the prediction has no detection");
    expect(findingOf("it ended without its reference event (fault on the client socket)")).toBe("the run ended without its reference event (fault on the client socket)");
  });

  it("gives the text of the page first", () => {
    expect(findingOf("nothing detected it: keepalive never fired", { findings: [[/^nothing detected it: (.+) never fired$/, (m) => `own ${m[1]}`]] })).toBe("own keepalive");
  });

  it("stops at a finding with no text", () => {
    expect(() => findingOf("a new kind of finding")).toThrow('the finding "a new kind of finding" has no text for the page');
  });
});
