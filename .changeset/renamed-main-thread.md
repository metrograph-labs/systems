---
"@mark1russell7/harness": patch
---

A signal, a write and a kill find a program that changes the name of its main thread. The injector and `killOf` compared only `/proc/PID/comm`, and Node calls its main thread `node-MainThread`. Now they also compare the file name of the first argument.
