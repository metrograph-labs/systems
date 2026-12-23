// The atlas against the words of the labs. This test reads the source of the harness, thus it is a test of the scripts.

import { describe, expect, it } from "vitest";
import { RIG_TERMS, TOXIC_RIG_TERMS } from "../../harness/src/layers.ts";
import { LEVELS } from "../src/atlas/part.ts";

describe("the levels of the atlas", () => {
  it("hold each layer word of the rig terms one time", () => {
    const words = new Set([...Object.values(RIG_TERMS), ...Object.values(TOXIC_RIG_TERMS)].flat().map((term) => term.layer));
    const held = LEVELS.flatMap((level) => [...level.rig] as string[]);
    expect(new Set(held).size).toBe(held.length);
    expect([...words].filter((word) => !held.includes(word))).toEqual([]);
  });
});
