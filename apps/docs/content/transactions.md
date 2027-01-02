# Edits and previews

A customer is comparing two quantities. Show the higher price without changing the order, then commit only the quantity they choose.

## Preview an edit

This program proposes three units while the saved quantity is still two.

```ts example
import { CommandType, EngineHistory, PrecisionMode, WtEngine } from '@welltaut/core';

const order = new WtEngine();
const history = new EngineHistory(order);
try {
  order.compile({
    price: { value: '12.49', precision: PrecisionMode.Decimal },
    qty: { value: 2 },
    total: { rule: 'price * qty' },
  });
  history.attach();
  const edits = [{ type: CommandType.SetValue, path: 'qty', payload: 3 } as const];
  const proposed = order.withPreview(edits, (view) => view.explain('total').value);
  console.log(proposed);
  console.log(order.explain('total').value);

  console.log(order.execute(edits).changes.total);
  history.undo();
  console.log(order.explain('total').value);
} finally {
  history.detach();
  order.destroy();
}
```

```python example
from welltaut import WtEngine, set_value

with WtEngine() as order:
    order.compile({
        "price": {"value": "12.49", "precision": "DECIMAL"},
        "qty": {"value": 2},
        "total": {"rule": "price * qty"},
    })
    edits = [set_value("qty", 3)]
    proposed = order.with_preview(edits, lambda view, change: view.get_value("total"))
    print(proposed)
    print(order.view.get_value("total"))

    change = order.execute(edits)
    print(change.changes["total"])
    print(order.undo().changes["total"])
```

```cs example
using WellTaut;

using var order = new WtEngine();
order.Compile(new
{
    price = new { value = "12.49", precision = "DECIMAL" },
    qty = new { value = 2 },
    total = new { rule = "price * qty" }
});
var edits = new[] { EngineCommand.SetValue("qty", 3) };
var proposed = order.WithPreview(edits,
    (view, change) => view.GetValue("total").GetString());
Console.WriteLine(proposed);
Console.WriteLine(order.View.GetValue("total").GetString());

order.Execute(edits);
Console.WriteLine(order.View.GetValue("total").GetString());
order.Undo();
Console.WriteLine(order.View.GetValue("total").GetString());
```

```c example
#include "welltaut_extensions.h"
#include <stdio.h>

static bool print_total(const wt_view *view) {
    wt_json *value = wt_view_value(view, "total");
    const char *text = wt_json_get_string(value, NULL);
    bool ok = text && puts(text) >= 0;
    wt_json_release(value);
    return ok;
}

static bool preview(void *user, const wt_view *view, wt_json *change) {
    (void)user;
    (void)change;
    return print_total(view);
}

int main(void) {
    wt_engine *order = wt_engine_create();
    if (!order) return 1;
    const wt_view *view = wt_engine_view(order);
    wt_json *schema = NULL, *edits = NULL, *compiled = NULL;
    wt_json *change = NULL, *undo = NULL;
    bool ok = wt_json_parse(
        "{\"price\":{\"value\":\"12.49\",\"precision\":\"DECIMAL\"},"
        "\"qty\":{\"value\":2},\"total\":{\"rule\":\"price * qty\"}}",
        &schema) &&
        wt_json_parse("[{\"path\":\"qty\",\"value\":3}]", &edits);
    if (ok) compiled = wt_engine_compile(order, schema, NULL);
    if (compiled && wt_engine_with_preview(order, edits, preview, NULL)
        && print_total(view))
        change = wt_engine_execute(order, edits);
    if (change && print_total(view)) undo = wt_engine_undo(order);
    ok = undo && print_total(view);
    wt_json_release(undo);
    wt_json_release(change);
    wt_json_release(compiled);
    wt_json_release(edits);
    wt_json_release(schema);
    wt_engine_destroy(order);
    return ok ? 0 : 1;
}
```

The four lines show the preview (`37.47`), the unchanged document (`24.98`), the committed edit (`37.47`) and the result of undo (`24.98`).

The projection must finish synchronously. Return the value you need. Keeping a reference to the temporary view after the callback returns makes later reads invalid. Use [the matching call for your language](./api.md#edit-and-preview).

## Commit together

When changing both price and quantity, put both commands in one batch. A subscriber sees the final result. Sending two independent edits also exposes the intermediate total and can create two history entries.

If the second command tries to overwrite a computed field, the engine rejects the batch and discards the first change. A field error during evaluation can remain on a committed document. Inspect the change set and the [validation status](./validation.md) before saving.

For TypeScript, use `execute(commands)` when you already have the complete list. Use `batch()` when later commands depend on staged reads. The JavaScript binding sends each callback write to Blood for immediate validation. Blood can prepare independent numeric changes together. A callback batch reports them in declaration order. An immediate `execute()` preserves command order for independent writes. Repeated writes and shared formulas use the transaction journal so formulas see the combined values. The [command measurements](../../../docs/BLOOD-BENCHMARKS.md#commands) time the callback form.

## State transitions

Suppose `count` starts at 0, `next` computes `count + 1`, and `can` computes `count < 2`. The plan `{"updates":{"count":"next"},"condition":"can"}` copies the current value of `next` to `count`. Preview shows 1 and leaves the stored value at 0. Repeating up to five times commits twice and stops at 2.

Each entry in `updates` maps an input destination to a source path. All reads happen before writes, so a step can swap two inputs. Only Booleans and numeric 0 or 1, including exact decimals, are valid guards. Omit the guard for an unconditional step. A false guard skips the step. Missing values and invalid guards fail.

The engine checks the staged destinations and any additional paths named in `validate`. A failed check discards that step. Earlier steps remain committed. Use deterministic callbacks because preview and execution can invoke them separately. See the [method table](./api.md#state-transitions) for each language.

## Observe the result

Subscribe once, keep the returned subscription and release it with the document. A listener sees a published change. A listener failure cannot undo that publication. The Blood binding keeps the same notification order for compact edits. A listener added during a notification starts with the next delivery. Use [derived commands](./extensions.md#derive-a-second-edit) for writes that must succeed together.

## Handle a lost reply

A transport failure can occur after the engine accepted an edit. Repeating an append could add a second row. Close the affected session and recover from a known checkpoint. A regular rejection with an error code can be corrected in the current session.
