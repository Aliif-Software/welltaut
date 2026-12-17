import { type WtEngine, PrecisionMode } from '../src';
import { findWildcardTemplateField } from '../src/core/collection-template';
import { getEngineInternalHost } from '../src/core/engine-internal';
import { PrecisionResolver } from '../src/core/engine-precision';
import {
  templateRows,
  indexedArrayBase,
  trailingCollection,
  splitCollectionRow,
  ROW_WILDCARD,
  wildcardPatternToRegex,
} from '../src/core/path';
import {
  bindExpression,
  canonicalizeSingleDependency,
  isRuntimeScopedBinding,
} from '../src/core/schema-validator';
import { extractDependencies } from '../src/graph/dependency-graph';

export function resolver(engine: WtEngine): PrecisionResolver {
  const result: unknown = Reflect.get(Reflect.get(engine, 'evaluation'), 'precision');
  if (!(result instanceof PrecisionResolver)) throw new Error('Missing engine precision resolver');
  return result;
}

// Slow oracle for the promoting policy. Reparse rules and walk the actual
// schema on every query, bypassing all column, graph and precision indexes.
export function referencePrecision(engine: WtEngine, defaultPrecision?: PrecisionMode) {
  const host = getEngineInternalHost(engine);
  return (start: string): boolean => {
    const schema = host.getReadonlySchema();
    const seen = new Set<string>();
    function decimal(path: string): boolean {
      if (seen.has(path)) return false;
      seen.add(path);
      const wildcard = path.includes(ROW_WILDCARD);
      if (wildcard) {
        const matcher = wildcardPatternToRegex(path);
        const members = Object.keys(schema).filter((key) => matcher.test(key));
        if (members.length) return members.some(decimal);
      }
      const concrete = Object.hasOwn(schema, path);
      if (!concrete && !wildcard) {
        const base = indexedArrayBase(path);
        if (base !== undefined) return decimal(base);
      }
      const field = concrete
        ? schema[path]
        : findWildcardTemplateField(schema, path, () => true, !wildcard);
      if (!field || field.precision === PrecisionMode.Standard) return false;
      if ((field.precision ?? defaultPrecision) === PrecisionMode.Decimal) return true;
      if (!field.rule) return false;
      const parsed = host.parseExpression(field.rule);
      if (!parsed.ok) return false;
      const names = extractDependencies(parsed.node);
      if (concrete) return bindExpression(path, names, schema).paths.some(decimal);
      const indices = templateRows(path);
      const row = indices.at(-1);
      if (!row) return false;
      const prefix = path.slice(0, row.end) + '.';
      return names.some((name) => {
        if (isRuntimeScopedBinding(name)) return false;
        const base = splitCollectionRow(
          indexedArrayBase(name) ?? trailingCollection(name) ?? name,
        )[0];
        const local = findWildcardTemplateField(schema, prefix + base, () => true, true);
        const dep = name.startsWith('$')
          ? canonicalizeSingleDependency(path, name, indices, undefined, schema)
          : local
            ? prefix + name
            : name;
        return decimal(indexedArrayBase(dep) ?? dep);
      });
    }
    return decimal(start);
  };
}
