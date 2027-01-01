---
"@mark1russell7/service": patch
---

The metrics `loop.failures` and `loop.round.duration` of a worker loop have the `error.type` `timeout` for a round past its `unit_processing_time`. Before, they had `DOMException`, and the span of the same round had `timeout` already. A call in the work that passes its own timeout is not such a round. Its error gives the name of its class, in the metrics and now also in the span. PATCH: a bug fix, and the service contract has the value `timeout`.
