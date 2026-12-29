---
"@mark1russell7/harness": patch
---

The first ping of a lab with a routed fabric waits until each leaf has its routes. Before, the ping went out while the routers started, and each cell on the fabric failed.
