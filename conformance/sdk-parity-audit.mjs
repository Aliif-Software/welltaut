// SDK regression checks. Run after pnpm run build:blood, from the repository root.
// Keep probes independent. Review each difference against the public contract.
import assert from 'node:assert/strict';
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
function observe(api, probe) {
  try {
    return JSON.parse(
      JSON.stringify({ result: probe(api) }, (_, value) => (value === undefined ? '<undefined>' : value)),
    );
  } catch (error) {
    return { thrown: error.code ?? error.name };
  }
}
function check(area, title, probe) {
  const expected = observe(reference, probe);
  const actual = observe(sdk, probe);
  observations.push({
    id: observations.length + 1,
    area,
    title,
    reference: expected,
    sdk: actual,
    differs: !isDeepStrictEqual(expected, actual),
  });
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
function builtin(m, name) {
  return m.allBuiltins.find((d) => d.name === name).evaluate;
}
const literal = (value) => ({ type: 'Literal', value });
const cell = (value) => ({ kind: 'value', value });
const code = 'EVAL_INVALID_ARGUMENT';
check('API', 'Protocol error constructor takes message and details', (m) => {
  const err = new m.WtProtocolError('WT_INVALID_COMMAND', 'Row missing', { reason: 'row' });
  return [err.message, err.details.reason];
});
check('Values', 'TEXT uses decimal notation at 0.000001', (m) =>
  evaluate(m, 'TEXT(x)', { scope: { x: cell(0.000001) } }),
);
check('AST', 'Copied string literal preserves control characters', (m) =>
  evaluate(m, structuredClone(parsed(m, '"\u0000"'))),
);
check('AST', 'Manual identifier named true stays a variable', (m) =>
  evaluate(m, { type: 'Identifier', name: 'true' }, { scope: { true: cell(8) } }),
);
check('AST', 'Parsed AST edits affect subsequent evaluation', (m) => {
  const node = parsed(m, '1+2');
  node.operator = '*';
  return evaluate(m, node);
});
check('AST', 'A deep copied tree preserves the parser depth selected by its author', (m) => {
  const ast = parsed(m, Array(110).fill('1').join('+'), { maxDepth: 200 });
  return evaluate(m, structuredClone(ast));
});
check('Parser', 'Positive maxDepth of 513 permits a simple expression', (m) => parsed(m, '1', { maxDepth: 513 }).value);
check(
  'Parser',
  'Fractional precedence between existing ranks',
  (m) => parsed(m, 'x+y*z', { operators: { '*': { precedence: 0.5, associativity: 'left' } } }).operator,
);
check('Parser', 'Keyword literal does not invent a numeric source lexeme', (m) =>
  parsed(m, 'dozen', { keywordLiterals: { dozen: 12 } }),
);
check('Evaluator', 'Error cell retains original diagnostic path and chain', (m) => {
  const error = { code, message: 'oops', path: 'origin', dependencyChain: ['original', 'origin'] };
  const result = evaluate(m, 'x', { scope: { x: { kind: 'error', error } } });
  return [result.path, result.dependencyChain];
});
check(
  'Evaluator',
  'An explicit empty registry excludes ABS',
  (m) => evaluate(m, 'ABS(1)', { registry: new m.FunctionRegistry() })?.code ?? 'evaluated',
);
check('Clock', 'Skipped IF branch never calls clock', (m) => {
  let n = 0;
  evaluate(m, 'IF(false,TODAY(),1)', { clock: { ...fixed, clock: () => n++ } });
  return n;
});
check(
  'Clock',
  'Direct TODAY respects supplied date formatter',
  (m) => builtin(m, 'TODAY')([], { ...fixed, formatDate: () => '1901-02-03' }).value === '1901-02-03',
);
check('Callbacks', 'Eager function receives evaluation runtime', (m) => {
  const registry = new m.FunctionRegistry();
  registry.register({
    name: 'F',
    arity: zero,
    mode: 'eager',
    evaluate: (_, ctx) => ({ ok: true, value: ctx?.timeZone ?? 'absent' }),
  });
  return evaluate(m, 'F()', { registry });
});
check('Callbacks', 'Custom diagnostic preserves dependencyPath', (m) => {
  const registry = new m.FunctionRegistry();
  registry.registerFunction('F', zero, () => ({
    ok: false,
    error: { code, message: 'oops', dependencyPath: 'price' },
  }));
  return evaluate(m, 'F()', { registry }).dependencyPath;
});
check('Callbacks', 'Lazy evaluation preserves decimal annotations', (m) => {
  const registry = new m.FunctionRegistry();
  registry.register({ name: 'F', arity: one, mode: 'lazy', evaluate: ([node], ctx) => ctx.evaluate(node) });
  const value = evaluate(m, 'F(x+1)', {
    registry,
    scope: { x: { ...cell('1.5'), decimal: true } },
    decimal: { divisionScale: 2 },
  });
  return value?.code ?? value;
});
check('Callbacks', 'Lazy engine function sees only dependencies', (m) => {
  const registry = new m.FunctionRegistry();
  registry.register({
    name: 'F',
    arity: zero,
    mode: 'lazy',
    evaluate: (_, ctx) => ({ ok: true, value: Object.keys(ctx.scope).join(',') }),
  });
  return engine(
    m,
    (e) => {
      e.compile({ ...input, z: { rule: 'F()' } });
      return e.exportState().values.z;
    },
    { registry },
  );
});
check('Callbacks', 'Direct IF delegates branch selection to context evaluator', (m) => {
  const evaluateNode = (node) => ({ ok: true, value: node.value === 1 ? 42 : node.value });
  return builtin(m, 'IF')([literal(true), literal(1), literal(2)], {
    scope: {},
    runtime: fixed,
    evaluate: evaluateNode,
    evaluateIn: evaluateNode,
  }).value;
});
check('Callbacks', 'Metadata patch discovers an unused registered function', (m) => {
  const registry = new m.FunctionRegistry();
  registry.registerFunction('F', zero, () => 42);
  registry.registerFunction('VISIBLE', zero, () => false);
  registry.registerFunction('ACCEPT', zero, () => false);
  return engine(
    m,
    (e) => {
      const validation = new m.WtValidation(e);
      try {
        e.compile({ ...input, y: { value: 1 }, z: { value: 1 } });
        e.dispatch({ type: 'PATCH_METADATA', path: 'x', payload: { rule: 'F()' } });
        e.execute([
          { type: 'PATCH_METADATA', path: 'y', payload: { visibility: { rule: 'VISIBLE()', onHide: 'preserve' } } },
          { type: 'PATCH_METADATA', path: 'z', payload: { validations: [{ rule: 'ACCEPT()', message: 'invalid' }] } },
        ]);
        return [e.exportState().values.x, e.isFieldVisible('y'), validation.validateField('z').errors[0]?.message];
      } finally {
        validation.destroy();
      }
    },
    { registry },
  );
});
check('Callbacks', 'Registry view normalizes callback results and isolates arguments', (m) =>
  engine(m, (e) => {
    const args = [[1]];
    e.registerFunction('F', one, ([a]) => a.push(2));
    return [e.getFunctionRegistry().get('F').evaluate(args), args];
  }),
);
check('Lifecycle', 'Destroy clears the schema version', (m) =>
  engine(m, (e) => {
    e.compile(input, { schemaVersion: 'v1' });
    e.destroy();
    return e.getSchemaVersion();
  }),
);
check('Lifecycle', 'Destroy invalidates cached schema revisions', (m) =>
  engine(m, (e) => {
    e.compile(input);
    const n = e.getSchemaRevision();
    e.destroy();
    return e.getSchemaRevision() > n;
  }),
);
check('Lifecycle', 'Reusing engine preserves registered functions', (m) =>
  engine(m, (e) => {
    e.registerFunction('F', zero, () => 5);
    e.compile(input);
    e.destroy();
    e.compile({ z: { rule: 'F()' } });
    return e.exportState().values.z;
  }),
);
check('Lifecycle', 'Empty blackboard snapshots are immutable', (m) =>
  engine(m, (e) => Object.isFrozen(e.getBlackboard().snapshot())),
);
check('Schema', 'Decimal schema reads return canonical defaults', (m) =>
  engine(m, (e) => {
    e.compile({ x: { value: '1.20', precision: 'DECIMAL' } });
    return e.getSchema().x.value;
  }),
);
check('Schema', 'Explicit false group flag survives schema read', (m) =>
  engine(m, (e) => {
    e.compile({ x: { group: false } });
    return e.getSchema().x.group;
  }),
);
check('Schema', 'Collection itemSchema rejects arrays', (m) =>
  engine(m, (e) => {
    e.compile({ x: { collection: { itemSchema: [] } } });
    return e.isCompiled();
  }),
);
check('Schema', 'Structural extra field metadata does not reject an otherwise valid schema', (m) =>
  engine(m, (e) => {
    e.compile({ x: { value: 1, label: 'Amount' } });
    return e.exportState().values.x;
  }),
);
check('Schema', 'Unresolved member on scalar identifies failed member', (m) =>
  engine(m, (e) => {
    e.compile({ ...input, z: { rule: 'x.y' } }, { allowUnresolvedDependencies: true });
    const err = e.exportState().errors.z;
    return [err.code, err.dependencyPath];
  }),
);
check('Snapshot', 'Importing stale V1 row keys on a scalar yields a reusable V2 snapshot', (m) =>
  engine(m, (e) => {
    e.compile(input);
    e.importState({ version: 1, values: {}, errors: {}, rowKeys: { x: [{ key: 'a', index: 0 }] } });
    const exported = e.exportState();
    e.importState(exported);
    return exported.presentContainers;
  }),
);
check('Commands', 'Append to a row path reports invalid metadata', (m) =>
  engine(m, (e) => {
    e.compile(input);
    e.appendItem('x[0]');
  }),
);
function validation(m, inspect, compile = true) {
  return engine(m, (e) => {
    const v = new m.WtValidation(e);
    try {
      if (compile) e.compile(input);
      return inspect(v, e);
    } finally {
      v.destroy();
    }
  });
}
check('Validation', 'Missing field slice agrees with validateField', (m) =>
  validation(m, (v) => [v.validateField('absent').valid, v.getFieldSlice('absent').isValid]),
);
check('Validation', 'Field slice reads committed value during batch', (m) =>
  validation(m, (v, e) => {
    let value;
    e.batch((send) => {
      send(set);
      value = v.getFieldSlice('x').value;
    });
    return value;
  }),
);
check('Validation', 'Precompile validation accepts a field candidate', (m) =>
  validation(m, (v) => v.validateFieldValue('x', 1).valid, false),
);
check('Validation', 'Precompile status includes explicitly selected paths', (m) =>
  validation(m, (v) => v.getValidationStatus(['x']).results.map((row) => row.path), false),
);
const lint = (m, schema) =>
  m
    .lintSchema(schema)
    .issues.map((i) => i.code)
    .sort();
check('Lint', 'Invalid defaults do not suppress unrelated issues', (m) =>
  lint(m, { x: { value: {} }, bad: { rule: '(' } }),
);
check('Lint', 'Pattern diagnostics preserve missing dependencies', (m) =>
  lint(m, { x: { rule: 'MATCH(missing,"[")' } }).includes('UNDEFINED_DEPENDENCY'),
);
check('Lint', 'Lint reports an unused calculation even when its dependency is missing', (m) =>
  lint(m, { x: { rule: 'unknown' } }).includes('UNUSED_COMPUTED'),
);
check('Lint', 'Malformed precision uses the specific diagnostic', (m) => lint(m, { x: { precision: 1 } }));
check('Lint', 'Non-string rules use empty rule diagnostic', (m) => lint(m, { x: { rule: 1 } }));
check('Lifecycle', 'Registry read between destroy and recompile preserves schema access', (m) =>
  engine(m, (e) => {
    e.compile(input);
    e.destroy();
    e.getFunctionRegistry();
    e.compile({ next: { value: 3 } });
    return e.getSchema().next.value;
  }),
);
check('Rows', 'Removing a nonexistent row does not invalidate the schema', (m) =>
  engine(m, (e) => {
    e.compile({ items: { collection: { itemSchema: input } } });
    const revision = e.getSchemaRevision();
    e.dispatch({ type: 'REMOVE_ITEM', path: 'items', index: 0 });
    const direct = e.getSchemaRevision() - revision;
    e.batch((send) => send({ type: 'REMOVE_ITEM', path: 'items', index: 0 }));
    return [direct, e.getSchemaRevision() - revision];
  }),
);
function impure(m, action) {
  return engine(m, (e) => {
    let calls = 0;
    e.registerFunction('SEQ', one, () => ++calls, { pure: false });
    e.compile({ ...input, z: { rule: 'SEQ(x)' } });
    action(e);
    return e.exportState().values.z;
  });
}
check('Recalculation', 'Reset to the current default refreshes impure dependents', (m) =>
  impure(m, (e) => e.dispatch({ type: 'RESET', path: 'x' })),
);
check('Recalculation', 'An unchanged snapshot round trip preserves impure outputs', (m) =>
  impure(m, (e) => e.importState(e.exportState())),
);
check('Precision', 'Reading one literal does not evaluate mixed precision policy', (m) => {
  let n = 0;
  const policy = new m.PrecisionPolicy();
  policy.getResultPrecision = () => {
    n++;
    return null;
  };
  evaluate(m, '1', { precision: { policy, getPrecision: () => undefined } });
  return n;
});
check('Precision', 'Custom lazy callback preserves caller precision policy', (m) => {
  const registry = new m.FunctionRegistry();
  registry.register({ name: 'F', arity: one, mode: 'lazy', evaluate: ([node], ctx) => ctx.evaluate(node) });
  const precision = {
    policy: new m.PrecisionPolicy(false),
    getPrecision: (path) => (path === 'x' ? 'DECIMAL' : 'STANDARD'),
  };
  const result = evaluate(m, 'F(x+y)', { registry, precision, scope: { x: cell(1), y: cell(2) } });
  return result?.code ?? result;
});
check('Plugin', 'Destroy callback can inspect the last committed document', (m) =>
  engine(m, (e) => {
    let visible;
    e.registerPlugin({
      name: 'inspect',
      init() {},
      onDestroy() {
        visible = e.isCompiled();
      },
    });
    e.compile(input);
    e.destroy();
    return visible;
  }),
);
check('Plugin', 'Recompiling inside teardown cannot leave a phantom compiled engine', (m) =>
  engine(m, (e) => {
    e.registerPlugin({
      name: 'compile',
      init() {},
      onDestroy() {
        e.compile(input);
      },
    });
    e.compile(input);
    e.destroy();
    return e.isCompiled();
  }),
);
check('Plugin', 'Plugin does not receive events before init returns', (m) =>
  engine(m, (e) => {
    let count = 0;
    e.compile(input);
    e.registerPlugin({
      name: 'init',
      init() {
        e.dispatch(set);
      },
      afterTransaction() {
        count++;
      },
      onDestroy() {},
    });
    return count;
  }),
);
check('Plugin', 'Imperative dispatch during a derivation follows the reference transaction', (m) =>
  engine(m, (e) => {
    let once = true;
    e.registerPlugin({
      name: 'dispatch',
      init() {},
      onDestroy() {},
      deriveCommands() {
        if (once) {
          once = false;
          e.dispatch({ ...set, payload: 3 });
        }
        return [];
      },
    });
    e.compile(input);
    e.dispatch(set);
    return e.exportState().values.x;
  }),
);
check('Logging', 'Default logger reports listener failures to console.error', (m) => {
  const original = console.error;
  let reports = 0;
  try {
    console.error = () => {
      reports++;
    };
    return engine(
      m,
      (e) => {
        e.compile(input);
        e.subscribe(() => {
          throw new Error('observer failure');
        });
        e.dispatch(set);
        return reports;
      },
      { logger: undefined },
    );
  } finally {
    console.error = original;
  }
});
check('Validation', 'Precompile status and its result list are frozen', (m) =>
  validation(
    m,
    (v) => {
      const status = v.getValidationStatus();
      return [Object.isFrozen(status), Object.isFrozen(status.results)];
    },
    false,
  ),
);
check('Validation', 'Unchanged field validation reads reuse cached results', (m) =>
  validation(m, (v, e) => {
    e.compile({ x: { value: 1, validations: [{ rule: 'x > 2', message: 'low' }] } });
    return v.getValidationState('x') === v.getValidationState('x');
  }),
);
check('Callbacks', 'Host function sees the staged input when explaining its argument', (m) =>
  engine(m, (e) => {
    e.registerFunction('READ', one, ([x]) => (e.isCompiled() ? e.explain('x').value : x));
    e.compile({ ...input, y: { rule: 'READ(x)' } });
    e.dispatch(set);
    return e.exportState().values;
  }),
);
check('Transactions', 'Dispatch evaluates callbacks inside a transaction', (m) =>
  engine(m, (e) => {
    e.registerFunction('INSIDE', one, () => e.isInTransaction());
    e.compile({ ...input, y: { rule: 'INSIDE(x)' } });
    e.dispatch(set);
    return e.exportState().values.y;
  }),
);
// Inject one synthetic trap on an isolated instance. A normal calculation uses the real SDK.
// The two postconditions are host invariants, independent of the TypeScript reference.
async function checkRetirement() {
  const { WtEngine, lintSchema } = await import('../build/blood/core/dist/index.mjs?retirement');
  let constructing = true;
  let fail = false;
  const Instance = WebAssembly.Instance;
  const error = new WebAssembly.RuntimeError('injected session trap');
  try {
    WebAssembly.Instance = class extends Instance {
      get exports() {
        const wasm = super.exports;
        if (!wasm.wt_session_submit_v1) return wasm;
        if (constructing)
          return {
            ...wasm,
            __wasm_call_ctors() {
              throw error;
            },
          };
        return {
          ...wasm,
          wt_session_submit_v1(...args) {
            if (fail) throw error;
            return wasm.wt_session_submit_v1(...args);
          },
        };
      }
    };
    // Retirement during construction must preserve the original trap even
    // before the session pool has assigned a slot.
    assert.throws(
      () => new WtEngine({ defaultPrecision: 'STANDARD' }),
      (caught) => caught === error,
    );
    constructing = false;
    const e = new WtEngine({ defaultPrecision: 'STANDARD' });
    try {
      e.compile(input);
      if (!lintSchema(input).ok) throw new Error('Unexpected lint setup failure');
      fail = true;
      let caught;
      try {
        e.explain('x');
      } catch (err) {
        caught = err;
      } finally {
        fail = false;
      }
      if (caught !== error) throw new Error('Failed to observe the injected trap');
      for (const [title, expected, probe] of [
        ['Engine with disposed session stops advertising compiled state', false, () => e.isCompiled()],
        ['Independent lint call succeeds after another session traps', true, () => lintSchema(input).ok],
      ]) {
        const actual = observe(undefined, probe);
        observations.push({
          id: observations.length + 1,
          area: 'Retirement',
          title,
          expected: { result: expected },
          sdk: actual,
          differs: actual.result !== expected,
        });
      }
    } finally {
      e.destroy();
    }
  } finally {
    WebAssembly.Instance = Instance;
  }
}
if (!process.argv.includes('--browser')) await checkRetirement();
for (const row of observations) {
  if (row.differs || !process.argv.includes('--quiet')) console.log(JSON.stringify(row));
}
const differences = observations.filter((row) => row.differs);
console.error(differences.length + ' differences across ' + observations.length + ' checks');
if (process.argv.includes('--check') && differences.length) process.exitCode = 1;
