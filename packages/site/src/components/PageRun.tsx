/**
 * The service in a page: a live view of the service of `../page-run/run.ts`. The page starts it when the view opens, and
 * the service closes with the page. The table has one row for each run of this load of the page.
 */
import { useEffect, useRef, useState, type ReactElement } from "react";
import { reportError, type ErrorRecord } from "@mark1russell7/otel-ts/error";
import { COLLECTOR, collectorOf, type Collector } from "../page-run/collector.ts";
import type { PageRunFacts, PageRunStore } from "../page-run/run.ts";
import Frame from "./Frame.tsx";
import { link } from "./Ledger.tsx";

/** The words of each state of a run. */
export const STATES: Readonly<Record<PageRunFacts["state"], string>> = { starts: "It starts", runs: "It operates", stopped: "It stopped", failed: "It did not start" };

/** The words of the state of the page that ended a run. */
const ENDS: Readonly<Record<string, string>> = { frozen: "the browser put the page in its cache", terminated: "the page closed" };

const closes = (facts: PageRunFacts): string =>
  facts.closed.length === 0 ? "" : `${facts.closed.join(", then ")}${facts.page === null || ENDS[facts.page] === undefined ? "" : `: ${ENDS[facts.page]}`}`;

/** The table of the runs. */
export function RunTable(props: { readonly runs: readonly PageRunFacts[] }): ReactElement {
  return (
    <div className="sy-scroll scroll-cue not-content" role="region" aria-label="The runs of this page" tabIndex={0}>
      <table className="sy-table">
        <thead>
          <tr>
            <th>Run</th>
            <th>State</th>
            <th>Reads</th>
            <th>Failures</th>
            <th>What closed</th>
          </tr>
        </thead>
        <tbody>
          {props.runs.map((each) => (
            <tr key={each.run} data-run={each.run} data-state={each.state}>
              <td>{each.run}</td>
              <td>{STATES[each.state]}</td>
              <td>{each.reads}</td>
              <td>{each.failures}</td>
              <td>{closes(each)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The sentence about the last run of the load before this one. */
export const lastLine = (last: PageRunFacts): string => `Before this load, run ${last.run} read the file ${last.reads === 1 ? "one time" : `${last.reads} times`} and closed ${last.closed.join(", then ")}.`;

type ErrorView = (record: ErrorRecord) => HTMLElement;

/** The last error of the service, in the shared view of an error. */
function LastError(props: { readonly record: ErrorRecord; readonly view: ErrorView }): ReactElement {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => box.current?.replaceChildren(props.view(props.record)), [props.record, props.view]);
  return <div ref={box} role="status" />;
}

/** This function gives the storage of the page, or nothing when the browser blocks it. */
const storageOf = (): Storage | undefined => {
  try {
    return localStorage;
  } catch {
    return undefined;
  }
};

export interface PageRunProps {
  /** the path of the file that the service reads */
  readonly path?: string | undefined;
  /** the period of the reads, in milliseconds */
  readonly every?: number | undefined;
}

export default function PageRun({ path = link("data-stamps.json"), every = 5000 }: PageRunProps): ReactElement {
  const [runs, setRuns] = useState<readonly PageRunFacts[]>([]);
  const [error, setError] = useState<ErrorRecord | null>(null);
  const [view, setView] = useState<ErrorView | null>(null);
  const [last, setLast] = useState<PageRunFacts | null>(null);
  const [collector, setCollector] = useState<Collector>({ endpoint: null, problem: null });

  useEffect(() => {
    const target = collectorOf(location.href);
    setCollector(target);
    let live = true;
    let store: PageRunStore | undefined;
    let signals: { shutdown(): Promise<void> } | undefined;
    const start = async (): Promise<void> => {
      // the signals start first, thus the first span of the service has a tracer
      // the view of an error comes now, because a page with no network cannot get it later
      const [{ startPageRuns, lastRun }, { getPageLifecycle }, { errorView }, telemetry] = await Promise.all([
        import("../page-run/run.ts"),
        import("page-lifecycle-tracker"),
        import("@mark1russell7/otel-ts/error-view"),
        target.endpoint === null ? undefined : import("../page-run/signals.ts"),
      ]);
      if (!live) return;
      if (target.endpoint !== null) signals = telemetry?.startSignals(target.endpoint);
      setView(() => (record: ErrorRecord) => errorView(record));
      const storage = storageOf();
      setLast(lastRun(storage));
      const opened = startPageRuns({ lifecycle: getPageLifecycle(), origin: location.origin, path, every, storage });
      store = opened;
      const read = (): void => {
        setRuns(opened.runs());
        setError(opened.error());
      };
      opened.subscribe(read);
      read();
    };
    start().catch((cause: unknown) => {
      const record = reportError(cause, { logger: "page.run", procedure: { name: "page run" } });
      if (live) setError(record);
    });
    return () => {
      live = false;
      void (async () => {
        await store?.stop();
        await signals?.shutdown();
      })();
    };
  }, [path, every]);

  const now = runs.at(-1);
  return (
    <Frame
      name="The service of this page"
      label="The service of this page"
      readout={[
        { label: "State", value: now === undefined ? "Not started" : STATES[now.state] },
        { label: "Run", value: now?.run ?? "–" },
        { label: "Reads", value: now?.reads ?? 0 },
        { label: "Last read", value: now?.took == null ? "–" : `${Math.round(now.took)} ms` },
      ]}
    >
      <RunTable runs={runs} />
      {last === null ? null : <p data-last-run={last.run}>{lastLine(last)}</p>}
      {error === null ? null : view === null ? <p role="alert">The service did not start: {error.message}</p> : <LastError record={error} view={view} />}
      <p>
        <a href={link("thesis/")}>Go to another page</a>, then press the back button of the browser.
      </p>
      <form className="sy-row" method="get">
        <label htmlFor="page-run-collector">Collector on this computer</label>
        <input id="page-run-collector" name={COLLECTOR} type="url" placeholder="http://localhost:4318" defaultValue={collector.endpoint ?? ""} key={collector.endpoint} />
        <button type="submit" className="sy-button">
          Send the signals
        </button>
      </form>
      <p role="status">{collector.problem ?? (collector.endpoint === null ? "The page sends no signal." : `The page sends its signals to ${collector.endpoint}.`)}</p>
    </Frame>
  );
}
