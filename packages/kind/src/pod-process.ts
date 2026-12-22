/** A node exec starts a command on a node of the cluster, and gives its standard output. */
export type NodeExec = (argv: readonly string[]) => Promise<string>;

/** A pod container names one container of a pod. */
export interface PodContainer {
  readonly namespace: string;
  readonly pod: string;
  readonly container: string;
}

/** This function gives the id of the one running container with a name in a pod, from `crictl` on its node. */
export const containerOn = async (exec: NodeExec, { namespace, pod, container }: PodContainer): Promise<string> => {
  const labels = ["--label", `io.kubernetes.pod.namespace=${namespace}`, "--label", `io.kubernetes.pod.name=${pod}`];
  const found = await exec(["crictl", "ps", "-q", "--state", "running", ...labels, "--name", `^${container}$`]);
  const ids = found.split(/\s+/).filter((id) => id !== "");
  if (ids.length !== 1) throw new Error(`${namespace}/${pod}/${container} has ${ids.length} running containers, not 1`);
  return ids[0]!;
};

/** This function gives the PID of a container on its node, from `crictl`. */
export const pidOn = async (exec: NodeExec, id: string): Promise<number> => {
  const info = JSON.parse(await exec(["crictl", "inspect", id])) as { info?: { pid?: number } };
  const pid = info.info?.pid;
  if (pid === undefined || !(pid > 1)) throw new Error(`crictl gives no PID for the container ${id}`);
  return pid;
};

/** This function gives the inode of the network namespace of a process of a node. */
export const netnsOn = async (exec: NodeExec, pid: number): Promise<number> => {
  const link = (await exec(["readlink", `/proc/${pid}/ns/net`])).trim();
  const inode = /^net:\[(\d+)\]$/.exec(link)?.[1];
  if (inode === undefined) throw new Error(`not a network namespace: ${link}`);
  return Number(inode);
};
