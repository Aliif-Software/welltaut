# Collections

An invoice line has an identity, a field path and a place on the screen. They can change independently. Sorting the list is a good way to see the difference.

## Move a row

```ts example
import { WtEngine } from '@welltaut/core';

const order = new WtEngine();
try {
  order.compile({
    items: {
      collection: {
        itemSchema: {
          qty: {},
          price: {},
          line: { rule: 'qty * price' },
        },
      },
    },
    total: { rule: 'SUM(items[*].line)' },
  });
  order.appendItem('items', { qty: 2, price: 5 });
  order.appendItem('items', { qty: 1, price: 20 });
  const [first, second] = order.getCollectionRows('items');
  order.moveItemByKey('items', second.key, 0);
  console.log(order.getPresentationRows('items')[0].index);
  console.log(order.explain('total').value);
  order.removeItemByKey('items', first.key);
  console.log(order.explain('total').value);
} finally {
  order.destroy();
}
```

```python example
from welltaut import WtEngine, append_item, move_item, remove_item

with WtEngine() as order:
    order.compile({
        "items": {"collection": {"itemSchema": {
            "qty": {},
            "price": {},
            "line": {"rule": "qty * price"},
        }}},
        "total": {"rule": "SUM(items[*].line)"},
    })
    order.execute([
        append_item("items", {"qty": 2, "price": 5}),
        append_item("items", {"qty": 1, "price": 20}),
    ])
    first, second = order.view.get_collection_rows("items")
    order.dispatch(move_item("items", second.key, 0))

    display = order.view.get_presentation_rows("items")
    print(display[0].index)
    assert order.view.get_value("items[0].line") == 10
    print(order.view.get_value("total"))

    order.dispatch(remove_item("items", first.key))
    print(order.view.get_value("total"))
```

```cs example
using WellTaut;

using var order = new WtEngine();
var fields = new { qty = new { }, price = new { }, line = new { rule = "qty * price" } };
order.Compile(new
{
    items = new { collection = new { itemSchema = fields } },
    total = new { rule = "SUM(items[*].line)" }
});
order.Execute([
    EngineCommand.AppendItem("items", new { qty = 2, price = 5 }),
    EngineCommand.AppendItem("items", new { qty = 1, price = 20 })
]);
var rows = order.View.GetCollectionRows("items");
order.Dispatch(EngineCommand.MoveItem("items", rows[1].Key, 0));
Console.WriteLine(order.View.GetPresentationRows("items")[0].Index);
Console.WriteLine(order.View.GetValue("total").GetDouble());
order.Dispatch(EngineCommand.RemoveItem("items", rows[0].Key));
Console.WriteLine(order.View.GetValue("total").GetDouble());
```

```c example
#include "welltaut_extensions.h"
#include <stdio.h>

static bool dispatch(wt_engine *order, wt_json *command) {
    if (!command) return false;
    wt_json *result = wt_engine_dispatch(order, command);
    wt_json_release(command);
    if (!result) return false;
    wt_json_release(result);
    return true;
}

static wt_json *field(wt_json *rows, const char *order, size_t index, const char *name) {
    wt_json *list, *entry, *value;
    if (wt_json_member(rows, order, &list) && wt_json_item(list, index, &entry)
        && wt_json_member(entry, name, &value)) return value;
    return NULL;
}

static bool print_total(const wt_view *view) {
    wt_json *total = wt_view_value(view, "total");
    double value;
    bool ok = wt_json_get_number(total, &value);
    if (ok) printf("%g\n", value);
    wt_json_release(total);
    return ok;
}

int main(void) {
    wt_engine *order = wt_engine_create();
    if (!order) return 1;
    const wt_view *view = wt_engine_view(order);
    wt_json *schema = NULL, *initial = NULL, *a = NULL, *b = NULL;
    wt_json *rows = NULL, *moved = NULL;
    if (wt_json_parse(
        "{\"items\":{\"collection\":{\"itemSchema\":{\"qty\":{},\"price\":{},"
        "\"line\":{\"rule\":\"qty * price\"}}}},"
        "\"total\":{\"rule\":\"SUM(items[*].line)\"}}", &schema))
        initial = wt_engine_compile(order, schema, NULL);
    if (initial && wt_json_parse("{\"qty\":2,\"price\":5}", &a) &&
        wt_json_parse("{\"qty\":1,\"price\":20}", &b) &&
        dispatch(order, wt_command_append("items", a)) &&
        dispatch(order, wt_command_append("items", b)))
        rows = wt_view_rows(view, "items");

    // Both keys are borrowed from rows. Keep it until the last command.
    const char *first = wt_json_get_string(field(rows, "numeric", 0, "key"), NULL);
    const char *second = wt_json_get_string(field(rows, "numeric", 1, "key"), NULL);
    if (second && dispatch(order, wt_command_move("items", second, 0)))
        moved = wt_view_rows(view, "items");
    double index;
    bool ok = wt_json_get_number(field(moved, "presentation", 0, "index"), &index);
    if (ok) printf("%g\n", index);
    ok = ok && first && print_total(view) &&
         dispatch(order, wt_command_remove_key("items", first)) && print_total(view);
    wt_json_release(moved);
    wt_json_release(rows);
    wt_json_release(b);
    wt_json_release(a);
    wt_json_release(initial);
    wt_json_release(schema);
    wt_engine_destroy(order);
    return ok ? 0 : 1;
}
```

The first displayed row has slot 1. The total remains 30 after the move. Removing the original first row by key reduces the total to 20.

## Pick the correct identifier

After the move, the second line is at the top. Its numeric index is still `1`.

| You need to                               | Use                            | Reason                               |
| ----------------------------------------- | ------------------------------ | ------------------------------------ |
| Reuse an input control across renders     | Row key                        | The identity survives moves.         |
| Build the path `items[1].price`           | Numeric index                  | Field paths refer to slots.          |
| Number the lines on a printed invoice     | Position in presentation order | The buyer sees this order.           |
| Delete a row after a delayed confirmation | Row key                        | A removed slot may have been reused. |

Retain a business identifier such as `lineId` in the row when synchronizing with another system. A structured JSON export omits engine row keys.

## Update a shared total

Editing one quantity recalculates that line and the invoice total. `SUM(items[*].line)` still visits the column in numeric index order. Blood can add numeric values as it reads them, saving a temporary array. When rows have the same fields in the same order, it checks the expected cell first. A missing or extra field triggers a regular lookup.

For a bulk price change, send the edits together and read the total after commit. Reading the subtotal after every write can trigger a scan each time. See the [collection measurements](../../../docs/BLOOD-BENCHMARKS.md#standard-collections) for edits, appends and removals.

When a batch appends a parent and its children, you can call `explain()` on the new subtotal before appending the next parent. Blood can evaluate a single local formula such as `SUM(lines[*].price)` from that parent’s staged inputs. The read includes the latest child and leaves the batch open. See the [nested collection measurements](../../../docs/BLOOD-BENCHMARKS.md#formulas-removals-and-imports).

## Calculate by position

A move leaves `$index` and wildcard iteration in numeric order. For a discount that applies to the first displayed line, enable `positionBindings` at compilation and reference `$position`. Positions start at zero.

A reorder can leave every calculated value unchanged. Watch the collection order in addition to value changes. See [ordering a collection](../../../API.md#ordering-a-collection) for nested lists, deleted slots and order notifications.
