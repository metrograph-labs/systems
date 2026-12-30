---
"@mark1russell7/quantity": minor
---

Each sum of amounts is right, or it is a clear refusal.

- **Breaking: an absolute temperature is a point.** `add`, `sum` and `scale` throw a `UnitError` for the sum of two amounts in `degC` or `degF`, and for a multiple of one. Before, 20 °C + 20 °C was 40 °C, and in kelvins it was 586.3 K. A point and a difference in `K` give a point, in each order. Before, 20 °C + 10 K was -243.15 °C. `sub` of two points gives a difference in `K`, and a difference less a point is a `UnitError`. A `sum` with one point gives the unit of the point, and differences alone do not give a point. `mean` stays the same.
- `formatOnScale` converts an amount with its sign. Before, -5 °C on a step of `degF` was `-41 °F`, and it is `23 °F`. A compound of two or more units with an absolute temperature is a `UnitError`.
- The new option `convertsTo` of `unitSchema`, `quantitySchema` and `extentSchema` names the unit that each accepted amount converts to. The new function `hasValueIn` tells if `valueIn` gives a number, and it does not throw.

MINOR: before 1.0.0, a refusal of a sum that passed before is a breaking change.
