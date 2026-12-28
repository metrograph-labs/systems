---
"@mark1russell7/quantity": patch
---

`quantity(0.02, "1")` gives an amount in the unit `ratio`, and `convert` gives 2 % for it. OpenTelemetry and UCUM write `1` for a ratio with no
unit. Before, `quantity` refused this spelling with a `UnitError`. Each other alias stays an error, and the schemas still accept only `ratio`. The
level is PATCH: before 1.0.0, a backward-compatible feature raises PATCH.
