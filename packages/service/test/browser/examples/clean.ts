// An example of the query: a browser can load this file.
// import { createServer } from "node:net";
import type { Server } from "node:net";
import { context } from "@opentelemetry/api";
import fc from "fast-check";

/** A server is a type here only. */
export type Holder = { readonly server: Server };

export const RUNS = Number(process.env["RUNS"] ?? 100);
export const text = "Buffer.from(x) and process.exit()";
export const active = (): unknown => context.active();
export const numbers = fc.integer();
