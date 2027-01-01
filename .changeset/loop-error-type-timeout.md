---
"@mark1russell7/service": patch
---

The metrics `loop.failures` and `loop.round.duration` of a worker loop have the `error.type` `timeout` for a round past its `unit_processing_time`. Before, they had `DOMException`, and the span of the same round had `timeout` already. PATCH: a bug fix, and the service contract has the value `timeout`.
