# Writing rules

Use a rule when a field can be derived from other fields. A rule evaluates to a value. It never assigns to another field.

## Read fields

`price * qty` reads two paths. A field such as `shipping.rate` uses a dot in its path. In a collection item, a local reference like `price` reads the price of that item.

| Expression                  | What it computes                                              |
| --------------------------- | ------------------------------------------------------------- |
| `price * qty`               | The line amount                                               |
| `SUM(items[*].line)`        | The sum of the line amounts                                   |
| `ROUND(subtotal * rate, 2)` | Tax rounded to two decimal places                             |
| `COALESCE(note, '')`        | A fallback for a null note                                    |
| `LEN(TRIM(code)) >= 3`      | Whether the trimmed code has at least three UTF-16 code units |

Declare the paths a rule reads. A null input has a declaration. A misspelled path has none. `COALESCE` cannot repair an unknown identifier.

## Guard a division

Check the denominator in a lazy branch. With `qty` equal to zero, the engine returns null and skips the division.

```json playground
{
  "amount": { "value": 36 },
  "qty": { "value": 0 },
  "average": { "rule": "IF(qty > 0, amount / qty, null)" }
}
```

Set `qty` to `3` and `average` becomes `12`. The condition must produce a boolean. `IF(qty, amount / qty, null)` fails for a numeric quantity.

## Match a code

Use `MATCH(code, '^[A-Z]{2}[0-9]{4}$')` for a code such as `FT1024`. Without anchors, `MATCH` also finds a matching substring. Patterns use a bounded language. Review the [supported syntax](../../../API.md#bounded-patterns) before importing patterns from another engine.

## Read the date

If a saved quote needs to produce the same result tomorrow, make its effective date an input. `TODAY()` reads the configured clock during evaluation. Passing midnight alone does not trigger recalculation. For direct requests that need the current day, supply the ISO date in `today`.

## Diagnose a rule

Inspect the field's dependencies and error before changing its inputs. Use [the explanation calls](./api.md#read-fields) for graph details. See [built-in functions](../../../API.md#built-in-functions) for arities and exact behavior.
