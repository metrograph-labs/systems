// The lease of a request: a request that does not fit waits or gets a refusal that tells why, and no amount leaks.

import { describe, expect, it } from "vitest";
import type { AdmissionRecord, Admitted, Resources, Shed } from "./admission.ts";
import { openAdmission, runAdmitted, wholeCost } from "./admission.ts";
import { fakeClock } from "./testing.ts";

const setup = (size: Resources = { memory: 10, loop: 50 }, length = 2, wait = 100) => {
  const clock = fakeClock();
  const records: AdmissionRecord[] = [];
  const admission = openAdmission({ name: "api", size, queue: { length, wait }, clock, record: (record) => records.push(record) });
  return { clock, records, admission };
};

const held = (answer: Admitted | Shed): Admitted => {
  if (!answer.ok) throw new Error(`the admission refused the request: ${answer.reason}`);
  return answer;
};

describe("the lease of a request", () => {
  it("takes the cost, and gives it back one time", async () => {
    const { admission, clock, records } = setup();
    const lease = held(await admission.take({ memory: 4, loop: 5 }));
    expect(admission.reading()).toEqual({ size: { memory: 10, loop: 50 }, used: { memory: 4, loop: 5 }, leases: 1, waiting: 0 });
    await clock.advance(7);
    lease.release();
    lease.release();
    expect(admission.reading()).toEqual({ size: { memory: 10, loop: 50 }, used: { memory: 0, loop: 0 }, leases: 0, waiting: 0 });
    expect(records).toEqual([
      { kind: "admitted", name: "api", waited: 0 },
      { kind: "released", name: "api", held: 7 },
    ]);
  });

  it("gives back the cost that it took, also when the caller changes its object", async () => {
    const { admission } = setup();
    const cost: Record<string, number> = { memory: 4 };
    const lease = held(await admission.take(cost));
    cost["memory"] = 9;
    lease.release();
    expect(admission.reading().used["memory"]).toBe(0);
  });

  it("refuses at once a cost that is more than the size, with the name of the resource", async () => {
    const { admission } = setup();
    expect(await admission.take({ memory: 1, loop: 51 })).toEqual({ ok: false, reason: "too-large", resource: "loop", waiting: 0, waited: 0 });
    // a resource that the size does not name has the amount 0
    expect(admission.tryTake({ connections: 1 })).toMatchObject({ reason: "too-large", resource: "connections" });
  });

  it("does not admit an amount that is not a whole count, and rounds a cost up", async () => {
    const { admission } = setup();
    expect(() => admission.tryTake({ memory: 0.5 })).toThrow(RangeError);
    await expect(admission.take({ memory: -1 })).rejects.toThrow(RangeError);
    await expect(admission.take({ memory: Number.NaN })).rejects.toThrow(RangeError);
    expect(() => admission.resize({ memory: 1.5 })).toThrow(RangeError);
    expect(wholeCost({ memory: 0.2, loop: 3 })).toEqual({ memory: 1, loop: 3 });
    expect(() => setup({ memory: 1 }, 1.5)).toThrow(RangeError);
    expect(() => setup({ memory: 1 }, 1, Number.POSITIVE_INFINITY)).toThrow(RangeError);
  });
});

