// Writes src/atlas/cells.json again: the cells of the atlas with the records of the newest copies.
//
//   pnpm exec tsx packages/site/scripts/atlas-cells-write.ts [<out file>]
//
// The script open-refresh.ts starts this script in a process of its own after the move of the pages, because a module
// that is loaded before the move has the old copies. Start it by hand after a change of a cell of the labs.

import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { made, textOfCells } from "./atlas-composition.ts";

writeFileSync(process.argv[2] ?? fileURLToPath(new URL("../src/atlas/cells.json", import.meta.url)), textOfCells);
process.stdout.write(`the atlas has ${made.cells.length} cells of ${made.shapes.length} shapes\n`);
