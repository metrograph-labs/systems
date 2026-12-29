/**
 * The measured values of a lane, from the copy of the cells of its page. A lane shows a median only at the
 * settings of a cell that has a record in the copy. A lens computes no median. It takes each one from the
 * copy, as the tables of the page do.
 */
import type { Quantity } from "@mark1russell7/quantity";
import { cellAnchor, valueText, type QueueCellCopy, type QueueCopy, type QueueTerm } from "../lib/cell-copy.ts";
import type { Measured } from "./lens.ts";

/** A preset with the settings of a cell of the harness, or of no cell. */
interface CellPreset<S> {
  readonly settings: S;
  readonly cell: string | null;
}

/** This function gives the cell of a copy whose settings are these, or null. The settings are plain data in one order of keys. */
export const cellAt = <S>(copy: QueueCopy | null, presets: readonly CellPreset<S>[], settings: S): QueueCellCopy | null => {
  if (copy === null) return null;
  const same = JSON.stringify(settings);
  const plan = presets.find((preset) => preset.cell !== null && JSON.stringify(preset.settings) === same)?.cell;
  return copy.cells.find((cell) => cell.id === plan && cell.result !== null) ?? null;
};

/** This function gives the term of a cell by its name, or undefined when the cell has no value of it. */
export const termAt = (cell: QueueCellCopy | null, name: string): (QueueTerm & { readonly median: number }) | undefined => {
  const term = cell?.result?.terms.find((each) => each.term === name);
  return term === undefined || term.median === null ? undefined : { ...term, median: term.median };
};

/** This function gives one measured value of a lane: the median of a term, beside the value that the page computes. */
export const measuredOf = (page: string, cell: QueueCellCopy | null, name: string, computed: string, at: (median: number) => Quantity | null = () => null): Measured[] => {
  const term = termAt(cell, name);
  if (cell === null || term === undefined) return [];
  const counted = term.values.filter((value) => value !== null).length;
  return [
    {
      cell: `${cell.id}, ${term.term}`,
      measured: `${valueText(term.unit, term.median)} (median of ${counted} runs)`,
      computed,
      href: `${page}#${cellAnchor(cell.id)}`,
      at: at(term.median),
    },
  ];
};
