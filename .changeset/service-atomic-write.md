---
"@mark1russell7/service": patch
---

The host replaces a file with `@mark1russell7/files/atomic`. On Windows, a rename fails while another process reads the target, and the host now tries it again for 2 seconds. Before this change, the first refusal stopped a start. A file that exists keeps its mode, and the data is on the disk before the rename. PATCH: the public API does not change.
