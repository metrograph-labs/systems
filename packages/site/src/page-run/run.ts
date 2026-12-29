/**
 * The service of the page "The service in a page": the first user of `@mark1russell7/service` in a browser. The service
 * reads one small file of the site on a loop, and it closes with the page.
 *
 * Each run is a new service with its own resources. A close of the page and a freeze of the page each end the run. A return
 * from the back/forward cache starts the next run (`pageRuns`). The record of the last run goes into the local storage at the
 * close. The next load of the page can show it, also in a new tab.
 */
import { errorTypeOf, loopMetrics, tracedCallContext, tracedRound } from "@mark1russell7/service/otel";
import { service, type Lifecycle } from "@mark1russell7/service";
import { browserHttpClient, pageProcess, pageRuns, type PageLifecycleSource } from "@mark1russell7/service/browser";
import { loop, pollSchedule } from "@mark1russell7/service/loop";
import { reportError, type ErrorRecord } from "@mark1russell7/otel-ts/error";
import { arrayOf, fieldOf, numberOf, readText, textOf } from "@mark1russell7/optional/read";
import { logs, SeverityNumber } from "@opentelemetry/api";

/** The name of the logger of the page, and the start of the name of each event. */
export const PAGE_RUN = "page.run";
/** The key of the record of the last run in the local storage. */
export const LAST_RUN = "systems.page-run";
/** The resources of a run, in the order of their open. They close in the reverse order. */
export const RESOURCES = ["the record", "the view"] as const;

const STATES = ["starts", "runs", "stopped", "failed"] as const;

/** The state of one run. A run that did not start has failed. */
export interface PageRunFacts {
  readonly run: number;
  readonly state: (typeof STATES)[number];
  /** the count of the reads of the file that passed */
  readonly reads: number;
  /** the count of the reads that failed */
  readonly failures: number;
  /** the time of the last read that passed, in milliseconds */
  readonly took: number | null;
  /** the resources in the order of their close */
  readonly closed: readonly string[];
  /** the state of the page at the close: `frozen`, `terminated`, or another state when the page itself stopped the run */
  readonly page: string | null;
}

/** The part of `localStorage` that the record uses. */
export type RunStorage = Pick<Storage, "getItem" | "setItem">;

export interface PageRunOptions {
  /** the tracker of the page, from `page-lifecycle-tracker` */
  readonly lifecycle: PageLifecycleSource;
  readonly origin: string;
  /** the path of the file that each round reads */
  readonly path: string;
  /** the period of the loop, in milliseconds */
  readonly every: number;
  readonly storage?: RunStorage | undefined;
}

/** The runs of a page, as a store that a view can read. */
export interface PageRunStore {
  /** This method gives each run of this load of the page, the first one first. */
  runs(): readonly PageRunFacts[];
  /** This method gives the error of the last read, or null after a read that passed. */
  error(): ErrorRecord | null;
  subscribe(changed: () => void): () => void;
  /** This method ends the current run and starts no more runs. */
  stop(): Promise<void>;
}

const s = (value: number) => ({ value, unit: "s" }) as const;
const ms = (value: number) => ({ value, unit: "ms" }) as const;
const CAPS = { "fail readiness": 1, "stop intake": 1, drain: 2, "close transports": 1, "stop the poller": 1, "tear down dependencies": 2 } as const;

/** This function reads the record of a run. A record with a field that is not there gives null: a page of a different version wrote it. */
const factsOf = (value: unknown): PageRunFacts | null => {
  const [run, reads, failures] = [numberOf(value, "run"), numberOf(value, "reads"), numberOf(value, "failures")];
  const state = STATES.find((each) => each === fieldOf(value, "state"));
  const closed = arrayOf(value, "closed", readText);
  if (run === undefined || reads === undefined || failures === undefined || state === undefined || closed === undefined) return null;
  return { run, state, reads, failures, took: numberOf(value, "took") ?? null, closed, page: textOf(value, "page") ?? null };
};

/** This function gives the record of the last run of the load before this one, or null. A storage that throws gives null. */
export const lastRun = (storage: RunStorage | undefined): PageRunFacts | null => {
  try {
    return factsOf(JSON.parse(storage?.getItem(LAST_RUN) ?? "null"));
  } catch {
    return null;
  }
};

