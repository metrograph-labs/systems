---
"@mark1russell7/kind": patch
---

A cell operates on k3s as it does on kind: `runKindCells` has the option `distribution`, and `createK3sCluster` makes the cluster from the same scenario. The nodes are containers of the node image of kind with a pinned k3s binary. `distributionProblems` gives the reasons why a cell cannot operate on k3s. `distributionPairs` and `distributionReading` compare the results of one cell on the two.
