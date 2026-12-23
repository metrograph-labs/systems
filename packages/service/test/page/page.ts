import type { PageLifecycleSource, WsReplies } from "../../src/browser.ts";
import { beacon, browserHttpClient, browserWsClient, pageProcess, pageRuns } from "../../src/browser.ts";
import type { CallContext } from "../../src/call-context.ts";
import type { Lifecycle } from "../../src/index.ts";
import { service } from "../../src/index.ts";
import { loop, pollSchedule } from "../../src/loop.ts";
import type { Scope } from "../../src/scope.ts";

/** These types are the part of the DOM that the page uses. The package has no `dom` library. */
declare const document: { readonly visibilityState: string };
declare const location: { readonly origin: string };
declare const addEventListener: (type: "pagehide" | "pageshow", listener: (event: { readonly persisted: boolean }) => void) => void;

/**
 * This page is the subject of the gate `gate.ts`: a service with a loop of requests, one WebSocket, one long request and
 * three resources. The server of the gate records each event.
 */

const s = (value: number) => ({ value, unit: "s" });
const ms = (value: number) => ({ value, unit: "ms" });

/** This tracker has the shape and the states of `page-lifecycle-tracker`, for the events that the gate makes. */
const tracker = (): PageLifecycleSource => {
  let state = document.visibilityState === "visible" ? "active" : "hidden";
  const listeners = new Set<(transition: { readonly to: string }) => void>();
  const move = (to: string): void => {
    if (to === state) return;
    state = to;
    for (const listener of [...listeners]) listener({ to });
  };
  addEventListener("pagehide", (event) => move(event.persisted ? "frozen" : "terminated"));
  addEventListener("pageshow", (event) => {
    if (event.persisted) move("active");
  });
  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
};

/** This call context keeps the scope for the synchronous part of a call, and it writes no trace. */
const calls = (): CallContext => {
  let active: Scope | undefined;
  return {
    trace: () => undefined,
    run(scope, fn) {
      const before = active;
      active = scope;
      try {
        return fn();
      } finally {
        active = before;
      }
    },
    current: () => active,
    headers: () => ({}),
  };
};

const replies: WsReplies<Uint8Array> = { reply: () => null };
const page = tracker();

/** This function makes and starts the service of one run. Each run has its own id, and each resource has an id of the run. */
const start = async (): Promise<Lifecycle> => {
  const id = crypto.randomUUID();
  const context = calls();
  const api = browserHttpClient(
    "api",
    { origin: location.origin, system: null, knobs: { request_timeout: s(30), close_bound: s(1) }, check: { method: "GET", path: `/health?run=${id}` } },
    { callContext: context },
  );
  const feed = browserWsClient("feed", {
    url: `${location.origin.replace("http", "ws")}/feed?run=${id}`,
    system: null,
    knobs: { connect_bound: s(5), request_timeout: s(5), retry_base: ms(100), retry_cap: s(1), close_bound: s(1) },
    replies,
  });
  const poll = { interval: s(5), jitter: 0.1, timeout: s(2) };
  const svc = service("page")
    .readiness({ type: "debounce", interval: s(5), failAfter: 3, recoverAfter: 1 })
    .liveness({ type: "window", failAfter: s(30) })
    .startup(s(10))
    .onRepeatSignal("ignore")
    .cooperativeWindow(s(1));
  api.attach(svc, { poll, steps: { "local-state": "readiness" } });
  feed.attach(svc, { poll, steps: { "local-state": "readiness" } });
  const caps = { "fail readiness": 1, "stop intake": 1, drain: 4, "close transports": 1, "stop the poller": 1, "tear down dependencies": 2 };
  for (const [phase, cap] of Object.entries(caps)) svc.phase(phase, s(cap));
  const life = await svc.run({ process: pageProcess(page), telemetry: false });
  // the number tells the order of the closes: two beacons can arrive in another order
  let closes = 0;
  for (const resource of ["a", "b", "c"]) await life.scope.use(() => resource, (name) => beacon(`/closed?run=${id}`, `${(closes += 1)}${name}`));
  loop(pollSchedule({ interval: ms(50), jitter: 0, timeout: s(5) }), async () => void (await api.request({ method: "GET", path: `/tick?run=${id}` })), {
    name: "ticks",
    scope: life.scope,
  }).start();
  void api.request({ method: "POST", path: `/long?run=${id}` });
  // the law of the deadline: the scope of the call has 300 ms
  const short = life.scope.child("request", "short", { timeout: 300 });
  const late = await context.run(short, () => api.request({ method: "POST", path: `/late?run=${id}` }));
  await fetch(`/ready?run=${id}`, { method: "POST", body: JSON.stringify({ ...late, count: runs.count }) });
  return life;
};

const runs = pageRuns(page, start);
