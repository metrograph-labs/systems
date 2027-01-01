/**
 * This program gives the memory of a process that loaded one module and started nothing.
 * It repeats the first two rows of the table "Where the memory of a Node.js service goes" of `docs/SERVICE-CONTRACT.md`.
 *
 * Operate it on Linux: `node test/contract/module-memory.ts [the path of a module]`.
 * With no path, it gives the memory of the runtime only.
 */
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

/** The measured process is plain JavaScript: a TypeScript program loads the type stripper, which adds approximately 17 MiB. */
const MEASURED = `
import { readFileSync } from "node:fs";
const url = process.argv[1];
if (url) await import(url);
await new Promise((done) => setTimeout(done, 300));
gc();
gc();
const resident = Number(/^Rss:\\s+(\\d+)/m.exec(readFileSync("/proc/self/smaps_rollup", "utf8"))[1]) / 1024;
console.log(JSON.stringify({ residentMiB: resident, heapMiB: process.memoryUsage().heapUsed / 1024 ** 2 }));
process.exit(0);
`;

const path = process.argv[2];
const url = path === undefined ? [] : [pathToFileURL(resolve(path)).href];
const { status } = spawnSync(process.execPath, ["--expose-gc", "--input-type=module", "--eval", MEASURED, ...url], { stdio: "inherit" });
process.exitCode = status ?? 1;
