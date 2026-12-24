---
"@mark1russell7/service": patch
---

The new entry `/authority-sqlite` keeps the log of an arbiter in a file of `@mark1russell7/sqlite`, which is an optional peer. `sqliteAuthorityLog(db)` gives the log that `openAuthority` takes. The check of the epoch is in the write transaction, thus two processes on one file keep one writer in each epoch. A log with a prune or a redaction gives an `AuthorityLogError`.
