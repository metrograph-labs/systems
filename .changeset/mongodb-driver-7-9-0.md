---
"@mark1russell7/harness": patch
"@mark1russell7/machines": patch
---

The MongoDB client image has the driver 7.9.0 in place of 7.7.0, which has a critical advisory. The load program gives its limit to the server with `maxTimeMS` and ends its own try with a signal, because the option `timeoutMS` has no effect since the driver 7.8.0. The document `mongodb-node` cites 7.9.0, and its timers and defaults do not change. PATCH: a dependency update with no change of the public API.
