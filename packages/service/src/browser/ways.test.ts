import { describe, expect, it } from "vitest";
import type { PageMove, PageWindow } from "../../test/page/ways.ts";
import { tracker, WAYS } from "../../test/page/ways.ts";
import type { Lifecycle } from "../lifecycle.ts";
import { rig, run } from "../rig.ts";
import { pageProcess, pageRuns } from "./page.ts";

// The three ways to close a page, with the event of each one. The page gate (test/page/gate.ts) makes the same ways in
// Chromium and WebKit.

/** This function makes a window that sends the events of the ways. */
const fakeWindow = () => {
  const listeners: Record<PageMove["type"], ((event: { readonly persisted: boolean }) => void)[]> = { pagehide: [], pageshow: [] };
  const window: PageWindow = { addEventListener: (type, listener) => void listeners[type].push(listener) };
  return { window, fire: (type: PageMove["type"], persisted: boolean): void => listeners[type].forEach((listener) => listener({ persisted })) };
};

/** This function starts the runs of a page, with one resource in each run, and records each event and each close. */
const open = async () => {
  const { window, fire } = fakeWindow();
  const moves: PageMove[] = [];
  const page = tracker(window, "active", (move) => moves.push(move));
  const lives: Lifecycle[] = [];
  const closes: number[] = [];
  const runs = pageRuns(page, async () => {
    const life = await run(rig(), () => {}, { process: pageProcess(page, { window: { addEventListener() {}, removeEventListener() {} } }) });
    const id = lives.push(life);
    await life.scope.use(() => id, (one) => void closes.push(one));
    return life;
  });
  await runs.current;
  // the first load of a page
  fire("pageshow", false);
  return { fire, moves, page, runs, lives, closes };
};

/** This function gives the microtasks a turn. A page that closes gets no timer. */
const microtasks = async (): Promise<void> => {
  for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
};

describe("the ways to close a page", () => {
  it("are three, and each one tells its event", () => {
    expect(WAYS.map(({ name, closes, returns }) => [name, `${closes.type}, persisted ${closes.persisted}: ${closes.to}`, returns && `${returns.type}, persisted ${returns.persisted}: ${returns.to}`])).toEqual([
      ["a close of the page", "pagehide, persisted false: terminated", null],
      ["a navigation that ends the page", "pagehide, persisted false: terminated", null],
      ["a navigation that keeps the page in the back/forward cache", "pagehide, persisted true: frozen", "pageshow, persisted true: active"],
    ]);
  });

  it.each(WAYS)("$name: the stop is in the task of the event, and each resource closes one time", async ({ closes: { type, persisted, to } }) => {
    const { fire, moves, page, runs, lives, closes } = await open();
    expect(lives[0]?.signal.aborted).toBe(false);
    fire(type, persisted);
    // no await before these lines: a page that closes has no later task
    expect(page.getState()).toBe(to);
    expect(lives[0]?.signal.aborted).toBe(true);
    await microtasks();
    expect(closes).toEqual([1]);
    expect(moves).toEqual([{ type, persisted, to }]);
    expect(runs.count).toBe(1);
  });

  it("stop the service also when the report of the event throws", () => {
    const { window, fire } = fakeWindow();
    const page = tracker(window, "active", () => {
      throw new Error("the queue of the beacons is full");
    });
    let stops = 0;
    pageProcess(page).on("SIGTERM", () => void (stops += 1));
    expect(() => fire("pagehide", false)).toThrow("the queue of the beacons is full");
    expect(page.getState()).toBe("terminated");
    expect(stops).toBe(1);
  });

  it.each(WAYS.filter((way) => way.returns !== null))("$name: the return starts one new run, and the old one stays closed", async ({ closes: end, returns }) => {
    const { fire, moves, runs, lives, closes } = await open();
    fire(end.type, end.persisted);
    await microtasks();
    fire(returns!.type, returns!.persisted);
    await runs.current;
    expect(runs.count).toBe(2);
    expect(lives.map((life) => life.signal.aborted)).toEqual([true, false]);
    expect(closes).toEqual([1]);
    expect(moves).toEqual([end, returns]);
  });
});
