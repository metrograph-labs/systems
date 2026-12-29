import { afterEach, describe, expect, it, vi } from "vitest";
import { LAST_RUN, lastRun, startPageRuns, type PageRunStore } from "./run.ts";

// The runs of the page with a tracker of the test and a `fetch` of the test. The test `scripts/page-run.test.ts` does the same in a real browser.

/** This function makes a lifecycle tracker that the test moves. */
const page = () => {
  let state = "active";
  const listeners = new Set<(transition: { readonly to: string }) => void>();
  return {
    getState: () => state,
    subscribe(listener: (transition: { readonly to: string }) => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    move(to: string) {
      state = to;
      for (const listener of [...listeners]) listener({ to });
    },
  };
};
const memory = () => {
  const kept = new Map<string, string>();
  return { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value) };
};

let store: PageRunStore | undefined;
afterEach(async () => {
  await store?.stop();
  store = undefined;
  vi.unstubAllGlobals();
});
const start = (lifecycle: ReturnType<typeof page>, storage: Pick<Storage, "getItem" | "setItem">): PageRunStore =>
  (store = startPageRuns({ lifecycle, origin: "http://site.example", path: "/file", every: 5, storage }));

describe("the runs of the page", () => {
  it("reads the file, closes at a freeze in the reverse order, and starts again at a return", async () => {
    vi.stubGlobal("fetch", async () => new Response("{}"));
    const lifecycle = page();
    const storage = memory();
    const runs = start(lifecycle, storage);
    let changes = 0;
    const off = runs.subscribe(() => (changes += 1));
    await vi.waitFor(() => expect(runs.runs()[0]).toMatchObject({ run: 1, state: "runs", failures: 0, closed: [] }));
    await vi.waitFor(() => expect(runs.runs()[0]!.reads).toBeGreaterThan(1));
    expect(changes).toBeGreaterThan(1);
    off();

    lifecycle.move("frozen");
    await vi.waitFor(() => expect(runs.runs()[0]).toMatchObject({ state: "stopped", closed: ["the view", "the record"], page: "frozen" }));
    expect(lastRun(storage)).toEqual(runs.runs()[0]);

    lifecycle.move("active");
    await vi.waitFor(() => expect(runs.runs()[1]).toMatchObject({ run: 2, state: "runs" }));
    expect(runs.runs()[0]!.closed).toHaveLength(2);
  });

  it("reads no record of a page of a different version", () => {
    const read = (value: unknown) => lastRun({ getItem: (key) => (key === LAST_RUN ? JSON.stringify(value) : null), setItem: () => undefined });
    const whole = { run: 1, state: "stopped", reads: 2, failures: 0, took: null, closed: ["the view"], page: "frozen" };
    expect(read(whole)).toEqual(whole);
    for (const key of ["run", "state", "reads", "failures", "closed"]) expect(read({ ...whole, [key]: undefined }), key).toBeNull();
    expect(read({ ...whole, state: "other" })).toBeNull();
  });

  it("keeps the loop after a read that fails, and shows the error until a read passes", async () => {
    let status = 500;
    vi.stubGlobal("fetch", async () => new Response("{}", { status }));
    const runs = start(page(), memory());
    await vi.waitFor(() => expect(runs.runs()[0]!.failures).toBeGreaterThan(0));
    expect(runs.error()).not.toBeNull();
    status = 200;
    await vi.waitFor(() => expect(runs.runs()[0]!.reads).toBeGreaterThan(0), { timeout: 10_000 });
    expect(runs.error()).toBeNull();
  }, 15_000);

  it("closes also with a storage that is full, and starts no run after its stop", async () => {
    vi.stubGlobal("fetch", async () => new Response("{}"));
    const lifecycle = page();
    const full = { getItem: () => null, setItem: () => { throw new Error("full"); } };
    const runs = start(lifecycle, full);
    await vi.waitFor(() => expect(runs.runs()[0]!.state).toBe("runs"));
    await runs.stop();
    expect(runs.runs()[0]).toMatchObject({ state: "stopped", closed: ["the view", "the record"], page: "active" });
    lifecycle.move("frozen");
    lifecycle.move("active");
    expect(runs.runs()).toHaveLength(1);

  });
});
