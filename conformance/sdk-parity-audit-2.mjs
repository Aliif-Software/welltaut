// SDK regression checks. Run after pnpm run build:blood, from the repository root.
// Keep probes independent. Review each difference against the public contract.

import { isDeepStrictEqual } from 'node:util';

import { build } from 'esbuild';
const sdk = process.argv.includes('--browser')
  ? await import('../build/blood/core/dist/browser.mjs')
  : await import('../build/blood/core/dist/index.mjs');

const { outputFiles } = await build({
  entryPoints: ['packages/core/src/index.ts'],
  bundle: true,
  format: 'esm',
  write: false,
});
const reference = await import(
  'data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64')
);
const observations = [];
const fixed = { clock: () => 0, timeZone: 'UTC', formatDate: () => '1970-01-01' };
const input = Object.freeze({ x: Object.freeze({ value: 1 }) });
const one = { kind: 'exact', count: 1 };
const zero = { kind: 'exact', count: 0 };
const set = Object.freeze({ type: 'SET_VALUE', path: 'x', payload: 2 });
async function observe(api, probe) {
  try {
    return JSON.parse(
      JSON.stringify({ result: await probe(api) }, (_, value) => (value === undefined ? '<undefined>' : value)),
    );
  } catch (error) {
    return { thrown: error.code ?? error.name };
  }
}
function check(area, title, probe) {
  observations.push({ area, title, probe });
}
function engine(m, inspect, options = {}) {
  const e = new m.WtEngine({ clock: fixed.clock, logger: {}, ...options });
  try {
    return inspect(e);
  } finally {
    e.destroy();
  }
}
function parsed(m, source, options) {
  const result = new m.Parser(options).parse(source);
  if (!result.ok) throw new SyntaxError(result.error.message);
  return result.node;
}
function evaluate(
  m,
  source,
  { registry = m.FunctionRegistry.createWithBuiltins(), scope = {}, clock = fixed, decimal, precision } = {},
) {
  const node = typeof source === 'string' ? parsed(m, source) : source;
  const result = new m.Evaluator(registry, precision, clock, decimal).evaluate(node, scope);
  return result.ok ? result.value : result.error;
}
const cell = (value) => ({ kind: 'value', value });
const xs = { collection: { itemSchema: input } };
const decimal = { divisionScale: 2 };
const value = (e, path = 'z') => {
  const state = e.exportState();
  return state.errors[path]?.code ?? state.values[path];
};
function lazy(m, rule, callback, where, options = {}, field = {}) {
  const registry = m.FunctionRegistry.createWithBuiltins();
  registry.register({ name: 'F', arity: one, mode: 'lazy', evaluate: callback });
  return engine(
    m,
    (e) => {
      const z = { rule, ...field };
      e.compile(where === 'row' ? { xs: { collection: { itemSchema: { ...input, z } } } } : { xs, z }, {
        positionBindings: true,
      });
      e.appendItem('xs');
      return value(e, where === 'row' ? 'xs[0].z' : 'z');
    },
    { registry, ...options },
  );
}
const identity = ([node], ctx) => ctx.evaluate(node);
check('Functions', 'Wildcard values passed through a lazy identity reach SUM', (m) =>
  lazy(m, 'SUM(F(xs[*].x))', identity),
);
check('Functions', 'A row argument can be evaluated in a replacement scope', (m) =>
  lazy(m, 'F(x)', ([node], ctx) => ctx.evaluateIn(node, { x: cell(4) }), 'row'),
);
check('Functions', 'Row callbacks see the item index alias', (m) =>
  lazy(m, 'F(1)', (_, ctx) => ({ ok: true, value: ctx.scope['$item.index']?.value ?? -1 }), 'row'),
);
check('Functions', 'Position binding keeps its identifier node in a lazy call', (m) =>
  lazy(m, 'F($position)', ([node]) => ({ ok: true, value: node.type }), 'row'),
);
check('Precision', 'Supplying scale alone keeps lazy standard arithmetic numeric', (m) =>
  lazy(m, 'F(1/3)', identity, 'global', { decimal }),
);
check('Precision', 'Lazy arguments inherit decimal field precision with default options', (m) =>
  lazy(m, 'F(1)', identity, 'global', {}, { precision: 'DECIMAL' }),
);
check('Precision', 'Eager arguments respect division scale in decimal fields', (m) =>
  engine(
    m,
    (e) => {
      e.registerFunction('F', one, ([x]) => x);
      e.compile({ ...input, z: { rule: 'F(x/3)', precision: 'DECIMAL' } });
      return value(e);
    },
    { decimal },
  ),
);
check('Functions', 'An ABS descriptor registered as DECIMAL keeps ABS semantics', (m) => {
  const registry = new m.FunctionRegistry();
  registry.register({ ...m.allBuiltins.find((d) => d.name === 'ABS'), name: 'DECIMAL' });
  return engine(
    m,
    (e) => {
      e.compile({ z: { rule: 'DECIMAL(1)' } });
      return value(e);
    },
    { registry },
  );
});
check('Functions', 'A COALESCE alias can reach a nested custom function', (m) => {
  const registry = m.FunctionRegistry.createWithBuiltins();
  registry.register({ ...registry.get('COALESCE'), name: 'F' });
  registry.registerFunction('G', one, () => 42);
  const out = evaluate(m, 'F(G(1))', { registry });
  return out?.code ?? out;
});
check('Precision', 'Reading one identifier bypasses binary precision negotiation', (m) =>
  evaluate(m, 'x', {
    scope: { x: cell(1) },
    precision: {
      policy: {
        getResultPrecision() {
          throw new Error('unexpected');
        },
      },
      getPrecision: () => 'STANDARD',
    },
  }),
);
check('Values', 'TEXT keeps the sign of a positive exponent', (m) =>
  evaluate(m, 'TEXT(x)', { scope: { x: cell(1e21) } }),
);
check('Values', 'Numeric scope entries with a decimal flag stay readable', (m) => {
  const out = evaluate(m, 'x', { scope: { x: { ...cell(1), decimal: true } }, decimal });
  return out?.code ?? out;
});
check(
  'Errors',
  'Unknown function diagnostics identify the missing function',
  (m) => evaluate(m, 'ABS(1)', { registry: new m.FunctionRegistry() }).dependencyPath,
);
check('Errors', 'Callback errors retain origin and dependency chain', (m) => {
  const registry = new m.FunctionRegistry();
  registry.registerFunction('F', zero, () => ({
    ok: false,
    error: { code: 'EVAL_INVALID_ARGUMENT', message: 'oops', path: 'mine', phase: 'evaluate', dependencyChain: ['a'] },
  }));
  const err = evaluate(m, 'F()', { registry });
  return [err.path, err.dependencyChain];
});
check('Clock', 'Two TODAY calls can observe a date rollover', (m) => {
  let n = 0;
  return engine(
    m,
    (e) => {
      e.compile({ z: { rule: 'TODAY()==TODAY()' } });
      return value(e);
    },
    { clock: () => Date.UTC(2020, 0, ++n) },
  );
});
for (const [title, schema] of [
  ['A quoted TODAY string needs no clock read', { z: { rule: '"TODAY"' } }],
  [
    'An empty collection with a dated template needs no clock read',
    { xs: { collection: { itemSchema: { x: { rule: 'TODAY()' } } } } },
  ],
])
  check('Clock', title, (m) => {
    let n = 0;
    return engine(
      m,
      (e) => {
        e.compile(schema);
        return n;
      },
      { clock: () => ++n },
    );
  });
