// Keep the independent full-scan oracle. Only its private engine inspector
// changes, so it reads the same Blood index as the application.
export { referencePrecision } from '../packages/core/tests/reference-precision.ts';

const inspectors = new WeakMap();
export function resolver(engine) {
  if (inspectors.has(engine)) return inspectors.get(engine);
  const reader = {
    isEffectiveDecimalPath(path) {
      const result = engine.readSession.execute({ precision: [path] });
      if (!result.ok) throw new Error(result.code);
      return result.exact.includes(path);
    },
  };
  inspectors.set(engine, reader);
  return reader;
}
