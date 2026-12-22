---
"@mark1russell7/service": patch
---

The entry `/removal` takes a service from its callers only when its inside report and its outside checks both see the failure. The entry `/canary` compares a new version with its baseline, and gives `ok`, `failed` or `indeterminate`. The entry `/otel` gives the metrics, the log entries and the span of the two.
