---
"@mark1russell7/quantity": minor
"@mark1russell7/algebra": patch
---

The list `TYPES` of the entry `/structure` has the types of `@mark1russell7/structures/catalog`. Before, TypeScript refused it as the argument of `checkPackage`: the result of `encode` had the type `unknown`, and not a type of JSON. Each `encode` now has the type of its JSON, for example a text. The values do not change.

`INSTANT_RFC3339.encode` of `@mark1russell7/algebra` gives a `RangeError` for an instant out of the years 1 to 9999. Before, it gave `undefined`, which is not JSON.

The package `@mark1russell7/quantity` has breaking changes, in one type only. A codec of your own with the type `AmountJson` must give `{ value, unit }` with two texts from `encode`.

The law tests of the two packages now use `checkPackage` and `checkClaims` of `@mark1russell7/structures`. The local copy of the laws is not there now.
