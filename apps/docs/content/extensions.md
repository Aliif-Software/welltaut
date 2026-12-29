# Functions and plugins

Use the smallest extension that expresses the requirement. A calculation can often stay in the schema. When the result depends on application code, choose the hook that runs at the right time.

| Requirement                              | Hook                 | Result                               |
| ---------------------------------------- | -------------------- | ------------------------------------ |
| Use a domain calculation inside a rule   | Synchronous function | A value or a field diagnostic        |
| Check an application-specific identifier | Named validator      | A boolean                            |
| Check inventory with a service           | Async validator      | A result for the current candidate   |
| Write a fee when the quantity changes    | Plugin derivation    | Extra commands in the same edit      |
| Update a view after commit               | Subscription         | Notification of the published change |

## Register a function

This invoice sells pairs. `PAIRS` converts an order quantity to units before pricing.

```ts example
import { WtEngine } from '@welltaut/core';

const order = new WtEngine();
try {
  order.registerFunction('PAIRS', { kind: 'exact', count: 1 }, ([n]) => {
    if (typeof n !== 'number') throw new TypeError('Expected a pair count');
    return n * 2;
  });
  order.compile({
    qty: { value: 3 },
    units: { rule: 'PAIRS(qty)' },
    total: { rule: 'units * 5' },
  });
  console.log(order.explain('total').value);
} finally {
  order.destroy();
}
```

```python example
from welltaut import WtEngine

with WtEngine() as order:
    order.register_function("PAIRS", 1, lambda count: count * 2)
    order.compile({
        "qty": {"value": 3},
        "units": {"rule": "PAIRS(qty)"},
        "total": {"rule": "units * 5"},
    })
    print(order.view.get_value("total"))
```

```cs example
using WellTaut;

using var order = new WtEngine();
order.RegisterFunction("PAIRS", HostFunction.Exact(1,
    values => FunctionAnswer.Value(2 * values[0].GetDouble())));
order.Compile(new
{
    qty = new { value = 3 },
    units = new { rule = "PAIRS(qty)" },
    total = new { rule = "units * 5" }
});
Console.WriteLine(order.View.GetValue("total").GetDouble());
```

```c example
#include "welltaut_extensions.h"
#include <stdio.h>

static wt_answer pairs(void *user, wt_json *args) {
    (void)user;
    wt_json *count;
    double n;
    if (!wt_json_item(args, 0, &count) || !wt_json_get_number(count, &n))
        return (wt_answer){ .kind = WT_ABORT };
    wt_json *units = wt_json_new_number(2 * n);
    if (!units) return (wt_answer){ .kind = WT_ABORT };
    return (wt_answer){ .kind = WT_VALUE, .value = units };
}

int main(void) {
    wt_engine *order = wt_engine_create();
    if (!order) return 1;
    wt_json *schema = NULL, *reply = NULL, *total = NULL;
    if (wt_engine_register_function(order, "PAIRS", 1, 1, pairs, NULL) &&
        wt_json_parse("{\"qty\":{\"value\":3},\"units\":{\"rule\":\"PAIRS(qty)\"},"
                      "\"total\":{\"rule\":\"units * 5\"}}", &schema))
        reply = wt_engine_compile(order, schema, NULL);
    if (reply) total = wt_view_value(wt_engine_view(order), "total");
    double value;
    bool ok = wt_json_get_number(total, &value);
    if (ok) printf("%g\n", value);
    wt_json_release(total);
    wt_json_release(reply);
    wt_json_release(schema);
    wt_engine_destroy(order);
    return ok ? 0 : 1;
}
```

The total is 30. Three pairs contain six units at five each.

Register functions before the first successful compile. The registration requires exactly one evaluated argument. Keep the function synchronous. Use an async validator for work that needs to wait.

## Derive a second edit

Suppose a quantity change also writes a fee. A plugin sees the tentative line amount through a read-only view and returns another command. If the fee command is rejected, the quantity change rolls back too.

Derived commands run depth first. Bound the trigger to a path such as `qty` so that writing `fee` cannot trigger the same rule indefinitely. A batch allows 10 levels and 256 extra commands. Avoid side effects during derivation because previews run it too.

## Follow one transaction

The SDK pricing example starts at 4. It previews 23, commits 19 and rejects a later attempt to write the calculated total. The subscriber sees the committed 19 once. The preview and failed write leave no notification.

See [Python](../../../bindings/python/README.md#write-an-extension), [.NET](../../../bindings/dotnet/README.md#register-an-extension), [C](../../../bindings/c/README.md#attach-callbacks) and the [TypeScript plugin contract](../../../API.md#wtplugin) for registration and disposal. Install the callbacks on every new engine, including after loading a saved draft.
