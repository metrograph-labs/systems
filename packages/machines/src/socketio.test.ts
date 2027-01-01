import type { KnobValues } from "@mark1russell7/algebra";
import { algebraProblems, machineProblems, timerOf } from "@mark1russell7/algebra";
import { valueIn } from "@mark1russell7/quantity";
import { describe, expect, it } from "vitest";
import { nodeEarlySeconds, nodeLateSeconds } from "./http/timers.ts";
import { SOCKETIO_CLIENT, SOCKETIO_SERVER } from "./socketio.ts";

const HZ = 250;
/** the values of the knobs of the client: the defaults of its document, and those of `over` */
const values =
  (over: Readonly<Record<string, number>> = {}): KnobValues =>
  (name) => {
    if (name === "hz") return { value: HZ, unit: "Hz" };
    const knob = SOCKETIO_CLIENT.knobs[name];
    const value = over[name] ?? knob?.default;
    return knob?.unit == null || typeof value !== "number" ? undefined : { value, unit: knob.unit };
  };

/** the band of the wait of try `fired` + 1 without the bounds of its Node timer, in milliseconds */
const waitOf = (fired: number, over: Readonly<Record<string, number>> = {}) => {
  const bounds = timerOf(SOCKETIO_CLIENT, "reconnect", values(over), fired);
  const ms = (what: "duration" | "early" | "lateness") => valueIn(bounds[what] as { value: number; unit: string }, "ms");
  const high = ms("duration") + ms("lateness");
  // a Node timer of 50 ms to 100 s is late by 1 ms and a thousandth of its wait
  const round = (value: number) => Math.round(value * 1e6) / 1e6;
  return { low: round(ms("duration") - ms("early") + nodeEarlySeconds(HZ) * 1000), high: round((high - 1) / 1.001) };
};

/** `duration` of contrib/backo2.js:26-34 of socket.io-client 4.8.4, with the random number as a parameter */
const backo2 = (attempts: number, rand: number, { min = 1000, max = 5000, jitter = 0.5 } = {}): number => {
  let ms = min * Math.pow(2, attempts);
  const deviation = Math.floor(rand * jitter * ms);
  ms = (Math.floor(rand * 10) & 1) === 0 ? ms - deviation : ms + deviation;
  return Math.min(ms, max) | 0;
};

describe("the reconnect of the document of the Socket.IO client", () => {
  it("is a document that the algebra accepts", () => {
    for (const doc of [SOCKETIO_CLIENT, SOCKETIO_SERVER]) {
      expect(machineProblems(doc), doc.id).toEqual([]);
      expect(algebraProblems(doc), doc.id).toEqual([]);
    }
  });

  it("waits 1 s to 5 s at the defaults, with the jitter before the cap", () => {
    expect([0, 1, 2, 3, 4, 5].map((fired) => waitOf(fired))).toEqual([
      { low: 500, high: 1500 },
      { low: 1000, high: 3000 },
      // 4 s and its jitter of 2 s: the cap holds the high end at 5 s, not at 6 s
      { low: 2000, high: 5000 },
      { low: 4000, high: 5000 },
      // 16 s less its jitter is 8 s: the cap leaves no random part
      { low: 5000, high: 5000 },
      { low: 5000, high: 5000 },
    ]);
  });

  it("holds each wait of the source, and the source comes near each end", () => {
    const draws = Array.from({ length: 20_000 }, (_, k) => k / 20_000);
    for (const fired of [0, 1, 2, 3, 4]) {
      const { low, high } = waitOf(fired);
      const waits = draws.map((rand) => backo2(fired, rand));
      const [least, most] = [Math.min(...waits), Math.max(...waits)];
      expect(least, `try ${fired + 1}`).toBeGreaterThanOrEqual(low);
      expect(most, `try ${fired + 1}`).toBeLessThanOrEqual(high);
      // the high end is tight. The source subtracts only for a random number below 0.9: 0.55 s of 0.5 s
      expect(least, `try ${fired + 1}`).toBeLessThanOrEqual(low * 1.1 + 1);
      expect(most, `try ${fired + 1}`).toBeGreaterThanOrEqual(high - 1);
    }
  });

  it("has the bounds of a Node timer only when the jitter is 0", () => {
    for (const [fired, wait] of [
      [0, 1],
      [2, 4],
      [3, 5],
    ] as const) {
      const bounds = timerOf(SOCKETIO_CLIENT, "reconnect", values({ randomization_factor: 0 }), fired);
      const seconds = (what: "duration" | "early" | "lateness") => valueIn(bounds[what] as { value: number; unit: string }, "s");
      expect(seconds("duration")).toBe(wait);
      expect(seconds("early")).toBeCloseTo(nodeEarlySeconds(HZ), 9);
      expect(seconds("lateness")).toBeCloseTo(nodeLateSeconds(wait, HZ), 9);
    }
  });
});