check('Clock', 'Constant validation needs no clock read', (m) => {
  let n = 0;
  return engine(
    m,
    (e) => {
      const v = new m.WtValidation(e);
      e.compile({ x: { value: 1, validations: [{ rule: 'true', message: 'bad' }] } });
      n = 0;
      v.validateField('x');
      return n;
    },
    { clock: () => ++n },
  );
});
check('State', 'Explanation reflects writes to the injected blackboard', (m) => {
  const blackboard = new m.InMemoryBlackboard();
  return engine(
    m,
    (e) => {
      e.compile(input);
      blackboard.set('x', cell(42));
      return e.explain('x').value;
    },
    { blackboard },
  );
});
check('State', 'A rejected blackboard write leaves the engine and board consistent', (m) => {
  const blackboard = new m.InMemoryBlackboard();
  return engine(
    m,
    (e) => {
      e.compile(input);
      blackboard.set = () => {
        throw new Error('write rejected');
      };
      let rejected = false;
      try {
        e.dispatch(set);
      } catch {
        rejected = true;
      }
      return [rejected, blackboard.get('x').value, e.explain('x').value];
    },
    { blackboard },
  );
});
check('State', 'Destroy preserves the compiled function registration lock', (m) =>
  engine(m, (e) => {
    e.compile(input);
    e.destroy();
    e.registerFunction('NEW', zero, () => 1);
    return true;
  }),
);
check('Commands', 'execute inside command derivation applies the nested edit', (m) =>
  engine(m, (e) => {
    e.registerPlugin({
      name: 'p',
      init() {},
      onDestroy() {},
      deriveCommands(cmd) {
        if (cmd.payload === 2) e.execute([{ ...set, payload: 3 }]);
        return [];
      },
    });
    e.compile(input);
    e.dispatch(set);
    return value(e, 'x');
  }),
);
function impure(m, action, options) {
  let n = 0;
  return engine(
    m,
    (e) => {
      e.registerFunction('F', one, () => ++n, { pure: false });
      e.compile({ ...input, z: { rule: 'F(x)' } });
      action(e);
      return value(e);
    },
    options,
  );
}
check('Commands', 'Patching the existing default reevaluates impure dependents', (m) =>
  impure(m, (e) => e.dispatch({ type: 'PATCH_METADATA', path: 'x', payload: { value: 1 } })),
);
check('Commands', 'Enabling trace leaves imported computed values unchanged', (m) =>
  [{}, { onTrace() {} }].map((options) => impure(m, (e) => e.importState(e.exportState()), options)),
);
check('Commands', 'Append trace includes the initialized row field', (m) => {
  let paths;
  return engine(
    m,
    (e) => {
      e.compile({ xs });
      e.appendItem('xs');
      return paths;
    },
    {
      onTrace: (t) => {
        paths = t.triggeredPaths;
      },
    },
  );
});
check('Commands', 'Implicit row creation and metadata edit each advance revision', (m) =>
  engine(m, (e) => {
    e.compile({ xs });
    const before = e.getSchemaRevision();
    e.dispatch({ type: 'PATCH_METADATA', path: 'xs[0].x', payload: { value: 3 } });
    return e.getSchemaRevision() - before;
  }),
);
check('Commands', 'Replacement import reports deleted rows from last to first', (m) =>
  engine(m, (e) => {
    e.compile({ xs });
    e.appendItem('xs');
    e.appendItem('xs');
    return m.importStructuredData(e, { xs: [] }, { mode: 'replace' }).deletedPaths;
  }),
);
check('State', 'Adding a rule preserves the normalized decimal default', (m) =>
  engine(m, (e) => {
    e.compile({ x: { value: '1.20', precision: 'DECIMAL' } });
    e.dispatch({ type: 'PATCH_METADATA', path: 'x', payload: { rule: '1' } });
    return e.getSchema().x.value;
  }),
);
function validation(m, fn) {
  return engine(m, (e) => {
    const v = new m.WtValidation(e);
    try {
      return fn(v, e);
    } finally {
      v.destroy();
    }
  });
}
check('Validation', 'Precompile field validation returns a neutral result', (m) =>
  validation(m, (v) => v.validateField('x').valid),
);
check('Validation', 'Destroyed validation service returns no requested results', (m) =>
  validation(m, (v, e) => {
    e.compile(input);
    v.destroy();
    return v.getValidationStatus(['x']).results.length;
  }),
);
check('Validation', 'Preview projection permits validation of the staged field', (m) =>
  validation(m, (v, e) => {
    e.compile(input);
    return e.withPreview([set], () => v.validateField('x').valid);
  }),
);
check('Validation', 'Later destroy hooks observe validation teardown', (m) =>
  validation(m, (v, e) => {
    let ready;
    e.registerPlugin({
      name: 'p',
      init() {},
      onDestroy() {
        ready = v.getValidationStatus().ready;
      },
    });
    e.compile(input);
    e.destroy();
    return ready;
  }),
);
const validated = { x: { value: 1, validations: [{ rule: 'F(x)', message: 'bad' }] } };
check('Validation', 'validateAll runs an impure rule once per field', (m) =>
  validation(m, (v, e) => {
    let n = 0;
    e.registerFunction('F', one, () => ++n % 2 === 1, { pure: false });
    e.compile(validated);
    n = 0;
    const result = v.validateAll();
    return [n, result[0]?.valid];
  }),
);
check('Validation', 'Status uses the cached pure field validation', (m) =>
  validation(m, (v, e) => {
    let n = 0;
    e.registerFunction(
      'F',
      one,
      () => {
        n++;
        return true;
      },
      { pure: true },
    );
    e.compile(validated);
    v.validateField('x');
    n = 0;
    v.getValidationStatus();
    return n;
  }),
);
check('Validation', 'A throwing validation function reports an execution failure', (m) =>
  validation(m, (v, e) => {
    e.registerFunction('F', one, () => {
      throw new Error('oops');
    });
    e.compile(validated);
    return v.validateField('x').errors[0]?.message;
  }),
);
check('Validation', 'Status reflects a completed async rejection before compile', async (m) => {
  const e = new m.WtEngine({ logger: {} }),
    v = new m.WtValidation(e),
    a = new m.AsyncValidationService(v, { debounceMs: 0 });
  try {
    a.registerAsyncValidator('x', async ({ path }) => ({ path, valid: false, message: 'wrong' }));
    await a.validateAsync('x', 1);
    return v.getValidationStatus().valid;
  } finally {
    a.destroy();
    v.destroy();
    e.destroy();
  }
});
check('Validation', 'Field slices omit validation until compile', (m) =>
  validation(m, (v) => v.getFieldSlice('x').validation !== undefined),
);
for (const [title, schema] of [
  ['Both missing operands receive diagnostics', { z: { rule: 'a+b' } }],
  ['A missing operand does not hide usage of its sibling', { x: { rule: '1' }, z: { rule: 'x+missing' } }],
  ['Disjoint self cycles are both reported', { x: { rule: 'x' }, y: { rule: 'y' } }],
  ['A syntax error leaves an unrelated cycle visible', { a: { rule: 'b' }, b: { rule: 'a' }, z: { rule: '(' } }],
  ['An empty rule is excluded from unused computations', { z: { rule: '' } }],
  ['Invalid precision leaves a sibling syntax diagnostic visible', { x: { precision: 'bad' }, z: { rule: '(' } }],
  ['An invalid default can still be redundant', { x: { value: {}, rule: '2' } }],
  ['A null item schema gets a collection diagnostic', { x: { collection: { itemSchema: null } } }],
  ['Invalid visibility reports the rule problem', { x: { visibility: { rule: null, onHide: 'omit' } } }],
])
  check('Lint', title, (m) =>
    m
      .lintSchema(schema)
      .issues.map((i) => i.code)
      .sort(),
  );
