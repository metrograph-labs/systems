---
"@mark1russell7/kind": patch
"@mark1russell7/harness": patch
---

A VIP that BGP announces. `openBgpLab` joins the workers of a kind cluster to a router of FRRouting, and MetalLB or kube-vip announces the VIP. `drainOf` gives the order of the route withdraw and the drain of a pod: which connections fail and which ones break. `installMetallb` takes other objects than those of L2 mode. The harness exports `EQUAL_COST_SYSCTLS`, `containerlabVersion`, `host` and `monitorRoutes`.
