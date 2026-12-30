/**
 * The cases of the speed gate of this package: the four functions that a page or a loop over records calls most. Each case
 * loads the source from a checkout, so one script times the base commit and the head. The inputs have seeds, so each child
 * gets the same values.
 *
 * One call of a case does the work for many amounts. A shorter call has two speeds, because the compiler of Node.js changes
 * its code between the samples.
 */
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { SpeedArm, SpeedCase } from "@mark1russell7/rigor-bench/speed-gate";
import { canonicalJson, random, sha256Hex } from "@mark1russell7/rigor-generators";

type Entry = typeof import("../src/index.ts");
type Quantity = import("../src/index.ts").Quantity;

/** The folder of the package in a checkout of the repository. */
const FOLDER = join("packages", "quantity");

/** This function loads the root entry of the package from its folder in a checkout. */
const load = async (folder: string): Promise<Entry> => (await import(pathToFileURL(join(folder, "src", "index.ts")).href)) as Entry;

/** This function gives the arm of a call. The hash is the hash of the result, so two children of one arm must give the same result. */
const armOf = (run: () => unknown): SpeedArm => ({ run, hash: sha256Hex(canonicalJson(run())) });

/** The pairs of units of the case `convert`: a time, a length, a mass, data, energy, a rate, a temperature and a price. */
const PAIRS = [
  ["min", "s"],
  ["mi", "km"],
  ["lb", "kg"],
  ["MiB", "MB"],
  ["kWh", "BTU"],
  ["km/h", "m/s"],
  ["degF", "degC"],
  ["USD/mo", "USD/yr"],
] as const;

/** The units of the case `format`: money, a price, a time, a unit with a word, a percentage, a count and two compounds. */
const SHOWN = ["USD", "EUR/kWh", "s", "d", "%", "{rep}", "kcal/(h·kg)", "mi/h"] as const;

/** This function gives `count` seeded values with two decimal places. */
const valuesOf = (name: string, count: number): number[] => {
  const r = random(`quantity/speed/${name}`);
  return Array.from({ length: count }, () => r.int(1, 10_000_000) / 100);
};

/** The cases by id, from the folder of the package. The tests use this form, because a mutation run copies only that folder. */
export const PACKAGE_CASES: Readonly<Record<string, SpeedCase>> = {
  "convert 4000 amounts between eight pairs of units": async (folder) => {
    const { convert, quantity } = await load(folder);
    const work = valuesOf("convert", 4000).map((value, i): readonly [Quantity, string] => {
      const [from, to] = PAIRS[i % PAIRS.length] as (typeof PAIRS)[number];
      return [quantity(value, from), to];
    });
    return armOf(() => work.map(([amount, to]) => convert(amount, to).value));
  },
  "add 4000 times in four units": async (folder) => {
    const { add, quantity } = await load(folder);
    const units = ["min", "s", "h", "ms"] as const;
    const times = valuesOf("add", 4000).map((value, i) => quantity(value, units[i % units.length] as string));
    return armOf(() => times.map((time, i) => add(time, times[times.length - 1 - i] as Quantity).value));
  },
  "format 4000 amounts in eight units": async (folder) => {
    const { format, quantity } = await load(folder);
    const amounts = valuesOf("format", 4000).map((value, i) => quantity(value, SHOWN[i % SHOWN.length] as string));
    return armOf(() => amounts.map((amount) => format(amount)));
  },
  "formatDuration of 1000 times": async (folder) => {
    const { formatDuration, quantity } = await load(folder);
    const units = ["s", "min", "ms"] as const;
    const times = valuesOf("duration", 1000).map((value, i) => quantity(value, units[i % units.length] as string));
    return armOf(() => times.map((time) => formatDuration(time)));
  },
};

/** The cases by id. Each case takes the root of a checkout of the repository. */
export const CASES: Readonly<Record<string, SpeedCase>> = Object.fromEntries(
  Object.entries(PACKAGE_CASES).map(([id, make]): [string, SpeedCase] => [id, (root) => make(join(root, FOLDER))]),
);
