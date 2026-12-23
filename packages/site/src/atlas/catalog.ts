/** The catalog of the atlas: each part record, by its id. */
import { HOST_PARTS } from "./records/host.ts";
import { LAB_PARTS } from "./records/lab.ts";
import { DEVICE_PARTS } from "./records/devices.ts";
import { NIC_PARTS } from "./records/nics.ts";
import { REQUEST_PARTS } from "./records/request.ts";
import { STACK_PARTS } from "./records/stack.ts";
import { VIRTUAL_PARTS } from "./records/virtual.ts";
import { WIRE_PARTS } from "./records/wire.ts";
import type { Part } from "./part.ts";
import type { Catalog } from "./scene.ts";

export const PARTS: readonly Part[] = [...REQUEST_PARTS, ...WIRE_PARTS, ...NIC_PARTS, ...HOST_PARTS, ...STACK_PARTS, ...VIRTUAL_PARTS, ...LAB_PARTS, ...DEVICE_PARTS];

export const CATALOG: Catalog = new Map(PARTS.map((part) => [part.id, part]));
