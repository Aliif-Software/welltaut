# welltaut

Unscoped convenience package that re-exports [`@welltaut/core`](https://www.npmjs.com/package/@welltaut/core).

[API Reference](https://github.com/Aliif-Software/welltaut/blob/main/API.md) | [Design Contract](https://github.com/Aliif-Software/welltaut/blob/main/DESIGN.md) | [Known Limitations](https://github.com/Aliif-Software/welltaut/blob/main/docs/LIMITATIONS.md)

## Installation

```bash
pnpm add welltaut
```

Use `welltaut` when you want the core engine (`WtEngine`, `WtValidation`, `SchemaTransform`, `EngineHistory`, `ErrorCode`, `PrecisionMode`, `lintSchema`) without a `@welltaut/*` scope prefix. Framework adapters live in [`@welltaut/react`](https://www.npmjs.com/package/@welltaut/react) and [`@welltaut/angular`](https://www.npmjs.com/package/@welltaut/angular).

## Quick Start

```typescript
import { CommandOrigin, CommandType, WtEngine } from 'welltaut';

const engine = new WtEngine();
engine.compile({
  price: { value: 100 },
  qty: { value: 2 },
  total: { rule: 'price * qty' },
});

engine.dispatch({
  type: CommandType.SetValue,
  path: 'qty',
  payload: 5,
  origin: CommandOrigin.User,
});
// engine.getBlackboard().get('total') returns { kind: 'value', value: 500 }
```

## License

MIT
