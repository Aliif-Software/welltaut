# Validation and visibility

A quantity of zero is a number the engine can multiply. Whether a customer may order zero units is a separate question. Put that decision in a validation rule.

## Test a candidate

The name `value` inside a validation refers to the value being tested. Check a candidate before it replaces the current input.

```ts example
import { WtEngine, WtValidation } from '@welltaut/core';

const order = new WtEngine();
const validation = new WtValidation(order);
try {
  order.compile({
    qty: {
      value: 2,
      validations: [{ rule: 'value > 0', message: 'Enter at least one unit' }],
    },
  });
  console.log(validation.validateFieldValue('qty', 0).valid);
  console.log(validation.validateField('qty').valid);
} finally {
  validation.destroy();
  order.destroy();
}
```

```python example
from welltaut import WtEngine

with WtEngine() as order:
    order.compile({
        "qty": {
            "value": 2,
            "validations": [
                {"rule": "value > 0", "message": "Enter at least one unit"}
            ],
        },
    })
    print(order.validate("qty", 0).valid)
    print(order.validate("qty").valid)
```

```cs example
using WellTaut;

using var order = new WtEngine();
order.Compile(new
{
    qty = new
    {
        value = 2,
        validations = new[] {
            new { rule = "value > 0", message = "Enter at least one unit" }
        }
    }
});
Console.WriteLine(order.Validate("qty", 0).Valid);
Console.WriteLine(order.Validate("qty").Valid);
```

```c example
#include "welltaut_extensions.h"
#include <stdio.h>

static bool print_valid(wt_json *result) {
    wt_json *value;
    bool valid;
    bool ok = result && wt_json_member(result, "valid", &value) &&
              wt_json_get_boolean(value, &valid);
    if (ok) puts(valid ? "true" : "false");
    wt_json_release(result);
    return ok;
}

int main(void) {
    wt_engine *order = wt_engine_create();
    if (!order) return 1;
    wt_json *schema = NULL, *compiled = NULL;
    wt_json *candidate = wt_json_new_number(0);
    if (wt_json_parse(
        "{\"qty\":{\"value\":2,\"validations\":[{\"rule\":\"value > 0\","
        "\"message\":\"Enter at least one unit\"}]}}", &schema))
        compiled = wt_engine_compile(order, schema, NULL);
    bool ok = compiled && candidate &&
              print_valid(wt_engine_validate_value(order, "qty", candidate)) &&
              print_valid(wt_engine_validate(order, "qty"));
    wt_json_release(compiled);
    wt_json_release(candidate);
    wt_json_release(schema);
    wt_engine_destroy(order);
    return ok ? 0 : 1;
}
```

The first check returns false for zero. The second returns true because the stored quantity is still two.

A valid candidate does not commit an edit. To accept it, issue the corresponding set command. When other fields depend on the change, [preview the whole batch](./transactions.md).

## Require a value

Use `required` for presence and `requiredTrue` for a checkbox that must be checked. Zero and false pass `required`. An empty string fails it. If whitespace alone is invalid, use a trimmed length check as well.

Rules run independently. To avoid two messages for an empty value, guard the second check with `value == null || value == ''`. See [validation rule forms](../../../API.md#validation-rule-forms).

## Hide a field

```json playground
{
  "ship": { "value": false },
  "address": {
    "value": "",
    "visibility": { "rule": "ship == true", "onHide": "preserve" },
    "validations": [{ "rule": "required", "message": "Enter an address" }]
  }
}
```

With `ship` false, the address is hidden and validation skips it. Set `ship` to true and the empty address fails the required check. Hiding the field again preserves the input. Decide separately which fields to send to a service.

## Wait for a remote check

Use a named validator for a synchronous predicate. For an availability check, register an asynchronous callback on the field path. Keep I/O in the host. A hidden field starts no request.

An older reply can arrive after the user edits the field. In Python and .NET, first check `accepted` or `Accepted`. A rejected result is stale. In C, return the exact ticket from that callback. TypeScript applications can query `getValidationStatus` for pending work.

At submission, distinguish pending checks, invalid fields and calculation errors. See the examples for [Python](../../../bindings/python/README.md#run-asynchronous-checks), [.NET](../../../bindings/dotnet/README.md#async-validators), [C](../../../bindings/c/README.md#schedule-remote-work) and [TypeScript](../../../API.md#asyncvalidationservice).
