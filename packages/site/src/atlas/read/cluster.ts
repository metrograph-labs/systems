/**
 * This reader makes the records of a cluster from the output of `kubectl get -o json`. It is a pure function of a text, with
 * no process. It reads names, addresses and states only, thus no environment variable of a pod stays.
 */
import { booleanOf, fieldOf, recordOf, textOf } from "@mark1russell7/optional/read";
import { jsonValues } from "./json.ts";

export interface ClusterNode {
  readonly name: string;
  readonly ready: boolean;
  readonly address?: string;
  /** the addresses of its pods */
  readonly pods?: string;
}

export interface ClusterPod {
  readonly space: string;
  readonly name: string;
  readonly ready: boolean;
  readonly phase: string;
  readonly node?: string;
  readonly address?: string;
  /** the pod uses the network of its node */
  readonly hostNetwork: boolean;
}

export interface ClusterService {
  readonly space: string;
  readonly name: string;
  readonly kind: string;
  readonly address?: string;
}

/** One address behind a Service, from its EndpointSlices. */
export interface ClusterEndpoint {
  readonly space: string;
  readonly service: string;
  readonly address: string;
  readonly ready: boolean;
  /** the pod gets SIGTERM, and it can serve until its end */
  readonly terminating: boolean;
  readonly pod?: string;
}

export interface Cluster {
  readonly nodes: readonly ClusterNode[];
  readonly pods: readonly ClusterPod[];
  readonly services: readonly ClusterService[];
  readonly endpoints: readonly ClusterEndpoint[];
}

const listAt = (value: unknown, key: string): readonly unknown[] => {
  const list = fieldOf(value, key);
  return Array.isArray(list) ? list : [];
};

const isReady = (status: unknown): boolean => listAt(status, "conditions").some((each) => textOf(each, "type") === "Ready" && textOf(each, "status") === "True");
const known = <K extends string>(key: K, value: string | undefined): { readonly [P in K]?: string } => (value === undefined || value === "" ? {} : ({ [key]: value } as { [P in K]: string }));

/** This function reads one list or more of nodes, pods, Services and EndpointSlices. Each other kind of object has no meaning here. */
export const readCluster = (text: string): Cluster => {
  const nodes: ClusterNode[] = [];
  const pods: ClusterPod[] = [];
  const services: ClusterService[] = [];
  const endpoints: ClusterEndpoint[] = [];
  const objects = jsonValues(text).flatMap((value): readonly unknown[] => (Array.isArray(fieldOf(value, "items")) ? listAt(value, "items") : [value]));
  for (const object of objects) {
    const [kind, meta, spec, status] = [textOf(object, "kind"), recordOf(object, "metadata"), recordOf(object, "spec"), recordOf(object, "status")];
    const name = textOf(meta, "name");
    if (kind === undefined || name === undefined) throw new TypeError("an object has no kind or no name. Is the output from `kubectl get -o json`?");
    const space = textOf(meta, "namespace") ?? "default";
    if (kind === "Node") {
      const address = listAt(status, "addresses").find((each) => textOf(each, "type") === "InternalIP");
      nodes.push({ name, ready: isReady(status), ...known("address", textOf(address, "address")), ...known("pods", textOf(spec, "podCIDR")) });
    } else if (kind === "Pod") {
      pods.push({ space, name, ready: isReady(status), phase: textOf(status, "phase") ?? "Unknown", hostNetwork: booleanOf(spec, "hostNetwork") === true, ...known("node", textOf(spec, "nodeName")), ...known("address", textOf(status, "podIP")) });
    } else if (kind === "Service") {
      services.push({ space, name, kind: textOf(spec, "type") ?? "ClusterIP", ...known("address", textOf(spec, "clusterIP")) });
    } else if (kind === "EndpointSlice") {
      const service = textOf(recordOf(meta, "labels"), "kubernetes.io/service-name");
      if (service === undefined) continue;
      for (const each of listAt(object, "endpoints")) {
        const conditions = recordOf(each, "conditions");
        const target = recordOf(each, "targetRef");
        const address = listAt(each, "addresses")[0];
        // Kubernetes says that a client reads an absent `ready` as true
        if (typeof address === "string") endpoints.push({ space, service, address, ready: booleanOf(conditions, "ready") !== false, terminating: booleanOf(conditions, "terminating") === true, ...known("pod", textOf(target, "kind") === "Pod" ? textOf(target, "name") : undefined) });
      }
    }
  }
  return { nodes, pods, services, endpoints };
};
