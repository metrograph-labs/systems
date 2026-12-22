# @mark1russell7/quantity

## 0.6.0

### Minor Changes

- 250ce04: `scale` refuses a factor that is not finite with a `UnitError`. Before, it gave the `RangeError` of the rational numbers.

### Patch Changes

- 250ce04: Each field of a result has a doc comment. A tool that reads the types can show this text. The values and the types do not
  change.