check('Schema', 'Group paths cannot be indexed as collections', (m) =>
  engine(m, (e) => {
    e.compile({ x: { group: true }, 'x.y': { value: 1 }, z: { rule: 'x[0]' } });
    return true;
  }),
);
check('Schema', 'An indexed dependency retains its collection root after append', (m) =>
  engine(m, (e) => {
    e.compile({ xs, z: { rule: 'xs[0].x' } });
    e.appendItem('xs');
    return e.explain('z').dependencies;
  }),
);
check('Schema', 'Member access on a scalar array element reports null access', (m) =>
  engine(m, (e) => {
    e.compile({ x: { value: [1, 2] }, z: { rule: 'x[0].a' } }, { allowUnresolvedDependencies: true });
    return value(e);
  }),
);
check('Schema', 'Unresolved indexed dependencies include the exact path', (m) =>
  engine(m, (e) => {
    e.compile({ z: { rule: 'x[0]' } }, { allowUnresolvedDependencies: true });
    return e.explain('z').dependencies;
  }),
);
let differences = 0;
for (const [index, { area, title, probe }] of observations.entries()) {
  const expected = await observe(reference, probe);
  const actual = await observe(sdk, probe);
  const differs = !isDeepStrictEqual(expected, actual);
  if (differs) differences++;
  if (differs || !process.argv.includes('--quiet'))
    console.log(JSON.stringify({ id: index + 1, area, title, reference: expected, sdk: actual, differs }));
}
console.error(differences + ' differences in ' + observations.length + ' checks');
if (differences && process.argv.includes('--check')) process.exitCode = 1;
