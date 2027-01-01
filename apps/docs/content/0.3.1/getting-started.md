# Getting started

Install the packages and compile your first schema.

## Requirements

- Core, welltaut, @welltaut/json-schema, and React support Node.js ^22.12.0, ^24.15.0 or ^26.0.0. Angular requires at least 22.22.3 on the Node 22 line.
- Use Node.js 24 or 26 and pnpm 11 for the workspace. npm and yarn work for consuming the published packages.
- Angular 22 (^22.0.0) for the Angular adapter, React 18 or 19 (^18.0.0 || ^19.0.0) for the React adapter.

## Install the core

Install Core and the companion packages you use from the same release.

```sh
# pnpm
pnpm add @welltaut/core

# npm
npm install @welltaut/core

# yarn
yarn add @welltaut/core
```

## Add an adapter

Pick the adapter that matches your UI framework. Each adapter page starts with its own install command and a complete setup example.

- [Angular adapter](./angular.md) Signal Forms services, history, wt-form, wt-node, and collections.
- [React adapter](./react.md) WtForm, WtField, WtCollection, WtNode, and hooks.

## Define a schema

A plain core schema is a map of paths to field definitions. Values seed the blackboard, rules derive other paths, and validations attach messages.

```ts
const schema = {
  price: { value: 100 },
  qty: { value: 2 },
  total: { rule: 'price * qty' },
  note: {
    value: '',
    validations: [{ rule: 'required', message: 'Add a note' }],
  },
};
```

## Compile and mutate

compile() resolves dependencies and evaluates the initial state. Use dispatch() for one change or batch() to group several changes into one ChangeSet.

```ts
import { CommandOrigin, CommandType, WtEngine, WtValidation } from '@welltaut/core';

const engine = new WtEngine();
const validation = new WtValidation(engine);
engine.compile(schema);

engine.batch((dispatch) => {
  dispatch({ type: CommandType.SetValue, path: 'price', payload: 120, origin: CommandOrigin.User });
  dispatch({ type: CommandType.SetValue, path: 'qty', payload: 4, origin: CommandOrigin.User });
});

engine.getBlackboard().get('total'); // { kind: 'value', value: 480 }
validation.validateAll(); // one ValidationResult per validated field path
```

## Run the demos

The repository contains an invoice demo for each adapter. Both read the same authoring schema.

```sh
pnpm install
pnpm run demo:angular # http://localhost:4200
pnpm run demo:react   # http://localhost:4201
```
