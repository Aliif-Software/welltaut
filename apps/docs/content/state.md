# Saving and restoring

Decide what you want to reopen. A service usually needs the invoice data. A user resuming a draft also needs the row keys, ordering and document metadata.

| Task                       | Format                                    | What the receiver needs                      |
| -------------------------- | ----------------------------------------- | -------------------------------------------- |
| Send a new order           | Structured inputs                         | Matching schema and application identifiers  |
| Display a calculated order | Structured data including computed fields | The output shape                             |
| Continue editing a draft   | V2 snapshot                               | Matching declarations, functions and plugins |

## Send business data

```ts example
import { WtEngine, importStructuredData, toStructuredData } from '@welltaut/core';

const schema = {
  'order.qty': {},
  'order.total': { rule: 'order.qty * 5' },
};
const original = new WtEngine();
const reopened = new WtEngine();
try {
  original.compile(schema);
  importStructuredData(original, { order: { qty: 3 } }, { mode: 'replace' });
  const inputs = toStructuredData(original, { includeComputed: false });
  console.log(JSON.stringify(inputs));
  const draft = original.exportState();

  reopened.compile(schema);
  reopened.importState(draft);
  console.log(reopened.explain('order.total').value);
} finally {
  original.destroy();
  reopened.destroy();
}
```

```python example
import json
from welltaut import WtEngine

schema = {
    "order.qty": {},
    "order.total": {"rule": "order.qty * 5"},
}
with WtEngine() as engine:
    engine.compile(schema)
    engine.import_structured_data({"order": {"qty": 3}}, mode="replace")
    assert engine.export_structured_data() == {"order": {"qty": 3, "total": 15}}
    inputs = engine.export_structured_data(include_computed=False)
    print(json.dumps(inputs))
    draft = engine.export_state()

with WtEngine() as reopened:
    reopened.compile(schema)
    reopened.import_state(draft)
    print(reopened.view.get_value("order.total"))
```

```cs example
using WellTaut;

var schema = new Dictionary<string, object>
{
    ["order.qty"] = new { },
    ["order.total"] = new { rule = "order.qty * 5" }
};
using var original = new WtEngine();
original.Compile(schema);
original.ImportStructuredData(new { order = new { qty = 3 } }, "replace");
var inputs = original.ExportStructuredData(includeComputed: false);
Console.WriteLine(inputs.GetRawText());
var draft = original.ExportState();

using var reopened = new WtEngine();
reopened.Compile(schema);
reopened.ImportState(draft);
Console.WriteLine(reopened.View.GetValue("order.total").GetDouble());
```

```c example
#include "welltaut_extensions.h"
#include <stdio.h>

static bool success(wt_json *reply) {
    if (!reply) return false;
    wt_json_release(reply);
    return true;
}

int main(void) {
    wt_engine *original = wt_engine_create();
    wt_engine *reopened = wt_engine_create();
    wt_json *schema = NULL, *data = NULL, *options = NULL;
    wt_json *inputs = NULL, *draft = NULL, *total = NULL;
    bool ok = original && reopened &&
        wt_json_parse("{\"order.qty\":{},"
                      "\"order.total\":{\"rule\":\"order.qty * 5\"}}", &schema) &&
        wt_json_parse("{\"order\":{\"qty\":3}}", &data) &&
        wt_json_parse("{\"includeComputed\":false}", &options) &&
        success(wt_engine_compile(original, schema, NULL)) &&
        success(wt_engine_import_structured(original, data, "replace", false));
    if (ok) {
        inputs = wt_engine_export_structured(original, options);
        draft = wt_engine_export(original);
    }
    if (inputs && draft && success(wt_engine_compile(reopened, schema, NULL))
        && success(wt_engine_import(reopened, draft)))
        total = wt_view_value(wt_engine_view(reopened), "order.total");
    double value;
    ok = wt_json_get_number(total, &value);
    if (ok) {
        puts(wt_json_text(inputs));
        printf("%g\n", value);
    }
    wt_json_release(total);
    wt_json_release(draft);
    wt_json_release(inputs);
    wt_json_release(options);
    wt_json_release(data);
    wt_json_release(schema);
    wt_engine_destroy(original);
    wt_engine_destroy(reopened);
    return ok ? 0 : 1;
}
```

The exported inputs contain only `{"order":{"qty":3}}`. Reopening the snapshot restores the calculated total of 15.

Use `patch` for a partial update. Omitted fields keep their current values. A supplied array replaces that collection, even in a patch. Use a row command to edit one item while keeping its identity.

Use `replace` for a whole document. Decide explicitly whether to apply defaults. Missing, null and empty containers have distinct meanings. Read the [structured import contract](../../../API.md#import-a-document) before mapping them into a database.

## Resume an editing session

1. Export the V2 snapshot. Keep the schema version alongside it.
2. Open a new engine. Install functions, validators and plugins in the host.
3. Compile the matching declarations and restore the snapshot.
4. Read the resulting fields and validate again before submission.

A snapshot carries data. It does not serialize callback code, subscriptions or an undo stack. Keep the files containing your declarations and application code with the application release.

## Change the schema

Retain the original snapshot while testing a migration. Apply rename and default steps to a copy, compile the destination schema, import the migrated result and check totals and row counts.

The `allowSchemaVersionMismatch` option relaxes a version check. It cannot infer how an old path maps to a new one. See [history and migrations](../../../API.md#enginehistory-migrations).
