# Comparison with Alternatives

Last reviewed against WellTaut `0.3.0`, December 2026.

WellTaut evaluates rules for named fields and collections. A schema can define calculations,
collection totals, visibility and validation. When a field changes, the engine re-evaluates
affected rules. Core runs in browsers, Node.js and edge workers without runtime dependencies.

For the two WellTaut implementations, see the [Blood and TypeScript benchmarks](BLOOD-BENCHMARKS.md).
They use the same workloads and include the cost of calling WebAssembly from JavaScript.

## Calculation and decision engines

| Tool                                       | Model                                                                                                                                                         | When it fits                                                                        |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `@welltaut/core`                           | Named fields, ordered collections and rules stored in `WtSchema`. Incremental evaluation, nested batch savepoints and previews.                               | A form or service has interdependent calculations, visibility rules and validation. |
| TypeScript + Zod or Valibot + `decimal.js` | Rules in application code. The application manages dependencies, state and rounding. Zod can export representable validation schemas as JSON Schema.          | Rules are maintained in code using standard TypeScript tooling.                     |
| GoRules ZEN                                | Compiled JDM decision graphs and tables evaluated against supplied inputs. Decision traces report node results.                                               | The same decision tables need to run in services written in different languages.    |
| HyperFormula 4                             | Spreadsheet cells and ranges, dependency-based recalculation and cell precedent and dependent queries. Batching and undo/redo depend on the license features. | The application needs ranges such as `A1:D50` and Excel-style functions.            |
| `json-logic-js`                            | JSON rule trees evaluated against supplied data. Built-in arithmetic uses JavaScript numbers.                                                                 | The application needs small rules or predicates it can store as JSON.               |

ZEN uses a Rust core with native SDKs. Arbitrary precision is a feature of its Rust crates.
The Node.js and Python bindings enable it. See [ZEN Engine](https://github.com/gorules/zen).

HyperFormula 4 uses a commercial license. Version 3.5.0 was the last GPLv3 release and
no longer receives updates. See the
[HyperFormula migration guide](https://handsontable.com/docs/hyperformula/guide/migration-from-3.x-to-4.0.html)
and [v4 API](https://handsontable.com/docs/hyperformula/api/classes/hyperformula.html).

See [Zod JSON Schema conversion](https://zod.dev/json-schema) and
[JSON Logic operations](https://jsonlogic.com/operations.html).

## Form libraries

| Tool                              | What it provides                                                                                                                                                                                          |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Angular Signal Forms              | Signal-based form models, reactive field state and schema functions for validation. Stable in Angular 22.                                                                                                 |
| `@welltaut/angular`               | Uses Angular Signal Forms for the form layer and requires `@angular/forms` `^22.0.0` as a peer dependency. Core supplies calculations, visibility and validation rules that can also run outside Angular. |
| React Hook Form and TanStack Form | React form state, field validation and submission. TanStack Form supports linked field validation and subscriptions.                                                                                      |
| `@welltaut/react`                 | Hooks and components for rendering fields and collections backed by the Core engine. Form context exposes validation status and focus requests.                                                           |

See [Angular 22 Signal Forms](https://angular.dev/guide/forms/signals/comparison),
[the WellTaut Angular adapter](../packages/angular/README.md),
[React Hook Form](https://react-hook-form.com/),
[TanStack Form linked fields](https://tanstack.com/form/latest/docs/framework/react/guides/linked-fields)
and [the WellTaut React adapter](../packages/react/README.md).

## JSON Schema

| Tool                    | What it does                                                                                                                                             |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@welltaut/json-schema` | Compiles a closed subset of Draft 2020-12 into Core declarations and a separate instance checker. It rejects unsupported keywords and ships without Ajv. |
| Ajv                     | General-purpose JSON Schema validation. Use the Draft 2020-12 entry point to validate schemas from that draft.                                           |

Use WellTaut's compiler when the same supported schema should describe a form and check its
input and output documents. Use Ajv when the application needs JSON Schema validation beyond
the compiler's subset. See the [WellTaut keyword matrix](../packages/json-schema/README.md#keyword-matrix)
and [Ajv's draft support](https://ajv.js.org/json-schema.html#draft-2020-12-breaking).

## Policy languages

| Tool          | When it fits                                                                                                                                                     |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CEL           | Embed typed predicates in a host application. The language defines signed and unsigned 64-bit integers and IEEE-754 doubles.                                     |
| OPA with Rego | Evaluate policy decisions such as authorization or admission checks against input and policy data. The Go evaluator uses big integer and floating-point helpers. |

See the [CEL language definition](https://github.com/cel-expr/cel-spec/blob/master/doc/langdef.md)
and [OPA numeric helpers](https://pkg.go.dev/github.com/open-policy-agent/opa/v1/topdown/builtins).
For asynchronous workflows with actors and state machines, see [XState](https://stately.ai/docs/xstate).

## What WellTaut 0.3.0 provides

| Feature                        | Behavior                                                                                                                                                                                        |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ordered collections            | `CommandType.MoveItem` changes presentation order. Row keys and numeric field paths stay fixed.                                                                                                 |
| V2 snapshots                   | `exportState()` records row keys, presentation order and container presence. Core 0.3 reads V1 and V2.                                                                                          |
| Structured JSON                | `importStructuredData()` and `toStructuredData()` exchange nested domain data. Use a V2 snapshot when you need to preserve row identities and order.                                            |
| Scoped validation              | Query readiness for a field, object, collection or row. A scope limits reporting, and an aggregate can still read all contributing rows.                                                        |
| Focus management               | React and Angular adapters can request focus on a registered editable field. Some evaluation and visibility issues include `causePaths` that identify editable inputs.                          |
| Preview and decimal arithmetic | `engine.withPreview()` exposes staged values. `validation.withPreview()` adds scoped synchronous validation. Decimal mode uses bounded arithmetic, configurable rounding and canonical strings. |

See the [0.3 migration guide](./MIGRATION-0.3.md) and [API reference](../API.md).

## Caveats

- [WellTaut 0.2.0](./changelog/0.2.0.md) was released on December 17, 2026.
  A 0.2 client rejects V2 snapshots. Upgrade readers before writing V2 and keep
  a V1 backup for older clients. See [snapshot compatibility](./MIGRATION-0.3.md#m3-persist-both-wire-versions-safely).
- A structured import replaces each supplied collection and gives its rows new keys.
  Keep external IDs in the domain data. See [structured data limits](./LIMITATIONS.md#structured-data).
- Preview views are available only during the synchronous callback. Async checks remain unverified,
  and application callbacks are responsible for their own external effects.
  See [preview limits](./LIMITATIONS.md#scoped-validation).
- Decimal bounds and rounding apply at conversion and expression boundaries. Reproducible runs
  require the same schema, initial state and commands, along with a fixed clock and time zone,
  a deterministic ID generator and deterministic custom functions. See the [API reference](../API.md).
- Aggregate rules can still scan every contributing row. Group bulk writes when you can defer
  reading the total until commit. The published runtime benchmarks measure WellTaut workloads
  and provide no head-to-head performance comparison with these alternatives.
  See [bulk collection benchmarks](./BENCHMARKS.md#9-bulk-collection-operations).

See [known limitations](./LIMITATIONS.md) for schema, numeric, runtime and adapter limits.
