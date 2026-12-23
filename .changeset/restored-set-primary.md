---
"@mark1russell7/harness": patch
---

The timeline of a drill that restores a replica set takes the expected primary from the elections of the restored set.
A restore of each disk starts a new set, and any member can win its first election.
A client that writes to that member is correct, and a write to a different member is still a finding.