describe("the queue", () => {
  it("admits the requests that wait in sequence, when the amounts come back", async () => {
    const { admission, clock } = setup();
    const first = held(await admission.take({ memory: 8 }));
    const answers: string[] = [];
    const large = admission.take({ memory: 9 }).then((answer) => (answers.push(`large ${answer.ok} ${answer.waited}`), answer));
    // the small request fits now, but it does not go in front of the large one
    const small = admission.take({ memory: 1 }).then((answer) => (answers.push(`small ${answer.ok} ${answer.waited}`), answer));
    expect(admission.tryTake({ memory: 1 })).toMatchObject({ ok: false, reason: "queue-full" });
    await clock.advance(20);
    expect(answers).toEqual([]);
    expect(admission.reading().waiting).toBe(2);
    first.release();
    await Promise.all([large, small]);
    expect(answers).toEqual(["large true 20", "small true 20"]);
    expect(clock.pending).toBe(0);
  });

  it("refuses a request above its bound, with the resource that has no room", async () => {
    const { admission } = setup({ memory: 1 }, 1);
    held(await admission.take({ memory: 1 }));
    void admission.take({ memory: 1 });
    expect(await admission.take({ memory: 1 })).toEqual({ ok: false, reason: "queue-full", resource: "memory", waiting: 1, waited: 0 });
  });

  it("refuses a request after the full wait, and then admits the next one that fits", async () => {
    const { admission, clock } = setup();
    held(await admission.take({ memory: 8 }));
    const large = admission.take({ memory: 9 });
    await clock.advance(60);
    const small = admission.take({ memory: 1 });
    await clock.advance(40);
    expect(await large).toEqual({ ok: false, reason: "timeout", resource: "memory", waiting: 1, waited: 100 });
    expect(await small).toMatchObject({ ok: true, waited: 40 });
  });

  it("stops the wait at the signal of the caller, and keeps no listener and no timer", async () => {
    const { admission, clock } = setup({ memory: 1 });
    const lease = held(await admission.take({ memory: 1 }));
    const stop = new AbortController();
    const answer = admission.take({ memory: 1 }, { signal: stop.signal });
    await clock.advance(5);
    stop.abort();
    expect(await answer).toMatchObject({ ok: false, reason: "aborted", waited: 5 });
    expect(clock.pending).toBe(0);
    expect(await admission.take({ memory: 1 }, { signal: stop.signal })).toMatchObject({ reason: "aborted", waited: 0 });
    lease.release();
    expect(admission.reading()).toMatchObject({ leases: 0, waiting: 0 });
  });

  it("refuses each request at the drain, and the leases that exist stay", async () => {
    const { admission, clock } = setup({ memory: 1 });
    const lease = held(await admission.take({ memory: 1 }));
    const waits = admission.take({ memory: 1 });
    admission.close();
    expect(await waits).toMatchObject({ reason: "closed" });
    expect(await admission.take({ memory: 1 })).toMatchObject({ reason: "closed" });
    expect(admission.reading().leases).toBe(1);
    lease.release();
    expect(admission.reading().leases).toBe(0);
    expect(clock.pending).toBe(0);
  });
});

describe("a change of the size", () => {
  it("admits the requests that fit in a larger size", async () => {
    const { admission } = setup({ memory: 1 });
    held(await admission.take({ memory: 1 }));
    const waits = admission.take({ memory: 1 });
    admission.resize({ memory: 2 });
    expect((await waits).ok).toBe(true);
  });

  it("keeps the leases in a smaller size, and refuses a request that cannot fit in it", async () => {
    const { admission } = setup({ memory: 4 });
    const lease = held(await admission.take({ memory: 3 }));
    const waits = admission.take({ memory: 3 });
    admission.resize({ memory: 2 });
    expect(await waits).toMatchObject({ reason: "too-large", resource: "memory" });
    expect(admission.reading().used).toEqual({ memory: 3 });
    // 3 of 2 are in use: a request with a cost waits, and a request with no cost goes on
    expect(admission.tryTake({ memory: 1 }).ok).toBe(false);
    expect(admission.tryTake({ memory: 0 }).ok).toBe(true);
    lease.release();
    expect(admission.tryTake({ memory: 2 }).ok).toBe(true);
  });
});

describe("runAdmitted", () => {
  it("gives the lease back after the work, also when the work throws", async () => {
    const { admission } = setup();
    expect(await runAdmitted(admission, { memory: 1 }, () => admission.reading().leases)).toEqual({ ok: true, value: 1 });
    await expect(
      runAdmitted(admission, { memory: 1 }, () => {
        throw new Error("broken");
      }),
    ).rejects.toThrow("broken");
    expect(admission.reading().leases).toBe(0);
  });

  it("does not start the work of a request that the admission refuses", async () => {
    const { admission } = setup();
    let starts = 0;
    expect(await runAdmitted(admission, { memory: 11 }, () => (starts += 1))).toMatchObject({ reason: "too-large" });
    expect(starts).toBe(0);
  });
});
