# @mark1russell7/kind

## 0.15.15

### Patch Changes

- 29bf910: The judge compares the lifetime of each leaf certificate of a run with the TTL of its cell and the backdate of istiod (`CA_BACKDATE`), and a run with another lifetime fails. A pod deletion behind a paused program of rules (`freeze-process` in T07) also runs in the dataplane `cilium`. The lab then pauses the agent of Cilium on one node, because that cluster has no kube-proxy.
- Updated dependencies [d54a451]
- Updated dependencies [29bf910]
- Updated dependencies [29bf910]
- Updated dependencies [ddff476]
- Updated dependencies [d54a451]
- Updated dependencies [9251d33]
  - @mark1russell7/quantity@0.9.0
  - @mark1russell7/service@0.15.13
  - @mark1russell7/harness@0.17.5

## 0.15.14

### Patch Changes

- 2680202: The lab image installs `@mark1russell7/rigor-statistics` 0.2.51 in place of 0.2.11, because `@mark1russell7/algebra` now needs 0.2.46 or later. PATCH: no change of the public API.
- Updated dependencies [d9feea0]
- Updated dependencies [4d1cb6d]
  - @mark1russell7/quantity@0.8.1
  - @mark1russell7/harness@0.17.4

## 0.15.13

### Patch Changes

- Updated dependencies [bcaef7e]
  - @mark1russell7/quantity@0.8.0
  - @mark1russell7/harness@0.17.3
  - @mark1russell7/service@0.15.12

## 0.15.12

### Patch Changes

- Updated dependencies [74e05e8]
  - @mark1russell7/quantity@0.7.0
  - @mark1russell7/harness@0.17.2
  - @mark1russell7/service@0.15.11

## 0.15.11

### Patch Changes

- 1ac9ef0: The lab of a VIP over BGP deletes the conntrack flows of an earlier run before each run. Before, a new connection from a source port of such a flow went to a pod that was gone, thus the record had lost connections with no cause in the drain. The lab then needs 10 new connections in a row through each path of the policy. A record has the check, the growth of the counters of each hop, and the packets of each failed connection. A long response with no end is in the record too, with the message `open`. A run is an error when the client has no line for a long response. The counters of a place have a mark for a source with no answer, and for a reader of the packets that ended.
- Updated dependencies [1ac9ef0]
- Updated dependencies [4438667]
  - @mark1russell7/harness@0.17.1
  - @mark1russell7/service@0.15.10

## 0.15.10

### Patch Changes

- c0131c5: The kind tier refuses a topology with host parts or host faults (`Topology.host`, `Topology.faults`), and its probe has `exec`.
- Updated dependencies [c0131c5]
  - @mark1russell7/harness@0.17.0

## 0.15.9

### Patch Changes

- c5245a3: The cache of the tools writes a file with `@mark1russell7/files/atomic`. Two labs that get the same tool at one time do not write the same temporary file. PATCH: the public API does not change.
- Updated dependencies [9a14432]
- Updated dependencies [c5245a3]
- Updated dependencies [c5245a3]
  - @mark1russell7/harness@0.16.48
  - @mark1russell7/quantity@0.6.3
  - @mark1russell7/service@0.15.9

## 0.15.8

### Patch Changes

- 4ce80b6: The kind tier opens each world of the harness. `openKindNetwork` opens a network of links with one pod for each node, and `runNetworkCase` does the same cases as on containerlab. A chain of `openKindTopology` can have a proxy, with its files, toxics, signals and console queries. `Lab.resources` and `Probe.resources` read the cgroup of a pod. The harness has new exports for a tier: `readerOver`, `ReaderSidecar`, `toxicArgs`, `consoleArgs`, `networkAskArgv`, `networkCertificate`, `networkSysctls`, `reachOver` and `serviceCommand`.
- Updated dependencies [4ce80b6]
- Updated dependencies [4ce80b6]
  - @mark1russell7/harness@0.16.45
  - @mark1russell7/service@0.15.5

## 0.15.7

### Patch Changes

- df15836: The new drain rule `O31` is for a pod behind a VIP that BGP announces, with the traffic policy `Local`. The hold of `fail readiness` must cover the readiness probe and the endpoint propagation, because the route goes only after the pod does not serve. The rule is not in `DRAIN_RULES`: give it to `lint()` for such a service. The BGP lab of kind has a new optional `hold` in `DrainPlan` and `holdMs` in `BgpRecord`. A failed request of `BgpRecord` has the time of its connect and of its answer, thus a lost packet and a dead path are apart.
- Updated dependencies [df15836]
- Updated dependencies [df15836]
- Updated dependencies [df15836]
- Updated dependencies [df15836]
- Updated dependencies [df15836]
  - @mark1russell7/service@0.15.3
  - @mark1russell7/harness@0.16.43

