/** This function gives the copy with the last date in its name, `<study>-<date>.json`, or null for no copy. */
export const newestCopy = <Copy>(files: Readonly<Record<string, Copy>>): Copy | null => {
  const last = Object.keys(files).sort().at(-1);
  return last === undefined ? null : files[last]!;
};
