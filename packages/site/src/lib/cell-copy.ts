/**
 * The copy of the cells of a study with terms: its form, and the words of its values. The component
 * `QueueResults` shows a copy, and the lenses put its medians beside the values that they compute. The two
 * take each word from here, thus one value has one text on the page.
 */
import { slugOf } from "@mark1russell7/text/slug";
import { format, quantity } from "@mark1russell7/quantity";

/** One term of the law of a cell: its band, the value of each counted run, and their median. A count has a band of one value. */
export interface QueueTerm {
  readonly term: string;
  readonly unit: "count" | "s";
  readonly low: number;
  readonly high: number;
  readonly values: readonly (number | null)[];
  readonly median: number | null;
  /** This choice says if the median is inside the band. It is null with no median. */
  readonly inside: boolean | null;
}

/** The result of one cell with a record. */
export interface QueueResult {
  readonly decision: string;
  readonly counted: number;
  readonly voided: number;
  readonly why: string;
  readonly voids: string | null;
  readonly terms: readonly QueueTerm[];
  /** The first verdict of a cell that operated again, or null. */
  readonly first: string | null;
}

/** One cell of the copy. */
export interface QueueCellCopy {
  readonly id: string;
  readonly name: string;
  readonly why: string | null;
  readonly result: QueueResult | null;
}

/** The copy of the cells of one study with terms: the accept queue, the memory or the egress queue. */
export interface QueueCopy {
  readonly ranAt: string;
  readonly commit?: string;
  /** The runs of CI that made the records, as the script of the copies writes them. */
  readonly workflowRuns?: readonly string[];
  /** The runs of CI in the names of the folders of the records. An older copy has only these. */
  readonly workflows: readonly number[];
  readonly kernel: string;
  readonly hz: number;
  readonly cells: readonly QueueCellCopy[];
  /** The hash of the values that the exporter wrote (`sealOf` of scripts/limit-copy.ts). The copy of the accept queue has none. */
  readonly seal?: string;
}

/** This function gives the runs of CI of a copy, each one time. */
export const runsOf = (copy: Pick<QueueCopy, "workflowRuns" | "workflows">): readonly string[] => [...new Set(copy.workflowRuns ?? copy.workflows.map(String))];

/** This function gives the address of the log of a run of CI. */
export const runUrl = (run: string): string => `https://github.com/metrograph-labs/systems/actions/runs/${run}`;

/** This function gives the anchor of a cell on the page of its results, for example "mem-1". */
export const cellAnchor = (id: string): string => slugOf(id);

/**
 * This function gives the words of one value of a term, through `format` of the quantity package. A time below
 * 1 s is in milliseconds, because `format` keeps two decimals and a late timer is a part of a millisecond.
 */
export const valueText = (unit: QueueTerm["unit"], value: number | null): string => {
  if (value === null) return "none";
  const small = unit === "s" && value !== 0 && Math.abs(value) < 1;
  return format(small ? quantity(value * 1000, "ms") : quantity(value, unit));
};

/** This function gives the words of the band of a term: one value for a count with one value, else its two ends. */
export const bandText = (term: QueueTerm): string =>
  term.low === term.high ? valueText(term.unit, term.low) : `${valueText(term.unit, term.low)} to ${valueText(term.unit, term.high)}`;
