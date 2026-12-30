---
"@mark1russell7/quantity": minor
---

Each sum and each text of an amount is right, or it is a clear refusal.

- **Breaking: an absolute temperature is a point.** `add`, `sum` and `scale` throw a `UnitError` for the sum of two amounts in `degC` or `degF`, and for a multiple of one. Before, 20 °C + 20 °C was 40 °C, and in kelvins it was 586.3 K. A point and a difference in `K` give a point, in each order. Before, 20 °C + 10 K was -243.15 °C. `sub` of two points gives a difference in `K`, and a difference less a point is a `UnitError`. A `sum` with one point gives the unit of the point, and differences alone do not give a point. `mean` of points is a point as before, and `mean` of a point and an amount in `K` is a `UnitError`.
- `formatOnScale` converts an amount with its sign. Before, -5 °C on a step of `degF` was `-41 °F`, and it is `23 °F`. A compound of two or more units with an absolute temperature is a `UnitError`.
- The new option `convertsTo` of `unitSchema`, `quantitySchema` and `extentSchema` names the unit that each accepted amount converts to. The new function `hasValueIn` tells if `valueIn` gives a number, and it does not throw.

- `format` takes the singular or the plural from the shown number. Before, 1.001 days was `1 days`, and it is `1 day`.
- The new option `significant` of `format` gives a small number the decimal places that it needs. Money below the smallest coin shows 2 significant digits when the call has no option. Before, 0.000003 USD for each token was `$0/token`, and it is `$0.000003/token`.
- **Breaking: a limit for the count of decimal places.** `round`, `format` and `formatOnScale` throw a `RangeError` for a count that is not a whole number from 0 to 100. The significant digits are from 1 to 100. Before, a count of 100,000,000 stopped the process for 13 seconds, and `round` accepted a count below 0.
- The error for a sum, a product or a quotient of levels names the function `mean`. Before, it named a function that does not exist.

MINOR: before 1.0.0, a refusal of a call that passed before is a breaking change.
