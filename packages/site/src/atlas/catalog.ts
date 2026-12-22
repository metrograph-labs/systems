/** The catalog of the atlas: each part record, by its id. */
import { REQUEST_PARTS } from "./parts/request.ts";
import type { Part } from "./part.ts";
import type { Catalog } from "./scene.ts";

export const PARTS: readonly Part[] = [...REQUEST_PARTS];

export const CATALOG: Catalog = new Map(PARTS.map((part) => [part.id, part]));
