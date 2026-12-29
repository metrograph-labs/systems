/**
 * The measured values of the cells EQ.1 to EQ.7, from the newest copy `src/data/egress-<date>.json` of
 * `scripts/egress.ts`. With no copy, the component says that the cells have no record. Thus the first copy
 * needs no change of the page.
 */
import type { ReactElement } from "react";
import type { QueueCopy } from "../lib/cell-copy.ts";
import { newestCopy } from "../lib/newest-copy.ts";
import QueueResults from "./QueueResults.tsx";

const FILES = import.meta.glob<QueueCopy>("../data/egress-*.json", { eager: true, import: "default" });

/** The newest copy of the cells, or null before the first one. The lanes of the page take their medians from it. */
export const EGRESS_COPY = newestCopy(FILES);

export default function EgressResults(props: { readonly copy?: QueueCopy | null }): ReactElement {
  const copy = props.copy === undefined ? EGRESS_COPY : props.copy;
  if (copy === null) return <p className="sy-muted">The cells EQ.1 to EQ.7 have no record yet. Round 0 of the weekly schedule operates them, and then this page shows the median of each term.</p>;
  return <QueueResults copy={copy} />;
}
