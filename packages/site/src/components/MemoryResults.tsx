/**
 * The measured values of the cells MEM.1 to MEM.5, from the newest copy `src/data/memory-<date>.json` of
 * `scripts/memory.ts`. With no copy, the component says that the cells have no record. Thus the first copy
 * needs no change of the page.
 */
import type { ReactElement } from "react";
import { newestCopy } from "../lib/newest-copy.ts";
import QueueResults, { type QueueCopy } from "./QueueResults.tsx";

const FILES = import.meta.glob<QueueCopy>("../data/memory-*.json", { eager: true, import: "default" });

export default function MemoryResults(props: { readonly copy?: QueueCopy | null }): ReactElement {
  const copy = props.copy === undefined ? newestCopy(FILES) : props.copy;
  if (copy === null) return <p className="sy-muted">The cells MEM.1 to MEM.5 have no record yet. Round 3 of the weekly schedule operates them, and then this page shows the median of each term.</p>;
  return <QueueResults copy={copy} />;
}
