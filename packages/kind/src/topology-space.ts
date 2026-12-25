import { randomUUID } from "node:crypto";
import type { TopologyRig } from "./topology.ts";

/** This time is the longest wait for a pod or a line of its log, in ms. */
export const READY_MS = 120_000;
/** This time is the longest wait for the end of the namespace of a lab. */
const DELETE_WAIT = "60s";

/** A lab space is the namespace of one lab in a cluster, with the commands of `kubectl` in it. */
export interface LabSpace {
  readonly namespace: string;
  /** This method makes the namespace, and waits for its service account. */
  open(): Promise<void>;
  kubectl(args: readonly string[], input?: string): Promise<string>;
  /** This method waits until each pod is ready. */
  ready(...pods: readonly string[]): Promise<void>;
  /** This method deletes the namespace with each object in it. A space that did not open has nothing to delete. */
  remove(): Promise<void>;
}

/** This function gives the space of a lab, with a new name after a prefix. */
export const labSpace = (rig: Pick<TopologyRig, "apply" | "kubectl">, prefix: string): LabSpace => {
  const namespace = `${prefix}-${randomUUID().slice(0, 8)}`;
  const kubectl: LabSpace["kubectl"] = (args, input) => rig.kubectl(["-n", namespace, ...args], input);
  let made = false;
  return {
    namespace,
    kubectl,
    async open() {
      made = true;
      await rig.apply([{ apiVersion: "v1", kind: "Namespace", metadata: { name: namespace } }]);
      // a pod needs the service account of its namespace, and a controller makes it a moment later
      await kubectl(["wait", "--for=create", "serviceaccount/default", "--timeout=60s"]);
    },
    async ready(...pods) {
      await kubectl(["wait", "--for=condition=Ready", ...pods.map((pod) => `pod/${pod}`), `--timeout=${READY_MS / 1000}s`]);
    },
    async remove() {
      if (made) await rig.kubectl(["delete", "namespace", namespace, "--wait=true", `--timeout=${DELETE_WAIT}`]).catch(() => undefined);
      made = false;
    },
  };
};

/** This function gives a pod of one container on a node. It has no link of a Service and no token, and its stop is immediate. */
export const podOf = (namespace: string, node: string, name: string, container: Readonly<Record<string, unknown>>, volumes: readonly unknown[] = [], spec: Readonly<Record<string, unknown>> = {}): unknown => ({
  apiVersion: "v1",
  kind: "Pod",
  metadata: { name, namespace },
  spec: {
    nodeName: node,
    restartPolicy: "Never",
    terminationGracePeriodSeconds: 0,
    enableServiceLinks: false,
    automountServiceAccountToken: false,
    containers: [{ name, imagePullPolicy: "Never", ...container }],
    ...(volumes.length === 0 ? {} : { volumes }),
    ...spec,
  },
});
