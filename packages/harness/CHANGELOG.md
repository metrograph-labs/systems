# @mark1russell7/harness

## 0.17.5

### Patch Changes

- 29bf910: The harness finds the end of file at each place that waits for it. A program that reads a last message can close before the FIN of its peer. The judge of an observer and the wait of a run now find that end too, as the judge of a driver did.
- 29bf910: A gRPC probe has the option `replyBytes`. The call in flight then asks the gRPC server of the harness for a reply with so many bytes more, for example behind an MTU black hole. The server answers a check of the service `long:<bytes>` with them, in a field that each client skips.
- ddff476: The judge of a throttle cell reads a step that charged two batches. In the sleep of a task, another cgroup can empty the stock of the CPU, and then the next page charges one more batch. The new function `chargesOf` gives the count of the charges of a step from its events `high`. The judge compares that count with the time of the step, and a run fails when more than one half of its steps with a sleep have more than one charge. `stepBand` takes the count of the charges. PATCH: a repair and a new feature before 1.0.0.
- Updated dependencies [d54a451]
- Updated dependencies [9251d33]
  - @mark1russell7/quantity@0.9.0
  - @mark1russell7/prober@0.3.11

## 0.17.4

### Patch Changes

- 4d1cb6d: A `stall` takes `Cell.drops`: it then drops the segments in one direction only, and `Lab.heal` has an optional `direction` that removes the same rules. PATCH: a new feature before 1.0.0.
- Updated dependencies [d9feea0]
  - @mark1russell7/quantity@0.8.1

## 0.17.3

### Patch Changes

- Updated dependencies [bcaef7e]
  - @mark1russell7/quantity@0.8.0
  - @mark1russell7/prober@0.3.10

## 0.17.2

### Patch Changes

- Updated dependencies [74e05e8]
  - @mark1russell7/quantity@0.7.0
  - @mark1russell7/prober@0.3.9

## 0.17.1

### Patch Changes

- 1ac9ef0: `playFaults` starts each act at its own time from the start of the play. Each act waited its full time after the act before it, thus a play of more than one act was too long.
  
  The client of a lab with a radio forgets its last scan before it joins again. Before, a change of the radio soon after a join did not show the new use of the channel.

## 0.17.0

### Minor Changes

- c0131c5: A topology can state faults of a host as data, each with its start and its end (`Topology.host`, `Topology.faults`):
  
  - a link that is down, and an address that two hosts have
  - a fault at a server beside the path
  - a bad or an empty lease, and IPv6 with no route or with a false router
  - a false wall clock for the processes of the client
  - a virtual radio with a weak signal, a busy channel or a refused passphrase
  
  `HOST_TOPOLOGIES` has one topology for each part of a host, `playFaults` applies the faults, and `hostProblems` checks them. A lab has `applyFault`, `liftFault`, `siblings` and `ipv6`, and a probe has `exec`. A maker of a `Lab`, a `Probe` or a `LabActs` gives the new members, and a reader of a `FaultPlace` can meet a sibling.

## 0.16.48

### Patch Changes

- 9a14432: The first ping of a lab with a routed fabric waits until each leaf has its routes. Before, the ping went out while the routers started, and each cell on the fabric failed.
- Updated dependencies [c5245a3]
  - @mark1russell7/quantity@0.6.3

## 0.16.47

### Patch Changes

- 244d8f0: The lab of an etcd cell checks each history with `historyVerdict` of `@mark1russell7/rigor-chaos`, in its own process. The image of the client does not hold a checker. The history format and the verdict stay the same.

## 0.16.46

### Patch Changes

- 301a804: A lab of a merge after a partition between two sites (`openMergeLab`), with its record `harness-merge/1` and the check of the record against the law (`mergeRecordProblems`). The two peers are two programs, and `openMergePair` also starts them with no lab. `exchangeLaw` gives the time from the new connection to the merge. The control document adds a line with no copy of its branch.
- 301a804: A signal, a write and a kill find a program that changes the name of its main thread. The injector and `killOf` compared only `/proc/PID/comm`, and Node calls its main thread `node-MainThread`. Now they also compare the file name of the first argument.

## 0.16.45

### Patch Changes

- 4ce80b6: The kind tier opens each world of the harness. `openKindNetwork` opens a network of links with one pod for each node, and `runNetworkCase` does the same cases as on containerlab. A chain of `openKindTopology` can have a proxy, with its files, toxics, signals and console queries. `Lab.resources` and `Probe.resources` read the cgroup of a pod. The harness has new exports for a tier: `readerOver`, `ReaderSidecar`, `toxicArgs`, `consoleArgs`, `networkAskArgv`, `networkCertificate`, `networkSysctls`, `reachOver` and `serviceCommand`.

## 0.16.44

### Patch Changes

- f4eea70: A new fault `pulses` stops processes at planned times of a run on a schedule, and continues them. `Cell.pulses` is the plan, and `Run.pulses` has the instants of each stop. `pulsesProblems` checks a plan, and `pulsesVoid` tells why a late signal makes a run void.

## 0.16.43

### Patch Changes

- df15836: A guest that is not ready in time writes the state of its boot to its console, and the error tells if its ssh replies. The guest of Proxmox VE finds the name of its NIC, because udev changes `eth0` to `ens3`. Before this change, the guest waited for `eth0` and had no network.

## 0.16.42

### Patch Changes

- 27912fb: A text that goes into a template stays as it is, also when it has a `$`. This applies to the address of the next hop in the file of a proxy, and to the names of the pod, the node and the namespace in a step. Before, `replaceAll` read `$&` in such a text as a pattern.
  
  PATCH: a correction that changes no signature.
