import { describe, expect, it } from "vitest";

// Each entry of the package that a browser can load. The browser gate operates this file in a real Chromium, and
// `pnpm test` operates it in Node. browser-gate.test.ts holds the list equal to the query over the imports.

/** Each function loads one entry, by the name of the entry in the manifest. */
const ENTRIES: Readonly<Record<string, () => Promise<object>>> = {
  ".": () => import("./index.ts"),
  "./admission": () => import("./admission.ts"),
  "./authority": () => import("./authority.ts"),
  "./authority-sqlite": () => import("./authority-sqlite.ts"),
  "./backoff": () => import("./backoff.ts"),
  "./browser": () => import("./browser.ts"),
  "./canary": () => import("./canary.ts"),
  "./channel": () => import("./channel.ts"),
  "./clock": () => import("./clock.ts"),
  "./diagnosis": () => import("./diagnosis.ts"),
  "./elected": () => import("./elected.ts"),
  "./elected-sqlite": () => import("./elected-sqlite.ts"),
  "./fallback": () => import("./fallback.ts"),
  "./graph": () => import("./graph.ts"),
  "./graph-live": () => import("./graph-live.ts"),
  "./graph-runner": () => import("./graph-runner.ts"),
  "./heartbeat": () => import("./heartbeat.ts"),
  "./http-client": () => import("./http-client.ts"),
  "./limiter": () => import("./limiter.ts"),
  "./loop": () => import("./loop.ts"),
  "./mongodb": () => import("./mongodb.ts"),
  "./otel": () => import("./otel.ts"),
  "./pg": () => import("./pg.ts"),
  "./rabbitmq": () => import("./rabbitmq.ts"),
  "./read-keep": () => import("./read-keep.ts"),
  "./redis": () => import("./redis.ts"),
  "./removal": () => import("./removal.ts"),
  "./rollout": () => import("./rollout.ts"),
  "./rules": () => import("./rules.ts"),
  "./schedule": () => import("./schedule.ts"),
  "./scope": () => import("./scope.ts"),
  "./slices": () => import("./slices.ts"),
  "./throttle": () => import("./throttle.ts"),
  "./websocket": () => import("./websocket.ts"),
};

describe("an entry that a browser can load", () => {
  it.each(Object.keys(ENTRIES))("%s loads and gives its functions", async (name) => {
    expect(Object.keys(await ENTRIES[name]!())).not.toEqual([]);
  });
});
