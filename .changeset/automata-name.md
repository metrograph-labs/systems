---
"@mark1russell7/kind": patch
"@mark1russell7/machines": patch
"@mark1russell7/service": patch
---

The package of state machines has the new name `@mark1russell7/automata`, and these packages import it by that name. The lab image unpacks the package by its new name, and a tarball that is not there stops the build of the image.

PATCH: a new name of a dependency that changes no export and no behavior.