- Updated dependencies [481f794]
- Updated dependencies [c5150bc]
  - @mark1russell7/quantity@0.6.1

## 0.16.41

### Patch Changes

- 31f1760: The judge of a driver cell finds the end of file when the client closes its socket before the FIN of its peer comes.
  A peer such as Pgpool-II sends an error message and then its FIN, and a fast client closes in between.
  The run gave "never fired" for such an end. A close of the client with no message from the peer is still not an end of file.
- d82632a: The MongoDB client image has the driver 7.9.0 in place of 7.7.0, which has a critical advisory. The load program gives its limit to the server with `maxTimeMS` and ends its own try with a signal, because the option `timeoutMS` has no effect since the driver 7.8.0. The document `mongodb-node` cites 7.9.0, and its timers and defaults do not change. PATCH: a dependency update with no change of the public API.
- f2bc7aa: The timeline of a drill that restores a replica set takes the expected primary from the elections of the restored set.
  A restore of each disk starts a new set, and any member can win its first election.
  A client that writes to that member is correct, and a write to a different member is still a finding.
- d82632a: The dependency `testcontainers` moves from 12.2.2 to 12.2.3. That version has no `archiver`, thus the faults of `minimatch` and `glob` in its tree go. PATCH: a dependency update with no change of the public API.

## 0.16.40

### Patch Changes

- 0c087b7: `RIG_TERMS` of the entry `/layers` gives the planned operations and the other missing faults their words of the rig map: `stop`, `drain`, `failover`, `step-down`, `unreachable`, `deny`, `call-gap`, `error-reply` and `proxy-event`. Their lists were empty before. `rigTermsOf` thus gives more pairs for these faults.

## 0.16.39

### Patch Changes

- 5382d53: A topology is a graph: `networkOfTopology`, its law and its lab in the harness, and the terms of route convergence in the algebra.
- 5382d53: The VM tier tests the parts of a host in three more guests: the virtual function of a NIC, a store that two hosts share, and the failover of a host. `VM_HOST_FAULTS` names the new faults of the gate, `VmHostCase` is the type of its new cases, and `VmHost` is the record of the parts.

## 0.16.38

### Patch Changes

- bce9c87: A build source can take its Node.js packages from an install of the caller: `packages: { from, imports }`. The harness puts each package, with the packages that it needs, at `node_modules` of the build context. The lockfile of the install pins the versions, and the build record names them. A pnpm workspace needs no folder with copies of its packages.

## 0.16.37

### Patch Changes

- 6259c0b: The package uses `testcontainers` 12.2.2.

## 0.16.36

### Patch Changes

- e28ef1d: Repairs of the drills, the stops of a server and the image builds of the labs.
- e28ef1d: The harness runs the read cells of etcd and gives their history to a checker of linearizability.
- e28ef1d: The fabric tier has BFD, and the VM tier has faults of the clock and of the power.
- 250ce04: `runCell` has the option `open`, which gives another function in the place of `openLab`. `labActs` gives the acts of a lab from its places.
- 1945091: A LAN lab opens a switched site from data: hosts, guests, a VLAN for each network and the rules of a router. `openLanLab` and `runLanFault` cut a cable or lose a host, and compare the reach of the guests with the law of the site (`lanReach`).
- e28ef1d: A load cell can run with no prober.
- 250ce04: A transport for the merge of two branches of a document after a partition. `openMergePeer` holds the connection between two sites, and the document is a parameter (`BranchDocument`). `mergeLaw` gives the time from the heal to equal documents, and `logDocument` is the control that does almost no work.
- 250ce04: The path tier fails one path of an equal-cost set and leaves each route up. `runPathFault` reads the path of each flow from the hash of the kernel, and compares it with what each client saw. `hitShare` gives the share of the flows that stop.
- e28ef1d: A cell can wait for the lull of its load before the next step of a recovery.
- 250ce04: Three sites on routed links with a real delay. `openSitesLab` starts etcd, Valkey, PostgreSQL and Kafka with a replica in each site, and it fails or moves the direct route between two of them. `ackTrip` and `needsB` give the time of a write and tell if it waits. `monitorRoutes` is one function for each lab with routers.
- 5944a86: The power-off and the failed fsync of the VM tier also judge etcd and MongoDB.
- 5944a86: The VM tier applies a power-off and a step of the clock to one member of a group of etcd and of Redis, in a second guest.
- 5944a86: The VM tier pins a second kernel, and it has a guest that operates Proxmox VE and its API.
- 250ce04: A VIP that BGP announces. `openBgpLab` joins the workers of a kind cluster to a router of FRRouting, and MetalLB or kube-vip announces the VIP. `drainOf` gives the order of the route withdraw and the drain of a pod: which connections fail and which ones break. `installMetallb` takes other objects than those of L2 mode. The harness exports `EQUAL_COST_SYSCTLS`, `containerlabVersion`, `host` and `monitorRoutes`.
- e28ef1d: The entry `/shares` is a lab of memory shares: a host gives a pool to children over messages that a fault plan drops, doubles, delays or reorders. The client `mongodb-load` sends an open-loop load to MongoDB, and `loadOf` gives the result of each window of the schedule. The Java images take their jars from a cache folder.
- Updated dependencies [250ce04]
- Updated dependencies [250ce04]
- Updated dependencies [250ce04]
  - @mark1russell7/prober@0.3.8
  - @mark1russell7/quantity@0.6.0
