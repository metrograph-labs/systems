/**
 * The measured values of the Socket.IO cells, from the newest copy `src/data/socketio-<date>.json` of
 * `scripts/socketio.ts`. With no copy, the component says that the cells have no record. Thus the first copy
 * needs no change of the page.
 */
import type { ReactElement } from "react";
import type { QueueCopy } from "../lib/cell-copy.ts";
import { newestCopy } from "../lib/newest-copy.ts";
import QueueResults from "./QueueResults.tsx";

const FILES = import.meta.glob<QueueCopy>("../data/socketio-*.json", { eager: true, import: "default" });

/** The newest copy of the cells, or null before the first one. */
export const SOCKETIO_COPY = newestCopy(FILES);

export default function SocketIoResults(props: { readonly copy?: QueueCopy | null }): ReactElement {
  const copy = props.copy === undefined ? SOCKETIO_COPY : props.copy;
  if (copy === null) return <p className="sy-muted">The Socket.IO cells have no record yet. Round 1 of the weekly schedule operates them, and then this page shows the median of each term.</p>;
  return <QueueResults copy={copy} />;
}
