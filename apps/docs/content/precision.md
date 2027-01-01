# Decimals and rounding

Choose the rounding point with the person who owns the invoice rules. Two ways of rounding the same order can differ by a cent.

## Compare two policies

Consider two identical lines priced at 1.005. With the default decimal rounding mode, each line rounds to 1.01. Adding the raw prices first gives 2.01.

```json playground
{
  "unit": { "value": "1.005", "precision": "DECIMAL" },
  "perLine": { "rule": "ROUND(unit, 2) * 2" },
  "perOrder": { "rule": "ROUND(unit * 2, 2)" }
}
```

| Field      | Calculation          | Returned string |
| ---------- | -------------------- | --------------- |
| `perLine`  | 1.01 × 2             | `"2.02"`        |
| `perOrder` | Round 2.010 to cents | `"2.01"`        |

The default decimal policy rounds ties away from zero. Put the rule at the point where the agreement calls for rounding. For a collection, this might be on every line or once on the invoice.

## Keep exact inputs

Send `"9007199254740993.01"` as a string from the first system that knows the exact amount. An intervening conversion to a binary floating-point number can lose both cents and whole units.

Mark the input with `"precision": "DECIMAL"`. Arithmetic that depends on this price can participate in decimal evaluation. When a rule contains only numeric constants, specify decimal precision on the computed field if that is the behavior you want.

## Display a price

The engine returns canonical decimal strings. A result of `"12.5"` can be displayed as `12.50`. Preserve the original value for the next calculation. Put thousands separators, currency symbols and locale-specific decimal separators in the display layer.

For numeric comparisons in TypeScript, use `compareDecimal`. Comparing strings lexicographically puts `"10"` before `"2"`.

## Sum a decimal column

Blood can add exact coefficients directly when nonzero terms have the same normalized scale and the running total fits its bounds. For example, `"1.25"` and `"2.35"` share a scale, while `"1.20"` normalizes to `"1.2"`. Mixed scales use the general decimal evaluator. Both paths preserve exact values and the configured limits.

The [decimal benchmark](../../../docs/BLOOD-BENCHMARKS.md#decimal-collections) uses whole-number prices supplied as strings. Measure with your own prices if their scales vary.

## Handle precision limits

Large exponents, long intermediate fractions and non-terminating divisions have limits. If a calculation fails, inspect the field error. Review the [decimal arithmetic contract](../../../API.md#built-in-functions) before changing how you round.
