---
"@mark1russell7/harness": patch
---

Three sites on routed links with a real delay. `openSitesLab` starts etcd, Valkey, PostgreSQL and Kafka with a replica in each site, and it fails or moves the direct route between two of them. `ackTrip` and `needsB` give the time of a write and tell if it waits. `monitorRoutes` is one function for each lab with routers.
