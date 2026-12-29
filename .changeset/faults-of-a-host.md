---
"@mark1russell7/harness": minor
---

A topology can state faults of a host as data, each with its start and its end (`Topology.host`, `Topology.faults`): a link that is down, an address that two hosts have, a fault at a server beside the path, a bad or an empty lease, IPv6 with no route or with a false router, and a false wall clock for the processes of the client. `HOST_TOPOLOGIES` has one topology for each part of a host, `playFaults` applies the faults, and `hostProblems` checks them. A lab has `applyFault`, `liftFault`, `siblings` and `ipv6`, and a probe has `exec`. A maker of a `Lab`, a `Probe` or a `LabActs` gives the new members, and a reader of a `FaultPlace` can meet a sibling.
