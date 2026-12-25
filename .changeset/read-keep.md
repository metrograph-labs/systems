---
"@mark1russell7/service": patch
---

New entry `/read-keep`: `readKeep` shares one read between the calls with the same key, and keeps a good answer for a short time. `readKeepTelemetry` of the entry `/otel` gives its span, its duration and the count of its calls. PATCH: a new feature before 1.0.0.
