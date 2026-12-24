---
"@mark1russell7/service": patch
"@mark1russell7/kind": patch
---

The new drain rule `O31` is for a pod behind a VIP that BGP announces, with the traffic policy `Local`. The hold of `fail readiness` must cover the readiness probe and the endpoint propagation, because the route goes only after the pod does not serve. The rule is not in `DRAIN_RULES`: give it to `lint()` for such a service. The BGP lab of kind has a new optional `hold` in `DrainPlan` and `holdMs` in `BgpRecord`. A failed request of `BgpRecord` has the time of its connect and of its answer, thus a lost packet and a dead path are apart.