/** This function starts the service of the page, and a new run each time that the page comes back. */
export const startPageRuns = (options: PageRunOptions): PageRunStore => {
  const { lifecycle, origin, path, every, storage } = options;
  let facts: readonly PageRunFacts[] = [];
  let failed: ErrorRecord | null = null;
  const listeners = new Set<() => void>();
  const tell = (): void => {
    for (const listener of [...listeners]) listener();
  };
  const change = (run: number, next: (before: PageRunFacts) => Partial<PageRunFacts>): PageRunFacts => {
    facts = facts.map((each) => (each.run === run ? { ...each, ...next(each) } : each));
    tell();
    return facts[run - 1]!;
  };
  const log = (event: string, body: string, attributes: Record<string, string | number>): void =>
    logs.getLogger(PAGE_RUN).emit({ eventName: `${PAGE_RUN}.${event}`, severityNumber: SeverityNumber.INFO, severityText: "INFO", body, attributes });

  const open = async (run: number): Promise<Lifecycle> => {
    const callContext = tracedCallContext();
    const api = browserHttpClient("site", { origin, system: null, knobs: { request_timeout: s(5), close_bound: s(1) }, check: { method: "GET", path } }, { callContext });
    const svc = service("page")
      .readiness({ type: "debounce", interval: s(5), failAfter: 3, recoverAfter: 1 })
      .liveness({ type: "window", failAfter: s(30) })
      .startup(s(10))
      .onRepeatSignal("ignore")
      .cooperativeWindow(s(1));
    api.attach(svc, { poll: { interval: s(5), jitter: 0.1, timeout: s(2) }, steps: { "local-state": "readiness" } });
    for (const [phase, cap] of Object.entries(CAPS)) svc.phase(phase, s(cap));
    const life = await svc.run({ process: pageProcess(lifecycle), telemetry: false });

    for (const resource of RESOURCES)
      await life.scope.use(
        () => resource,
        (name) => {
          const after = change(run, ({ closed }) => ({ state: "stopped", closed: [...closed, name], page: lifecycle.getState() }));
          try {
            storage?.setItem(LAST_RUN, JSON.stringify(after));
          } catch {
            // a full or closed storage loses the record of the next load, and the close of the run goes on
          }
        },
      );

    const round = tracedRound("page read", async (context) => {
      const began = performance.now();
      const sent = await api.request({ method: "GET", path }, { signal: context.signal });
      if (sent.outcome !== "ok") throw new Error(sent.error);
      if (sent.value.status !== 200) throw new Error(`the site gave the status ${sent.value.status}`);
      failed = null;
      change(run, ({ reads }) => ({ reads: reads + 1, took: performance.now() - began }));
    });
    loop(pollSchedule({ interval: ms(every), jitter: 0.1, timeout: s(6) }), round, {
      name: "page read",
      scope: life.scope,
      ...loopMetrics(),
      onFailure: ({ end }) => {
        failed = reportError(end.error, { logger: PAGE_RUN, procedure: { name: "page read" }, attributes: { "page.run": run, "error.type": errorTypeOf(end.error) } });
        change(run, ({ failures }) => ({ failures: failures + 1 }));
      },
    }).start();
    change(run, () => ({ state: "runs" }));
    log("started", `Run ${run} started.`, { "page.run": run });
    return life;
  };

  // The telemetry sends its last signals in the task of the event that ends the page. The resources close after that task,
  // thus the end of a run is a log record here, and the order of the closes is in the storage.
  const offEnd = lifecycle.subscribe(({ to }) => {
    const run = facts.at(-1);
    if ((to !== "frozen" && to !== "terminated") || run === undefined || run.state === "stopped" || run.state === "failed") return;
    log("ended", `The page ends run ${run.run}.`, { "page.run": run.run, "page.run.reads": run.reads, "page.run.failures": run.failures, "page.state": to });
  });

  const runs = pageRuns(lifecycle, async (): Promise<Lifecycle | null> => {
    const run = facts.length + 1;
    facts = [...facts, { run, state: "starts", reads: 0, failures: 0, took: null, closed: [], page: null }];
    tell();
    try {
      return await open(run);
    } catch (error) {
      failed = reportError(error, { logger: PAGE_RUN, procedure: { name: "page run" }, attributes: { "page.run": run } });
      change(run, () => ({ state: "failed" }));
      return null;
    }
  });

  return {
    runs: () => facts,
    error: () => failed,
    subscribe(changed) {
      listeners.add(changed);
      return () => void listeners.delete(changed);
    },
    async stop() {
      runs.stop();
      offEnd();
      await (await runs.current)?.shutdown("the reader left the page");
    },
  };
};
