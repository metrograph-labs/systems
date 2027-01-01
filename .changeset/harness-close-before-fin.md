---
"@mark1russell7/harness": patch
---

The harness finds the end of file at each place that waits for it. A program that reads a last message can close before the FIN of its peer. The judge of an observer and the wait of a run now find that end too, as the judge of a driver did.
