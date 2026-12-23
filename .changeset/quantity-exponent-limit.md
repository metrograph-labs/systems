---
"@mark1russell7/quantity": patch
---

A short unit text with a large exponent, for example `km^1000000000`, is no unit now. Before, it stopped the process for seconds. Then
`tryParseUnit`, `convertible` and the schemas threw a `RangeError`. The exponents of a unit add to 99 at most, each without its sign. For a
larger sum, `parseUnit` throws a `UnitError`, `tryParseUnit` gives `undefined`, and a schema refuses the text.
