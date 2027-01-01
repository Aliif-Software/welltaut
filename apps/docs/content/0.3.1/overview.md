# Overview

A deterministic rule and expression engine for schema-driven forms.

## What WellTaut is

WellTaut describes a form as data: field paths map to values, rules, validations, visibility conditions, and collections. The engine compiles that description into a dependency graph and recalculates affected fields in a single transaction whenever something changes.

Business logic lives in the schema instead of being duplicated across components. The Angular and React packages only bind controls to paths and display the state the engine produces.

- Deterministic evaluation: the same schema and values always produce the same result.
- Rules are sandboxed expressions evaluated against the blackboard, not arbitrary JavaScript.
- Every committed mutation returns a ChangeSet that can be logged, persisted, or replayed.
- Authoring schemas carry a version and UI metadata, so stored state can be migrated.

## How a form is built

- Author a schema: each path declares a value, rule, validations, visibility, or collection.
- Compile it: the engine validates expressions, resolves dependencies, and seeds initial values.
- Render it: the adapter binds inputs to paths and reads errors and visibility from the engine.
- Use dispatch() for one edit or batch() for several. The engine evaluates affected calculations when read or at commit.
- Persist it: exportState() and importState() round-trip values, row keys, and schema version.

```ts
import { CommandOrigin, CommandType, WtEngine } from '@welltaut/core';

const engine = new WtEngine();

engine.compile({
  price: { value: 100 },
  qty: { value: 2 },
  total: { rule: 'price * qty' },
});

engine.dispatch({
  type: CommandType.SetValue,
  path: 'qty',
  payload: 3,
  origin: CommandOrigin.User,
});
engine.getBlackboard().get('total'); // { kind: 'value', value: 300 }
```

## Packages

Install the core engine and exactly one adapter for your UI framework.

- [@welltaut/core](https://www.npmjs.com/package/@welltaut/core) Engine, parser, dependency graph, BigInt precision, validation, history, and migrations.
- [welltaut](https://www.npmjs.com/package/welltaut) Unscoped convenience package re-exporting @welltaut/core.
- [@welltaut/json-schema](https://www.npmjs.com/package/@welltaut/json-schema) Closed Draft 2020-12 JSON Schema compiler and bounded complete-instance checker.
- [@welltaut/angular](https://www.npmjs.com/package/@welltaut/angular) Angular 22 Signal Forms adapter, components, services, history, and field registry.
- [@welltaut/react](https://www.npmjs.com/package/@welltaut/react) React 18 and 19 hooks, form context, history, and headless field, node, and collection primitives.

## Where to go next

- [Getting started](./getting-started.md) Install and compile your first schema.
- [Core engine](./core.md) Schema format, transactions, precision, validation, collections, and history.
- [Angular adapter](./angular.md) Signal Forms setup, history service, and components.
- [React adapter](./react.md) Hooks, context, history, and headless primitives.
- [TautQuote CPQ demo](https://tautquote.aliif.dev) End-to-end B2B quoting demo built on @welltaut/core and @welltaut/react.
