/**
 * This program gives the memory of a process that loaded one module and started nothing.
 * It reads the table "Where the memory of a Node.js service goes" of `docs/SERVICE-CONTRACT.md`.
 *
 * Operate it on Linux: `node --expose-gc test/contract/module-memory.mjs [the path of a module]`.
 * With no path, it gives the memory of the runtime only. The program is JavaScript, because a TypeScript program loads
 * the type stripper of Node.js, and that adds approximately 17 MiB.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const MIB = 1024 ** 2;
const SETTLE_MS = 300;

const path = process.argv[2];
if (path !== undefined) await import(pathToFileURL(resolve(path)).href);
await sleep(SETTLE_MS);
if (globalThis.gc === undefined) throw new Error("start this program with --expose-gc");
globalThis.gc();
globalThis.gc();

const rollup = readFileSync("/proc/self/smaps_rollup", "utf8");
const residentKiB = Number(/^Rss:\s+(\d+)/m.exec(rollup)?.[1]);
const { heapUsed } = process.memoryUsage();
process.stdout.write(`${JSON.stringify({ module: path ?? null, residentMiB: residentKiB / 1024, heapMiB: heapUsed / MIB })}\n`);
process.exit(0);