## 0.15.6

### Patch Changes

- 27912fb: A text that goes into a template stays as it is, also when it has a `$`. This applies to the address of the next hop in the file of a proxy, and to the names of the pod, the node and the namespace in a step. Before, `replaceAll` read `$&` in such a text as a pattern.
  
  PATCH: a correction that changes no signature.
- Updated dependencies [6e8f32e]
- Updated dependencies [27912fb]
- Updated dependencies [481f794]
- Updated dependencies [c5150bc]
  - @mark1russell7/service@0.15.2
  - @mark1russell7/harness@0.16.42
  - @mark1russell7/quantity@0.6.1

## 0.15.5

### Patch Changes

- d82632a: The dependency `testcontainers` moves from 12.2.2 to 12.2.3. That version has no `archiver`, thus the faults of `minimatch` and `glob` in its tree go. PATCH: a dependency update with no change of the public API.
- Updated dependencies [31f1760]
- Updated dependencies [d82632a]
- Updated dependencies [f2bc7aa]
- Updated dependencies [d82632a]
  - @mark1russell7/harness@0.16.41

## 0.15.4

### Patch Changes

- Updated dependencies [5382d53]
- Updated dependencies [5382d53]
- Updated dependencies [5382d53]
- Updated dependencies [5382d53]
  - @mark1russell7/service@0.15.0
  - @mark1russell7/harness@0.16.39

## 0.15.3

### Patch Changes

- 6259c0b: The package uses `testcontainers` 12.2.2.
- Updated dependencies [6259c0b]
  - @mark1russell7/harness@0.16.37

## 0.15.2

### Patch Changes

- 250ce04: A VIP that BGP announces. `openBgpLab` joins the workers of a kind cluster to a router of FRRouting, and MetalLB or kube-vip announces the VIP. `drainOf` gives the order of the route withdraw and the drain of a pod: which connections fail and which ones break. `installMetallb` takes other objects than those of L2 mode. The harness exports `EQUAL_COST_SYSCTLS`, `containerlabVersion`, `host` and `monitorRoutes`.
- e28ef1d: Each cell has a bound in each environment (`cellBound`), and the record of a stop names its phase.
- 250ce04: A cell operates on k3s as it does on kind: `runKindCells` has the option `distribution`, and `createK3sCluster` makes the cluster from the same scenario. The nodes are containers of the node image of kind with a pinned k3s binary. `distributionProblems` gives the reasons why a cell cannot operate on k3s. `distributionPairs` and `distributionReading` compare the results of one cell on the two.
- 250ce04: `RunOptions.onPhase` receives each phase record of a cell, and the last record of a cell with no stop is `ended`.
- 250ce04: `openKindTopology` opens the lab of the harness in a kind cluster, with the client, the routers and the target as pods.
- Updated dependencies [e28ef1d]
- Updated dependencies [e28ef1d]
- Updated dependencies [e28ef1d]
- Updated dependencies [250ce04]
- Updated dependencies [1945091]
- Updated dependencies [e28ef1d]
- Updated dependencies [250ce04]
- Updated dependencies [250ce04]
- Updated dependencies [e28ef1d]
- Updated dependencies [250ce04]
- Updated dependencies [5944a86]
- Updated dependencies [5944a86]
- Updated dependencies [5944a86]
- Updated dependencies [250ce04]
- Updated dependencies [e28ef1d]
- Updated dependencies [250ce04]
- Updated dependencies [e28ef1d]
- Updated dependencies [a7fa5fe]
- Updated dependencies [e28ef1d]
- Updated dependencies [f789645]
- Updated dependencies [250ce04]
- Updated dependencies [f789645]
- Updated dependencies [f789645]
- Updated dependencies [e28ef1d]
- Updated dependencies [e28ef1d]
- Updated dependencies [250ce04]
- Updated dependencies [e28ef1d]
- Updated dependencies [e28ef1d]
- Updated dependencies [e28ef1d]
- Updated dependencies [250ce04]
- Updated dependencies [250ce04]
  - @mark1russell7/harness@0.16.36
  - @mark1russell7/quantity@0.6.0
  - @mark1russell7/service@0.14.0
