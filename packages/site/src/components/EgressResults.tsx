/**
 * The measured values of the cells EQ.1 to EQ.7, from the newest copy `src/data/egress-<date>.json` of
 * `scripts/egress.ts`. With no copy, the component says that the cells have no record. Thus the first copy
 * needs no change of the page.
 */
import type { ReactElement } from "react";
import QueueResults, { type QueueCopy } from "./QueueResults.tsx";

const FILES = import.meta.glob<QueueCopy>("../data/egress-*.json", { eager: true, import: "default" });

/** This function gives the copy with the last date in its name, or null for no copy. */
export const newestOf = (files: Readonly<Record<string, QueueCopy>>): QueueCopy | null => {
  const last = Object.keys(files).sort().at(-1);
  return last === undefined ? null : files[last]!;
};

export default function EgressResults(props: { readonly copy?: QueueCopy | null }): ReactElement {
  const copy = props.copy === undefined ? newestOf(FILES) : props.copy;
  if (copy === null) return <p className="sy-muted">The cells EQ.1 to EQ.7 have no record yet. The page shows the median of each term here after the first record.</p>;
  return <QueueResults copy={copy} />;
}
