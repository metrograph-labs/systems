/** The sample scenes of the atlas. Each page of the atlas adds its own scene. */
import { CONNECT_DEFAULTS, connectOf } from "./connect.ts";
import { DATAPLANES, dataplaneOf } from "./dataplane.ts";
import { FAILOVER_DEFAULTS, failoverOf } from "./failover.ts";
import { FLOW_DEFAULTS, flowOf } from "./flows.ts";
import { GUEST_PATHS, guestScene } from "./guest.ts";
import { HOST_SCENES } from "./host.ts";
import { IDEAS } from "./ideas.ts";
import { KERNEL_DEFAULTS, kernelOf } from "./kernel.ts";
import { KINDS_SCENE } from "./kinds.ts";
import { FAULT_SCENES } from "./lab.ts";
import { cardView, cardsOf, chainsView, devicesView, readHost } from "./real.ts";
import { REQUEST_SCENE } from "./request.ts";
import { SAMPLE_HOST } from "./samples/host.ts";
import { WIRE_SCENES } from "./wire.ts";
import type { Scene } from "./scene.ts";

const sampleHost = readHost(SAMPLE_HOST);
const REAL_SCENES: readonly Scene[] = [devicesView(sampleHost).scene, chainsView(sampleHost)!.scene, cardView(cardsOf(sampleHost)[1]!).scene];

/** Each scene of the atlas. The gauge reads this list. */
export const SCENES: readonly Scene[] = [
  REQUEST_SCENE,
  ...WIRE_SCENES,
  KINDS_SCENE,
  ...HOST_SCENES,
  kernelOf(KERNEL_DEFAULTS).scene,
  connectOf(CONNECT_DEFAULTS).scene,
  ...GUEST_PATHS.map(({ id }) => guestScene(id)),
  failoverOf(FAILOVER_DEFAULTS).scene,
  flowOf(FLOW_DEFAULTS).scene,
  flowOf({ ...FLOW_DEFAULTS, slow: "card" }).scene,
  ...DATAPLANES.map((dataplane) => dataplaneOf({ dataplane, event: "packet" }).scene),
  ...FAULT_SCENES,
  ...IDEAS.map(({ scene }) => scene),
  ...REAL_SCENES,
];
