---
"@mark1russell7/service": patch
---

The host entry has four new options. `keepsChildren` of a service spec keeps the children of the program at a stop (`KillMode=process`). `on: "failure"` of a restart policy starts the program again only after a failure (`Restart=on-failure`). `writeDiscovery` with `{ private: true }` writes a file that only the user of the host can read. `cleanStop` asks an instance to stop before the host stops it by force.
