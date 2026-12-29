---
"@mark1russell7/service": patch
---

New entry `/day-log`: `DayLog` keeps the records of a program in a folder, with one file of JSON lines for each UTC day. It deletes the files that are older than its count of days, and `read` gives the records of a span of time. PATCH: a new feature before 1.0.0.
