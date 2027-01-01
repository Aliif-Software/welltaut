# Your first calculation

WellTaut calculates fields from rules. In this invoice, `total` depends on `price` and `qty`. Change the quantity to see which value updates.

```invoice

```

## Run the invoice

Choose a language and [install its package from the 0.0.1 SDK preview](./getting-started.md). Each program starts with two units, then changes the quantity to three.

```programs

```

## Expected output

```text
24.98
37.47
```

The first line is the value at compilation. The second comes from changing one input. The rule stays on the document, so the application never needs to assign the total.

## What the rule reads

| Field   | Declaration                     | Result after the edit |
| ------- | ------------------------------- | --------------------- |
| `price` | Decimal input, supplied as text | `"12.49"`             |
| `qty`   | Numeric input                   | `3`                   |
| `total` | Computed from `price * qty`     | `"37.47"`             |

Decimal results come back as strings. Keep them as strings through JSON and [choose where to round](./precision.md) when a price includes a fraction of a cent.

## Where to go next

- [Preview a proposed quantity](./transactions.md) without changing the saved invoice.
- [Validate an order](./validation.md) before the customer submits it.
- [Add several lines](./collections.md) and keep row identities when the user sorts them.
- [Find the API for a task](./api.md) in the four language bindings.
