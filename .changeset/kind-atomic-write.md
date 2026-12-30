---
"@mark1russell7/kind": patch
---

The cache of the tools writes a file with `@mark1russell7/files/atomic`. Two labs that get the same tool at one time do not write the same temporary file. PATCH: the public API does not change.
