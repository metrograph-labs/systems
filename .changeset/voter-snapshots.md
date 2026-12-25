---
"@mark1russell7/service": patch
---

The log of an elected arbiter can stay short. With the option `compactAfter` of the entry `/elected`, each voter puts a snapshot in the place of its old events. The snapshot keeps the events that still have an effect, each at its own position, and a voter that is far behind gets it from the writer. `VoterDisk` has the optional method `compact`, `AuthorityLog` has the optional method `base`, and the entry `/authority` has `liveEvents`. Update each host first, and set the option after that: an earlier version does not read the new message. The disk of the entry `/elected-sqlite` gets two more tables at its next open, and an earlier version does not open that file again.
