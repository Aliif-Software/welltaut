import {
  ValidationRuleName,
  type EngineStateV2,
  type ValidationQuery,
  type ValidationResult,
  type ValidationStatus,
  type WtValidation,
} from '../src';

// Deliberately enumerate the public flat schema and serialized order. This
// reference knows nothing about the shape trie, validation indexes or caches.
function sortKey(path: string, state: EngineStateV2) {
  const parts: (string | number)[] = [];
  for (const match of path.matchAll(/([^.[\]]+)|\[(\d+)\]/g)) {
    if (match[1] !== undefined) parts.push(match[1]);
    else {
      const root = path.slice(0, match.index);
      const key = state.rowKeys[root]?.find((row) => row.index === Number(match[2]))?.key;
      if (!key) throw new Error('Missing row ' + path);
      parts.push(state.order[root]?.indexOf(key) ?? -1);
    }
  }
  return parts;
}

function compare(a: (string | number)[], b: (string | number)[]) {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const left = a[i],
      right = b[i];
    if (left === undefined || right === undefined || left === right) continue;
    return left < right ? -1 : 1;
  }
  return a.length - b.length;
}

const priority = ['incomplete', 'invalid', ValidationRuleName.Unavailable, 'evaluation', 'pending'];

export function referenceStatus(
  validation: WtValidation,
  query: ValidationQuery,
  unverified: ReadonlySet<string> = new Set(),
): ValidationStatus {
  const { engine } = validation;
  const state = engine.exportState();
  const full = validation.getValidationStatus();
  const sorted = Object.keys(engine.getSchema())
    .map((path) => ({ path, parts: sortKey(path, state) }))
    .sort((a, b) => compare(a.parts, b.parts))
    .map(({ path }) => path);
  const selection = new Set<string>();
  if (!query.scopes) for (const path of sorted) selection.add(path);
  else
    for (const scope of query.scopes) {
      const { kind, path } = scope;
      const index =
        kind === 'row'
          ? state.rowKeys[path]?.find((row) => row.key === scope.rowKey)?.index
          : undefined;
      for (const name of sorted) {
        const match =
          kind === 'row'
            ? name.startsWith(`${path}[${index}].`)
            : name === path ||
              (kind === 'object' && name.startsWith(path + '.')) ||
              (kind === 'collection' && name.startsWith(path + '['));
        if (match) selection.add(name);
      }
    }
  const selected = [...selection];
  const visible = selected.filter((path) => engine.isFieldVisible(path));
  const results: ValidationResult[] = visible.map(
    (path) =>
      full.results.find((result) => result.path === path) ?? {
        path,
        valid: true,
        errors: [],
        warnings: [],
      },
  );
  const errorsByPath = Object.fromEntries(
    Object.entries(full.errorsByPath).filter(([path]) => visible.includes(path)),
  );
  const evaluationErrors = Object.fromEntries(
    Object.entries(full.evaluationErrors).filter(([path]) => selection.has(path)),
  );
  const pendingPaths = visible.filter((path) => full.pendingPaths.includes(path));
  const issues = selected.flatMap((path) =>
    full.issues
      .filter((issue) => issue.path === path)
      .sort((a, b) => priority.indexOf(a.kind) - priority.indexOf(b.kind)),
  );
  const valid = results.every((result) => result.valid);
  const ready =
    valid &&
    !pendingPaths.length &&
    !Object.keys(evaluationErrors).length &&
    !visible.some((path) => unverified.has(path));
  return { valid, ready, results, errorsByPath, evaluationErrors, pendingPaths, issues };
}
