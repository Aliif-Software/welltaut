# JSON Schema

If an API already accepts a closed JSON Schema record, compile it to field declarations. Keep the instance checker for the constraints that a field rule cannot express.

## Install the compiler

Install the package alongside the matching TypeScript Core. These paths point into the extracted SDK.

```sh
npm install /path/to/sdk/npm/welltaut-core-0.0.2.tgz /path/to/sdk/npm/welltaut-json-schema-0.0.2.tgz
```

## Validate both boundaries

```ts
import { WtEngine, importStructuredData, toStructuredData } from '@welltaut/core';
import { compileJsonSchema } from '@welltaut/json-schema';

const result = compileJsonSchema({
  type: 'object',
  additionalProperties: false,
  required: ['price', 'qty'],
  properties: {
    price: { type: 'string', 'x-welltaut': { precision: { mode: 'DECIMAL' } } },
    qty: { type: 'integer', minimum: 1 },
    total: {
      type: 'string',
      'x-welltaut': { rule: 'price * qty', precision: { mode: 'DECIMAL' } },
    },
  },
});
if (!result.ok) throw new Error(result.issues[0]?.message);
const { coreSchema, check } = result.value;
const input = { price: '12.49', qty: 2 };
if (check(input).length) throw new Error('Invalid invoice input');

const engine = new WtEngine();
try {
  engine.compile(coreSchema);
  importStructuredData(engine, input, { mode: 'replace' });
  const output = toStructuredData(engine);
  if (check(output).length) throw new Error('Invalid invoice output');
  console.log(output.total);
} finally {
  engine.destroy();
}
```

The program prints `24.98`. The input omits `total` because the engine owns it. The output includes it. When sending an order back for another edit, export with `includeComputed: false`.

## Understand the subset

Check the [keyword matrix](../../../packages/json-schema/README.md#keyword-matrix) before adopting a schema. Unsupported schema constructs produce compilation issues. Invalid documents produce instance issues. Use the instance path to point to an input and the schema path to locate the constraint.
