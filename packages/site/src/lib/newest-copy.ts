const DATED = /^([a-z0-9][a-z0-9-]*?)-(\d{4}-\d{2}-\d{2})\.json$/;

/** This function gives the series and the day of a copy from its name, `<series>-<date>.json`, or null for a name with no day. */
export function datedName(name: string): { readonly series: string; readonly date: string } | null {
  const match = DATED.exec(name);
  return match?.[1] === undefined || match[2] === undefined ? null : { series: match[1], date: match[2] };
}

/** This function gives the name of the newest copy of a series, or null for no copy. A series can be the start of the name of another one. */
export const newestName = (names: readonly string[], series: string): string | null => names.filter((name) => datedName(name)?.series === series).sort().at(-1) ?? null;

/** This function gives the copy with the last date in its name, `<study>-<date>.json`, or null for no copy. */
export const newestCopy = <Copy>(files: Readonly<Record<string, Copy>>): Copy | null => {
  const last = Object.keys(files).sort().at(-1);
  return last === undefined ? null : files[last]!;
};
