// The coverage of one package from its unit tests and its lab runs together (src/lib/coverage.ts).
//
//   pnpm exec tsx packages/site/scripts/coverage-merge.ts <package> <coverage-final.json of the unit tests> <coverage-final.json of a lab run>...
//
// Each file is the raw report of Vitest of one run. The reports must be of one commit. The unit report comes from
// `vitest run --coverage` in the folder of the package, and a lab run uploads its report as an artifact.
// The script writes the shares of the unit report and of all the reports as JSON. It changes no file.

import { readFileSync } from "node:fs";
import { mergedCoverage } from "../src/lib/coverage.ts";

const [name, ...files] = process.argv.slice(2);
if (name === undefined || files.length < 2) {
  console.error("usage: coverage-merge.ts <package> <coverage-final.json> <coverage-final.json>...");
  process.exit(2);
}
console.log(JSON.stringify(mergedCoverage(name, files.map((file) => JSON.parse(readFileSync(file, "utf8")) as unknown)), null, 2));
