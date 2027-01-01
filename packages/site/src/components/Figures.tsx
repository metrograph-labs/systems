/**
 * The numbers of a page of results, from the copy that the page shows (`lib/figures.ts`). Each component writes only
 * text in the line, thus a sentence of the page has the number of the newest run after a refresh.
 *
 * These components have no state. The site renders them to HTML when it builds, and they need no script.
 */
import type { ReactElement } from "react";
import { copyNumberAt, countOf, dayOf, isFromCi, linuxOf, outcomeOf, readOf, workflowRunsOf, type Counted, type Stat, type StudyName } from "../lib/figures.ts";
import { count } from "../lib/format.ts";

/** The page of a run of CI, by its id. */
const RUN = "https://github.com/metrograph-labs/systems/actions/runs/";

/**
 * This component shows one number of a cell, with its unit: `<Read of="pg" cell="T01.defaults.122" />` is its median. `stat`
 * gives a different number of the cell. `field` gives the field of a run that `min` and `max` read. `at` is a path in the copy, for a number with no cell.
 */
export function Read(props: { readonly of: StudyName } & ({ readonly cell: string | readonly string[]; readonly stat?: Stat; readonly field?: string } | { readonly at: string })): ReactElement {
  return <>{"at" in props ? copyNumberAt(props.of, props.at) : readOf(props.of, props.cell, props.stat, props.field)}</>;
}

/** This component shows the day of the runs of a page. */
export function Day(props: { readonly of: StudyName }): ReactElement {
  return <>{dayOf(props.of)}</>;
}

/** This component shows the count of the cells of a study, or the count of the runs of each cell: `<Count of="pg" what="runs" />`. */
export function Count(props: { readonly of: StudyName; readonly what: Counted }): ReactElement {
  return <>{count(countOf(props.of, props.what))}</>;
}

/** This component shows the kernel of the runs of a page and its clock. */
export function Kernel(props: { readonly of: StudyName }): ReactElement {
  return <>{linuxOf(props.of)}</>;
}

/** This component links each run of CI that gave the copy of a page. */
export function CiRuns(props: { readonly of: StudyName }): ReactElement {
  return (
    <>
      {workflowRunsOf(props.of).map((id, at) => (
        <span key={id}>
          {at === 0 ? "" : ", "}
          <a href={`${RUN}${id}`}>{id}</a>
        </span>
      ))}
    </>
  );
}

/** This component tells where the runs of a page operated: the runners of GitHub with the runs of CI, or the lab machine. */
export function Origin(props: { readonly of: StudyName }): ReactElement {
  if (!isFromCi(props.of)) return <>one lab machine</>;
  return (
    <>
      the hosted runners of GitHub, in the run <CiRuns of={props.of} />
    </>
  );
}

/** This component tells how the cells of a page came out, and it names each cell that fails. `law` is the source of the predictions. */
export function Outcome(props: { readonly of: StudyName; readonly law?: string }): ReactElement {
  const { cells, runs, failed } = outcomeOf(props.of, props.law);
  return (
    <>
      {cells} {runs}
      {failed.length === 0 ? null : (
        <>
          {" "}
          {failed.length === 1 ? "The cell that fails is " : "The cells that fail are "}
          {failed.map((key, at) => (
            <span key={key}>
              {at === 0 ? "" : ", "}
              <code>{key}</code>
            </span>
          ))}
          .
        </>
      )}
    </>
  );
}
