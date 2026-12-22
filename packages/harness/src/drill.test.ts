import { describe, expect, it } from "vitest";
import type { ProbeEvent } from "./cell.ts";
import { lastWriteOf } from "./drill.ts";
import type { GroupClient } from "./group.ts";

/** This function gives a client whose lines are an array. A test adds a line at a later time, as the stream of the client does. */
const clientOf = (events: ProbeEvent[]): GroupClient => ({ events, until: () => Promise.reject(new Error("not used")), stop: () => Promise.resolve() });
const sent = (n: number): ProbeEvent => ({ ev: "sent", n, t: n * 1e9 }) as unknown as ProbeEvent;

describe("the last write of a backup", () => {
  it("gives the write and the time of its line", async () => {
    expect(await lastWriteOf(clientOf([sent(1), sent(2)]), 2)).toEqual({ n: 2, t: 2e9 });
  });

  it("waits for a line that comes after the backup", async () => {
    const events = [sent(1)];
    const late = setTimeout(() => events.push(sent(2)), 50);
    try {
      expect(await lastWriteOf(clientOf(events), 2, 5_000)).toEqual({ n: 2, t: 2e9 });
    } finally {
      clearTimeout(late);
    }
  });

  it("refuses a write whose line does not come, thus no record has a backup with an unknown last write", async () => {
    await expect(lastWriteOf(clientOf([sent(1)]), 2, 30)).rejects.toThrow("a backup holds the write 2, and the client gave no line of that write in 30 ms");
  });

  it("gives null for a backup with no write, and does not wait", async () => {
    expect(await lastWriteOf(clientOf([]), 0)).toBeNull();
  });
});
