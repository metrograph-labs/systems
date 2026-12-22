// The path of a client to its host (SYS-139 part 2): the turn over the DNS answer, and what the next connection dials.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { DialPath, PathAddress } from "./path.ts";
import { addressPath, nextAddress, nodeResolve } from "./path.ts";

const A = { address: "192.0.2.1", family: 4 };
const B = { address: "2001:db8::2", family: 6 };
const C = { address: "192.0.2.3", family: 4 };

/** This function gives the addresses that a path dials, in their sequence. */
const dialed = (dial: DialPath | undefined): Promise<readonly PathAddress[]> =>
  new Promise((resolve, reject) => dial!.lookup("api", { all: true }, (error, list) => (error === null ? resolve(list as readonly PathAddress[]) : reject(error))));

describe("the next address of a DNS answer", () => {
  it("goes around the answer, and leaves out the address in use", () => {
    expect(nextAddress([A, B, C])).toBe(A);
    expect(nextAddress([A, B, C], { after: A.address })).toBe(B);
    expect(nextAddress([A, B, C], { after: C.address })).toBe(A);
    expect(nextAddress([A, B, C], { after: C.address, avoid: A.address })).toBe(B);
    expect(nextAddress([A], { after: A.address, avoid: A.address })).toBe(A);
    expect(nextAddress([])).toBeUndefined();
  });

  it("stays on the family of the label, if the answer has it", () => {
    expect(nextAddress([A, B, C], { after: A.address, prefer: "ipv4" })).toBe(C);
    expect(nextAddress([A, B, C], { after: A.address, prefer: "ipv6" })).toBe(B);
    expect(nextAddress([A, C], { after: A.address, prefer: "ipv6" })).toBe(C);
  });

  it("gives an address other than the one in use, if there is one (property)", () => {
    const answers = fc.uniqueArray(fc.integer({ min: 1, max: 250 }), { minLength: 2, maxLength: 6 });
    fc.assert(
      fc.property(answers, fc.nat(5), fc.nat(5), (hosts, after, avoid) => {
        const answer = hosts.map((host) => ({ address: `192.0.2.${host}`, family: 4 }));
        const used = answer[avoid % answer.length]!.address;
        const next = nextAddress(answer, { after: answer[after % answer.length]!.address, avoid: used });
        expect(answer).toContain(next);
        expect(next!.address).not.toBe(used);
      }),
    );
  });
});

describe("the path of a client", () => {
  const pathOf = (answers: { list: PathAddress[] }) => addressPath("api", async () => answers.list);

  it("gives the platform no lookup before the first change", () => {
    expect(pathOf({ list: [A, B] }).current()).toBeUndefined();
  });

  it("dials the next address first and the others after it, and keeps it up to the next change", async () => {
    const path = pathOf({ list: [A, B, C] });
    path.used("::ffff:192.0.2.1");
    expect(path.transport.take({ kind: "change-path" })).toBe(true);
    const first = path.current();
    expect(await dialed(first)).toEqual([B, A, C]);
    expect(await dialed(path.current())).toEqual([B, A, C]);
    expect(path.current()!.id).toBe(first!.id);
    path.transport.take({ kind: "change-path" });
    expect(path.current()!.id).not.toBe(first!.id);
    expect((await dialed(path.current()))[0]).toEqual(C);
  });

  it("goes on to the third address when the second did not answer and Node came back to the first", async () => {
    const path = pathOf({ list: [A, B, C] });
    path.used(A.address);
    path.transport.take({ kind: "change-path" });
    expect((await dialed(path.current()))[0]).toEqual(B);
    path.used(A.address);
    path.transport.take({ kind: "change-path" });
    expect((await dialed(path.current()))[0]).toEqual(C);
  });

  it("leaves the first address of the answer when no connection opened, and obeys the label", async () => {
    const path = pathOf({ list: [A, B, C] });
    path.transport.take({ kind: "change-path", prefer: "ipv4" });
    expect((await dialed(path.current()))[0]).toEqual(C);
  });

  it("takes the first address of a new answer that has no chosen address", async () => {
    const answers = { list: [A, B] };
    const path = pathOf(answers);
    path.transport.take({ kind: "change-path" });
    expect((await dialed(path.current()))[0]).toEqual(B);
    answers.list = [C, A];
    expect((await dialed(path.current()))[0]).toEqual(C);
  });

  it("gives one address without all, and gives an error for an empty answer and a failed lookup", async () => {
    const path = pathOf({ list: [A, B] });
    path.transport.take({ kind: "change-path" });
    const one = await new Promise((resolve) => path.current()!.lookup("api", {}, (...given) => resolve(given)));
    expect(one).toEqual([null, B.address, 6]);
    const empty = pathOf({ list: [] });
    empty.transport.take({ kind: "change-path" });
    await expect(dialed(empty.current())).rejects.toThrow("the DNS answer of api has no address");
    const failed = addressPath("api", () => Promise.reject("no resolver"));
    failed.transport.take({ kind: "change-path" });
    await expect(dialed(failed.current())).rejects.toThrow("no resolver");
  });

  it("takes only a change of the path, and none for a host that is an address", () => {
    expect(pathOf({ list: [A] }).transport.take({ kind: "retry" })).toBe(false);
    for (const host of ["192.0.2.1", "2001:db8::2"]) {
      const path = addressPath(host);
      expect(path.transport.actions).toEqual([]);
      expect(path.transport.take({ kind: "change-path" })).toBe(false);
      expect(path.current()).toBeUndefined();
    }
  });

  it("reads the addresses of a host from the resolver of the platform", async () => {
    expect((await nodeResolve("localhost")).map((one) => one.address)).toEqual(expect.arrayContaining([expect.stringMatching(/^(127\.0\.0\.1|::1)$/)]));
  });
});
