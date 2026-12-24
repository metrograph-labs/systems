---
"@mark1russell7/service": patch
---

The new entry `/elected-sqlite` keeps the disk of a voter in a file of `@mark1russell7/sqlite`, which is an optional peer. `createVoterDisk` makes the first disk of a host, and `openVoterDisk` opens it at each later start. A lost file, a file of another process and a second program with the same voter give a `VoterDiskError`. A voter now changes its term and its vote only after its disk has them, thus a failed write sends no answer.
