/**
 * The cells of the copies of src/data. Each exporter writes its own fields, thus these types have each field that the
 * pages and the scripts read from more than one copy.
 */

/** A band of times, in seconds. */
export interface Band {
  readonly low: number;
  readonly high: number;
}

/** These are the fields of a verdict. A copy keeps them in the cell itself, in `verdict` or in `result`. */
export interface Judged {
  readonly decision?: string;
  readonly counted?: number;
  readonly voided?: number;
  readonly band?: Band | null;
  readonly median?: number | null;
}

/** This is a cell of a copy, with each field that a figure can read. Each exporter writes some of them. */
export interface StudyCell extends Judged {
  readonly plan?: string | null;
  readonly id?: string;
  readonly name: string;
  readonly unit?: string;
  readonly verdict?: Judged;
  readonly result?: (Judged & { readonly runs?: readonly unknown[] }) | null;
  readonly prediction?: Partial<Record<"low" | "high", number | null>> & { readonly band?: Band | null; readonly freed?: Band | null };
  readonly runs?: readonly unknown[];
  readonly values?: readonly unknown[];
  readonly stages?: readonly { readonly stage: string; readonly median: number | null }[] | null;
  readonly writes?: {
    readonly lost: { readonly median: number | null; readonly total: number };
    readonly errors?: readonly { readonly name: string; readonly first: number }[];
  } | null;
}

/** This function gives the verdict of a cell, from the place where its copy keeps it. */
export const judgedOf = (cell: StudyCell): Judged => cell.verdict ?? cell.result ?? cell;

/** This function gives the full name of a cell: its ID and its name, with a space between them. */
export const fullNameOf = (cell: StudyCell): string => [cell.plan ?? cell.id, cell.name].filter((part) => part !== undefined && part !== null).join(" ");
