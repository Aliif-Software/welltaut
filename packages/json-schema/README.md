# @welltaut/json-schema

WellTaut is a deterministic calculation and rules engine for forms, quotes, and APIs. Define rules, validation, and visibility once to evaluate edits incrementally, preserve exact decimal strings, and verify identical outcomes across client and server without `eval`.

This package compiles a closed record schema into WellTaut declarations and a separate
instance checker. It implements a restricted profile of
[JSON Schema Draft 2020-12](https://json-schema.org/draft/2020-12).
Use it when a form and a service share the same input contract. Its only
runtime dependency is `@welltaut/core`. This release uses `^0.3.1`,
the same range as the React and Angular adapters. Check that your app and
the compiler resolve one copy of Core. The compiler ships without a renderer
or Ajv runtime.

[API Reference](https://github.com/Aliif-Software/welltaut/blob/v0.3.1/API.md) | [Design Contract](https://github.com/Aliif-Software/welltaut/blob/v0.3.1/DESIGN.md) | [Known Limitations](https://github.com/Aliif-Software/welltaut/blob/v0.3.1/docs/LIMITATIONS.md)

## Installation

```bash
pnpm add @welltaut/json-schema @welltaut/core
```

```typescript
import { WtEngine, WtValidation, importStructuredData, toStructuredData } from '@welltaut/core';
import { compileJsonSchema } from '@welltaut/json-schema';

const result = compileJsonSchema({
  type: 'object',
  additionalProperties: false,
  properties: {
    price: { type: 'string', 'x-welltaut': { precision: { mode: 'DECIMAL' } } },
    units: { type: 'integer', minimum: 1 },
    line: { type: 'string', 'x-welltaut': { rule: 'price * units', precision: { mode: 'DECIMAL' } } },
  },
  required: ['price', 'units'],
});
if (!result.ok) throw new Error(result.issues[0]?.message);
const { check, coreSchema } = result.value;
const input = { price: '1.25', units: 3 };
if (check(input).length) throw new Error('Invalid input');
const engine = new WtEngine();
const validation = new WtValidation(engine);
engine.compile(coreSchema);
importStructuredData(engine, input, { mode: 'replace' });
const output = toStructuredData(engine);
const ready = !check(output).length && validation.getValidationStatus({}).ready;
engine.destroy();
```

The output includes `line: '3.75'`. For editable input use
`toStructuredData(engine, { includeComputed: false })`. Supplying computed
values on import is an error. Check a complete candidate before replacement,
then check the evaluated projection and committed readiness separately.
Apply a patch to an isolated candidate before checking the complete result.
Publish that candidate only after acceptance. Repeat checks after edits,
history changes and restores. Raw commands can create invalid intermediate
states. Hidden fields remain subject to JSON assertions.

## Keyword matrix

Sibling assertions all apply. Null skips type-specific checks. Every
other keyword is rejected. Empty objects must declare `properties: {}`.

| Keyword                                | Accepted form and effect                                                                                                                                                                                                                             |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `$schema`                              | Optional at the root. The only value is `https://json-schema.org/draft/2020-12/schema`.                                                                                                                                                              |
| `$defs`                                | Root map of named schemas. Check unused definitions too. Expand at each use.                                                                                                                                                                         |
| `$ref`                                 | Only `#/$defs/Name` on a nonroot node. No siblings, recursive or external references.                                                                                                                                                                |
| `type: object`                         | Required at root. Also allowed for properties, definitions and rows. Nested properties become groups and dotted paths.                                                                                                                               |
| `properties`                           | Required map. Names and definition keys match `^[A-Za-z_][A-Za-z0-9_]*$` and have at most 128 units. Exclude `__proto__`, `prototype` and `constructor`.                                                                                             |
| `required`                             | Unique declared names. Check presence in each present parent. An absent optional object skips child checks. Empty string, false, zero and permitted null count as present.                                                                           |
| `additionalProperties`                 | Explicit `false` on every object. Reject omitted, true and schema forms. Reject extra data without dropping it.                                                                                                                                      |
| `type: array`, `items`                 | Dense arrays with one typed item schema. Closed object rows become a collection. Primitive arrays stay a single field. No tuples or array items of type array.                                                                                       |
| `minItems`, `maxItems`                 | Inclusive nonnegative safe integer lengths.                                                                                                                                                                                                          |
| `uniqueItems`                          | Boolean. True only for primitives. Type-sensitive equality. Negative zero and zero compare equal.                                                                                                                                                    |
| `type: string`, `boolean`, `number`    | Strict scalar types. Standard numbers use their shortest round-trip decimal text.                                                                                                                                                                    |
| `type: integer`                        | A number with integral value, enforced at instance check time.                                                                                                                                                                                       |
| `type` union                           | Exactly one scalar and `null` in either order. No standalone null, missing type or nullable container.                                                                                                                                               |
| `enum`, `const`                        | Compatible scalar literals only. Enum is nonempty and distinct. Both constrain nullable values.                                                                                                                                                      |
| `minimum`, `maximum`                   | Inclusive numeric bounds.                                                                                                                                                                                                                            |
| `exclusiveMinimum`, `exclusiveMaximum` | Strict numeric bounds. Boolean modifiers are rejected.                                                                                                                                                                                               |
| `multipleOf`                           | Positive numeric step. Test the integer remainder at a common decimal scale.                                                                                                                                                                         |
| `minLength`, `maxLength`               | Nonnegative safe integers counting Unicode code points. No normalization.                                                                                                                                                                            |
| `pattern`                              | String search using Core's bounded matcher. ASCII atoms, positive classes and ranges, escaped ASCII, `\d`, `\w`, anchors, groups, alternation and bounded-language repeats. No wildcard dot, negation, complement classes, non-ASCII atoms or flags. |
| `format`                               | Only `email` on a string. Annotation without assertion.                                                                                                                                                                                              |
| `title`, `description`                 | String annotations on typed schemas.                                                                                                                                                                                                                 |
| `default`                              | Bounded JSON annotation. No automatic assignment or requirement to satisfy the schema. Disallowed on calculated fields. Keys also exclude `__proto__`, `prototype` and `constructor`.                                                                |
| `readOnly`                             | Boolean annotation. An ordinary input remains writable. False conflicts with a calculation.                                                                                                                                                          |
| `x-welltaut`                           | Closed object on scalar properties only. Definitions inherit the placement of their use. No extensions on array items.                                                                                                                               |

Unsupported forms include boolean schemas, `$id`, anchors, dynamic references,
vocabularies, `prefixItems`, `contains`, unevaluated keywords, dependencies,
`propertyNames`, `patternProperties`, combinators, conditionals, content
keywords, other formats and unknown extensions. Rejecting open objects
prevents silent loss of extra members. Reference siblings could introduce
constraints that this profile cannot preserve.

## WellTaut extensions

| Member        | Contract                                                                                                                                                                                                                           |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `precision`   | String fields only. Require `mode: 'DECIMAL'`. Optional `integer` boolean, `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum` and positive `multipleOf` as canonical decimal strings. Use default Core Decimal settings. |
| `rule`        | Nonblank Core expression for a calculation. No required membership, default or explicit `readOnly: false`.                                                                                                                         |
| `visibility`  | A nonblank boolean expression in `rule` and explicit `onHide` of `omit`, `preserve` or `reset`. No omit for required properties. Reset needs a nullable input without a calculation.                                               |
| `validations` | Array of nonblank `rule` and `message` pairs with optional `severity` of `warning` or `error`. Use built-in synchronous validators or resolved boolean expressions.                                                                |
| `ui`          | String `label`, `hint` and `placeholder` annotations only.                                                                                                                                                                         |

Decimal fields carry canonical strings. Standard values must be finite,
with safe integral values, up to 64 coefficient digits and scale 36.
Intermediate arithmetic is limited to 128 digits. A decoder may have
already rounded a numeric token. Use canonical strings for exact authored
Decimal values. String assertions run before Decimal checks. Non-canonical
or non-numeric `enum` and `const` strings on Decimal fields still compile
and are rejected during instance checks.

Check expressions in unused definitions too. The compiler checks each
disconnected object template with its own sibling scope and access to
root fields. These checks share the same expansion and expression budgets.
Only declarations and annotations reached from the document root appear
in the result.

## Diagnostics and limits

`compileJsonSchema(schema)` has no options. Success returns `ok: true`
and a frozen `value` containing `coreSchema`, `annotations` keyed by source
pointer and `check(data)`. The checker runs JSON assertions and Decimal
checks only. It returns a frozen empty array on success. Compilation
failure returns `ok: false` with `issues`. Both operations stop at the first
issue. No partial result, lossy mode or reverse translation is provided.
Keep the original schema to retain assertions and the reference graph.

Each issue carries `code`, `keyword`, `schemaPointer` and a static `message`.
Instance errors include `instancePointer`. A reference uses the target
location and an outermost-first `refTrace` of use-site pointers. Pointers
escape tilde and slash. Missing keywords point at the containing schema.

| Category   | Codes                                                                                       |
| ---------- | ------------------------------------------------------------------------------------------- |
| Structure  | `schema`, `dialect`, `keyword`, `placement`, `type`, `path`, `openObject`                   |
| References | `ref`, `refSibling`, `refCycle`                                                             |
| Profile    | `limit`, `pattern`, `precision`, `extension`, `conflict`, `expression`                      |
| Assertions | `required`, `additional`, `enum`, `const`, `bound`, `multiple`, `length`, `items`, `unique` |

| Resource       | Inclusive limit                                                                                                                                          |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Source         | 4,096 schemas, 65,536 JSON nodes and 1,048,576 UTF-16 units across keys and strings                                                                      |
| Depth          | JSON 64 and schema nesting 32, root zero. At most 16 reference edges per chain.                                                                          |
| Expansion      | 1,024 definitions, 16,384 reference expansions, 16,384 expanded occurrences and 16,384 emitted fields                                                    |
| Output         | 4,194,304 UTF-16 units across expanded paths, expressions and annotations. Each expression at most 2,048 units.                                          |
| Lists          | 256 enum members, 32 validations per field, 10,000 items per instance array                                                                              |
| JSON instances | 1,000,000 nodes, 16,777,216 UTF-16 units in keys and strings, 256 per key and 4,096 per concrete path. Core row limits also apply.                       |
| Patterns       | Core limits per pattern. At most 1,024 calls and 16,777,216 reserved work units per check. Reserve `min(1,048,576, (length + 1) * 6,657)` before search. |

Use decoded JSON trees. A shared schema fragment is copied and charged
at each occurrence. Instance containers must be distinct, as for Core
import. Both boundaries reject cycles, malformed Unicode, exotic
prototypes, symbols, holes and accessors. Descriptor
checks avoid running ordinary getters. JavaScript Proxy traps can run
during reflection. Reject duplicate keys before decoding when necessary.
No literal is spliced into executable expressions. Treat explicit extension
expressions as application logic and review them before use.
