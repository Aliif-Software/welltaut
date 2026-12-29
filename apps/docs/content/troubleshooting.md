# Troubleshooting

Start with the operation that failed. A declaration error, a rejected command and a field error leave the document in different states.

## The schema will not compile

| Code                           | First check                                                                                        |
| ------------------------------ | -------------------------------------------------------------------------------------------------- |
| `COMPILE_UNDEFINED_IDENTIFIER` | Compare each name in the rule with the declared field paths. Check the scope of a collection item. |
| `COMPILE_CYCLE_DETECTED`       | Follow the dependency chain until it returns to the same field. Choose which value is the input.   |
| `COMPILE_INVALID_SYNTAX`       | Check the indicated rule, then the visibility and validation expressions on the same field.        |
| `COMPILE_INVALID_METADATA`     | Check field keys, collection templates and metadata patches.                                       |

Reproduce the problem with the smallest set of declarations that still references the failing field. The linter can check an edited schema while a working document stays open.

## An edit was rejected

`WT_READONLY_COMPUTED_FIELD` means the command targets a field with a rule. To change `total`, set `price` or `qty` instead. For a structured import, send the result of exporting inputs only.

`WT_INVALID_COMMAND` can indicate a stale row key. Refresh the presentation rows and check whether the original key is still present. A new row may already occupy the same numeric slot.

## A field has no value

Read the field's cell or explanation. A convenience getter can hide important distinctions.

| Observation                      | Meaning                            | Action                                          |
| -------------------------------- | ---------------------------------- | ----------------------------------------------- |
| `exists` is false                | The path is unknown.               | Check spelling and the current row list.        |
| Present with null                | The field stores an explicit null. | Decide whether null is a business value.        |
| Present without a value or error | The field is unset.                | Supply an input or reset to a declared default. |
| Present with an error            | Its rule failed.                   | Inspect the diagnostic and its dependencies.    |

A missing path can report visible because it has no hiding rule. Visibility alone cannot establish presence. See [point reads](./api.md#read-fields).

## The total is wrong

Check decimal inputs before conversion. If a JSON parser first read a large amount as a floating-point number, a later string conversion cannot recover the original digits. Compare [rounding at each line with rounding the total](./precision.md#compare-two-policies).

For `EVAL_DIVISION_BY_ZERO`, guard the denominator with [a lazy branch](./expressions.md#guard-a-division). For `EVAL_TYPE_MISMATCH`, inspect the types of the inputs. A numeric-looking string remains text unless it is declared or converted as a decimal.

## The runtime will not load

- For .NET, compare the process architecture to the `runtimes` in the SDK manifest. A system with an arm64 CPU can run an x64 process. Check the asset used by that process.
- For Python, check `python -m pip show welltaut wasmtime` using the same interpreter that runs the application.
- For C, check the dynamic loader path and the matching `welltaut.native`. The extension source also needs json-c headers and its library.
- For WebAssembly, confirm whether the host allows dynamic compilation or requires the [static worker entry](./webassembly.md#static-worker-imports).

## The request timed out

A missing response cannot tell you whether a command committed. Avoid automatically resubmitting an append. Reopen the last known state, reconcile the affected row by its application ID and submit only the missing change.

For a protocol rejection, capture the code, path and smallest failing input before reporting it. The [error reference](../../../API.md#error-codes) lists the public identifiers.
