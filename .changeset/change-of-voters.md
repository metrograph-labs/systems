---
"@mark1russell7/service": patch
---

An elected arbiter can change its voters while it operates. `changeVoters` of the entry `/elected` adds one voter or removes one, and a new host opens with the option `joins`. The voter has the option `votersOf` and the methods `voters`, `votersProblem` and `teach`. The state of an arbiter has the field `voters`, and the log has the event `voters`.
