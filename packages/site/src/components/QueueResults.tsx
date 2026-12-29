/**
 * The results of the cells of a study with terms: the accept queue, the memory and the egress queue. The copy
 * comes from the exporter of the study, and the first sentence links the runs of CI that measured it.
 * Each cell has one table. Each row is one term of its law: the band of the prediction, the median of the
 * counted runs and the value of each run. The copy gives each value and each median, thus this component
 * computes nothing. A cell with no record shows its prediction and the words "no record".
 */
import { Fragment, type ReactElement } from "react";
import { bandText, cellAnchor, runsOf, runUrl, valueText, type QueueCellCopy, type QueueCopy, type QueueResult, type QueueTerm } from "../lib/cell-copy.ts";
import Verdict from "./Verdict.tsx";

export type { QueueCellCopy, QueueCopy, QueueResult, QueueTerm };

function TermTable(props: { readonly cell: QueueCellCopy; readonly result: QueueResult }): ReactElement {
  const { cell, result } = props;
  const runs = Math.max(0, ...result.terms.map((term) => term.values.length));
  return (
    <div className="sy-scroll">
      <table className="sy-table">
        <caption className="sy-muted">
          {cell.id}: the band of each term of the law, the median of the counted runs and each run.
        </caption>
        <thead>
          <tr>
            <th>Term</th>
            <th className="num">Band</th>
            <th className="num">Median</th>
            {Array.from({ length: runs }, (_, n) => (
              <th key={n} className="num">
                Trial {n + 1}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {result.terms.map((term) => (
            <tr key={term.term} data-inside={term.inside === null ? undefined : String(term.inside)}>
              <td>{term.term}</td>
              <td className="num">{bandText(term)}</td>
              <td className="num">
                {term.inside === false ? <Verdict decision="fails" text={valueText(term.unit, term.median)} /> : valueText(term.unit, term.median)}
              </td>
              {Array.from({ length: runs }, (_, n) => (
                <td key={n} className="num">
                  {valueText(term.unit, term.values[n] ?? null)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The links to the runs of CI that made the records of the copy. */
function RunLinks(props: { readonly runs: readonly string[] }): ReactElement | null {
  const { runs } = props;
  if (runs.length === 0) return null;
  return (
    <>
      {runs.length === 1 ? "The run of CI is " : "The runs of CI are "}
      {runs.map((run, index) => (
        <Fragment key={run}>
          {index === 0 ? null : ", "}
          <a href={runUrl(run)}>{run}</a>
        </Fragment>
      ))}
      .
    </>
  );
}

/** The results of each cell of the copy, one section for each cell. */
export default function QueueResults(props: { readonly copy: QueueCopy }): ReactElement {
  const { copy } = props;
  return (
    <div className="not-content sy-queue-results">
      <p className="sy-muted">
        The runners of GitHub measured these cells on {copy.ranAt}, on the kernel {copy.kernel} with HZ {copy.hz}
        {copy.commit === undefined ? "" : `, at the commit ${copy.commit.slice(0, 7)}`}. <RunLinks runs={runsOf(copy)} />
      </p>
      {copy.cells.map((cell) => (
        <section key={cell.id} id={cellAnchor(cell.id)} className="sy-frame" aria-label={`${cell.id} ${cell.name}`}>
          <header className="sy-head">
            <div className="sy-title">
              <strong>{cell.id}</strong> {cell.name}
            </div>
            {cell.result === null ? <span className="sy-muted">no record</span> : <Verdict decision={cell.result.decision} prefix={cell.result.first === null ? undefined : "re-run"} />}
          </header>
          {cell.why === null ? null : <p className="sy-muted">{cell.why}</p>}
          {cell.result === null ? null : (
            <>
              <p>{cell.result.why}</p>
              <TermTable cell={cell} result={cell.result} />
            </>
          )}
        </section>
      ))}
    </div>
  );
}
