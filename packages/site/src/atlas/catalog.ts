/** The catalog of the atlas: each part record, by its id. */
import { HOST_PARTS } from "./parts/host.ts";
import { NIC_PARTS } from "./parts/nics.ts";
import { REQUEST_PARTS } from "./parts/request.ts";
import { STACK_PARTS } from "./parts/stack.ts";
import { VIRTUAL_PARTS } from "./parts/virtual.ts";
import { WIRE_PARTS } from "./parts/wire.ts";
import type { Part } from "./part.ts";
import type { Catalog } from "./scene.ts";

export const PARTS: readonly Part[] = [...REQUEST_PARTS, ...WIRE_PARTS, ...NIC_PARTS, ...HOST_PARTS, ...STACK_PARTS, ...VIRTUAL_PARTS];

export const CATALOG: Catalog = new Map(PARTS.map((part) => [part.id, part]));
