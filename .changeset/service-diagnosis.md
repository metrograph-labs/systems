---
"@mark1russell7/service": patch
---

The new entry `./diagnosis` is a port for the cause of a failure and its action. `diagnosis(port, options)` shares one diagnosis for each key, applies the floors and holds the budget of the probes. `diagnosed(runner, source)` gives the new options `onFailure` and `onRecovery` of `loop()`. A loop takes `retry`, `back-off`, `wait-network` and `stop`. The last two move a lane to the new state `parked`, always up to a bound. One loop of probes for each key ends a wait on the network. The new start option `diagnosis` puts the causes in the health report. `portCases` gives the conformance cases of a port, and `diagnosisTelemetry()` of `./otel` gives the metrics and the span.
