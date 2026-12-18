export function sectionId(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

export const GITHUB_URL = 'https://github.com/Aliif-Software/welltaut';
export const NPM_URL = 'https://www.npmjs.com/package';

export interface DocsLink {
  label: string;
  href: string;
  description?: string;
}

export interface DocsTable {
  columns: string[];
  rows: string[][];
}

export interface DocsSection {
  title: string;
  paragraphs?: string[];
  bullets?: string[];
  code?: string;
  table?: DocsTable;
  links?: DocsLink[];
}

export type DocsGroup = 'Guide' | 'Core' | 'Adapters' | 'Reference';

export interface DocsPage {
  slug: string;
  title: string;
  summary: string;
  group: DocsGroup;
  sections: DocsSection[];
}

export const docsGroups: DocsGroup[] = ['Guide', 'Core', 'Adapters', 'Reference'];

const npm = (pkg: string) =>
  pkg === 'welltaut' ? `${NPM_URL}/welltaut` : `${NPM_URL}/@welltaut/${pkg}`;
const repo = (path: string) => `${GITHUB_URL}/blob/main/${path}`;

export const docsPages: DocsPage[] = [
  {
    slug: 'overview',
    title: 'Overview',
    summary: 'A deterministic rule and expression engine for schema-driven forms.',
    group: 'Guide',
    sections: [
      {
        title: 'What WellTaut is',
        paragraphs: [
          'WellTaut describes a form as data: field paths map to values, rules, validations, visibility conditions, and collections. The engine compiles that description into a dependency graph and recalculates affected fields in a single transaction whenever something changes.',
          'Business logic lives in the schema instead of being duplicated across components. The Angular and React packages only bind controls to paths and display the state the engine produces.',
        ],
        bullets: [
          'Deterministic evaluation: the same schema and values always produce the same result.',
          'Rules are sandboxed expressions evaluated against the blackboard, not arbitrary JavaScript.',
          'Every committed mutation returns a ChangeSet that can be logged, persisted, or replayed.',
          'Authoring schemas carry a version and UI metadata, so stored state can be migrated.',
        ],
      },
      {
        title: 'How a form is built',
        bullets: [
          'Author a schema: each path declares a value, rule, validations, visibility, or collection.',
          'Compile it: the engine validates expressions, resolves dependencies, and seeds initial values.',
          'Render it: the adapter binds inputs to paths and reads errors and visibility from the engine.',
          'Use dispatch() for one edit or batch() for several. The engine evaluates affected calculations when read or at commit.',
          'Persist it: exportState() and importState() round-trip values, row keys, and schema version.',
        ],
        code: `import { CommandOrigin, CommandType, WtEngine } from '@welltaut/core';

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
engine.getBlackboard().get('total'); // { kind: 'value', value: 300 }`,
      },
      {
        title: 'Packages',
        paragraphs: ['Install the core engine and exactly one adapter for your UI framework.'],
        links: [
          {
            label: '@welltaut/core',
            href: npm('core'),
            description:
              'Engine, parser, dependency graph, BigInt precision, validation, history, and migrations.',
          },
          {
            label: 'welltaut',
            href: npm('welltaut'),
            description: 'Unscoped convenience package re-exporting @welltaut/core.',
          },
          {
            label: '@welltaut/json-schema',
            href: npm('json-schema'),
            description:
              'Closed Draft 2020-12 JSON Schema compiler and bounded complete-instance checker.',
          },
          {
            label: '@welltaut/angular',
            href: npm('angular'),
            description:
              'Angular 22 Signal Forms adapter, components, services, history, and field registry.',
          },
          {
            label: '@welltaut/react',
            href: npm('react'),
            description:
              'React 18 and 19 hooks, form context, history, and headless field, node, and collection primitives.',
          },
        ],
      },
      {
        title: 'Where to go next',
        links: [
          {
            label: 'Getting started',
            href: '/docs/getting-started',
            description: 'Install and compile your first schema.',
          },
          {
            label: 'Core engine',
            href: '/docs/core',
            description:
              'Schema format, transactions, precision, validation, collections, and history.',
          },
          {
            label: 'Angular adapter',
            href: '/docs/angular',
            description: 'Signal Forms setup, history service, and components.',
          },
          {
            label: 'React adapter',
            href: '/docs/react',
            description: 'Hooks, context, history, and headless primitives.',
          },
        ],
      },
    ],
  },
  {
    slug: 'getting-started',
    title: 'Getting started',
    summary: 'Install the packages and compile your first schema.',
    group: 'Guide',
    sections: [
      {
        title: 'Requirements',
        bullets: [
          'Core, welltaut, @welltaut/json-schema, and React support Node.js ^22.12.0, ^24.15.0 or ^26.0.0. Angular requires at least 22.22.3 on the Node 22 line.',
          'Use Node.js 24 or 26 and pnpm 11 for the workspace. npm and yarn work for consuming the published packages.',
          'Angular 22 (^22.0.0) for the Angular adapter, React 18 or 19 (^18.0.0 || ^19.0.0) for the React adapter.',
        ],
      },
      {
        title: 'Install the core',
        paragraphs: [
          'Use the next tag for the 0.3 alpha prerelease. Install Core and any companion packages from the same release.',
        ],
        code: `# pnpm
pnpm add @welltaut/core@next

# npm
npm install @welltaut/core@next

# yarn
yarn add @welltaut/core@next`,
      },
      {
        title: 'Add an adapter',
        paragraphs: [
          'Pick the adapter that matches your UI framework. Each adapter page starts with its own install command and a complete setup example.',
        ],
        links: [
          {
            label: 'Angular adapter',
            href: '/docs/angular',
            description: 'Signal Forms services, history, wt-form, wt-node, and collections.',
          },
          {
            label: 'React adapter',
            href: '/docs/react',
            description: 'WtForm, WtField, WtCollection, WtNode, and hooks.',
          },
        ],
      },
      {
        title: 'Define a schema',
        paragraphs: [
          'A plain core schema is a map of paths to field definitions. Values seed the blackboard, rules derive other paths, and validations attach messages.',
        ],
        code: `const schema = {
  price: { value: 100 },
  qty: { value: 2 },
  total: { rule: 'price * qty' },
  note: {
    value: '',
    validations: [{ rule: 'required', message: 'Add a note' }],
  },
};`,
      },
      {
        title: 'Compile and mutate',
        paragraphs: [
          'compile() resolves dependencies and evaluates the initial state. Use dispatch() for one change or batch() to group several changes into one ChangeSet.',
        ],
        code: `import { CommandOrigin, CommandType, WtEngine, WtValidation } from '@welltaut/core';

const engine = new WtEngine();
const validation = new WtValidation(engine);
engine.compile(schema);

engine.batch((dispatch) => {
  dispatch({ type: CommandType.SetValue, path: 'price', payload: 120, origin: CommandOrigin.User });
  dispatch({ type: CommandType.SetValue, path: 'qty', payload: 4, origin: CommandOrigin.User });
});

engine.getBlackboard().get('total'); // { kind: 'value', value: 480 }
validation.validateAll(); // one ValidationResult per validated field path`,
      },
      {
        title: 'Run the demos',
        paragraphs: [
          'The repository contains an invoice demo for each adapter. Both read the same authoring schema.',
        ],
        code: `pnpm install
pnpm run demo:angular # http://localhost:4200
pnpm run demo:react   # http://localhost:4201`,
      },
    ],
  },
  {
    slug: 'core',
    title: 'Core engine',
    summary:
      'Schema compilation, transactions, precision, rules, validation, collections, history, and migrations.',
    group: 'Core',
    sections: [
      {
        title: 'Schema format',
        paragraphs: [
          'An authoring schema adds a version and UI metadata to the flat core schema. SchemaTransform converts it into a core schema, a UI schema, and a bidirectional path map. WtEngine.compile() accepts either form directly.',
          'Authoring field names cannot contain dots or brackets. A flat WtSchema can use dotted paths and concrete row fields such as items[0].price. Literal brackets, padded indices such as items[01].price and standalone row paths such as items[0] are invalid declarations.',
        ],
        code: `const authoring = {
  version: '1.0',
  fields: {
    customerName: {
      type: 'text',
      value: '',
      ui: { label: 'Customer' },
      validations: [{ rule: 'required', message: 'Customer is required' }],
    },
    price: { type: 'number', value: 100, ui: { label: 'Price' } },
    qty: { type: 'number', value: 2, ui: { label: 'Quantity' } },
    total: { type: 'computed', rule: 'price * qty' },
    items: {
      type: 'collection',
      collection: {
        itemSchema: {
          version: '1.0',
          fields: { description: { type: 'text', value: '' } },
        },
      },
    },
  },
};`,
      },
      {
        title: 'Compiling',
        paragraphs: [
          'Compilation checks calculation, visibility and validation expressions before the first collection row exists. It stops at the first error. Use lintSchema() on a flat schema to collect static errors and warnings together.',
          'Register custom functions before compiling. Named validators can be registered or replaced later. Calling compile() while a batch() transaction is open throws WtProtocolError with WT_RECOMPILE_INSIDE_BATCH.',
        ],
        bullets: [
          'Use compile(schema, { schemaVersion }) to stamp exports.',
          'To add missing fields later, pass { allowUnresolvedDependencies: true } to compile() and lintSchema(). Both still check syntax, cycles and row scope.',
          'Use isCompiled() to check for an active schema. Read it with getSchema() and getSchemaVersion().',
        ],
        code: `import { ArityKind, WtEngine, lintSchema } from '@welltaut/core';

const engine = new WtEngine();
engine.registerFunction('DOUBLE', { kind: ArityKind.Exact, count: 1 }, ([value]) => Number(value) * 2);
const schema = { price: { value: 12 }, total: { rule: 'DOUBLE(price)' } };
const report = lintSchema(schema);
if (report.ok) engine.compile(schema, { schemaVersion: '1.0' });`,
      },
      {
        title: 'Values and transactions',
        paragraphs: [
          'Mutations go through typed ActionCommand objects. dispatch() runs a single command and batch() groups commands into one atomic transaction so subscribers receive a single ChangeSet. Nested batch() calls push savepoints: if an inner batch throws and the outer batch catches it, only the inner frame rolls back, and only the outermost batch commits and emits.',
          'SetValue suppresses no-op writes when the incoming value already matches the current value, and a batch with no value or schema changes leaves history alone. A schema-only edit can update history and field subscriptions without a state ChangeSet. A batch can update many prices and calculate the sum once at commit. Use explain(path) or the plugin view for staged results. The public blackboard shows committed values.',
          'Calling dispatch() from a subscriber queues a separate transaction and returns an empty ChangeSet. The engine reports a failed queued command to onQueuedDispatchError(command, error) or the logger and runs the remaining commands in order. Calling batch(), execute(), preview(), withPreview(), compile(), importState(), removeItemByKey(), moveItemByKey(), undo(), or redo() during emit() throws WtProtocolError with REENTRANT_TRANSACTION.',
        ],
        bullets: [
          'dispatch(command): send one ActionCommand; queues in bounded FIFO order if called during emit().',
          'batch(fn) and execute(commands): run commands atomically with nested savepoint rollback support and incremental ChangeSet.visibilityChanges.',
          'preview(commands) returns a sparse ChangeSet and rolls back the scenario.',
          'withPreview(commands, project) reads unchanged fields, projected values and new rows before rollback.',
          'isInTransaction() and isEmitting(): inspect active transaction and subscriber emit state.',
          '0.3.0-alpha.1 writes V2 snapshots with row order and container presence. V2 keeps missing inputs absent. V1 applies defaults. Set applyDefaults explicitly to override either behavior.',
          'subscribe(listener): observe committed ChangeSets; returns an unsubscribe function.',
          'getBlackboard() returns ReadonlyBlackboard (get and snapshot), and explain(path) inspects raw value and error nodes, dependencies, visibility, and validations.',
        ],
        code: `import { CommandOrigin, CommandType } from '@welltaut/core';

const unsubscribe = engine.subscribe((changeSet) => {
  console.log(changeSet.changes, changeSet.errors);
});

engine.batch((dispatch) => {
  dispatch({ type: CommandType.SetValue, path: 'qty', payload: 5, origin: CommandOrigin.User });
  try {
    engine.batch((innerDispatch) => {
      innerDispatch({ type: CommandType.SetValue, path: 'price', payload: 999, origin: CommandOrigin.User });
      throw new Error('rollback inner savepoint only');
    });
  } catch {
    // outer batch still commits qty = 5
  }
});

unsubscribe();`,
      },
      {
        title: 'Projecting a scenario',
        paragraphs: [
          'After calculations and hidden resets finish, withPreview() calls project(view, changeSet). Use view.getValue(path), view.explain(path), view.isFieldVisible(path) and view.getCollectionRows(path) to read the scenario. React exposes wt.engine.withPreview(). Angular exposes WtEngineService.withPreview().',
          'Return the data synchronously. The view expires when the callback returns or throws. Later reads fail with WT_NO_ACTIVE_TRANSACTION. Returning a promise or thenable throws WT_INVALID_COMMAND. Core always rolls back and publishes no changes.',
        ],
        code: `import { CommandType, WtEngine } from '@welltaut/core';

const engine = new WtEngine();
engine.compile({
  items: { collection: { itemSchema: { price: { value: 0 } } } },
  total: { rule: 'SUM(items[*].price)' },
});

const scenario = engine.withPreview(
  [{ type: CommandType.AppendItem, path: 'items', payload: { price: 25 } }],
  (view) => ({
    total: view.explain('total').value,
    rows: view.getCollectionRows('items'),
  }),
);`,
      },
      {
        title: 'Rules and functions',
        paragraphs: [
          'Rules are expressions over paths. They support arithmetic, comparisons, boolean operators, string literals, strict boolean ternary cond ? a : b conditionals, and a fixed set of built-in functions. Custom functions must be registered before compile().',
          'In 0.3.0-alpha.1, MATCH(text, pattern) uses the same bounded search as testPattern. Check stored patterns with checkPattern. Lookaround and lazy quantifiers are unsupported. Invalid literals fail compilation or patching. Dynamic errors include patternProblem.',
          'Patterns allow 200 UTF-16 units, 16 nested groups and repeat bounds up to 100. Each search allows 16,384 input units and 1,048,576 work units. Limit rows, rule evaluations and requests separately.',
        ],
        table: {
          columns: ['Function', 'Arity', 'Purpose'],
          rows: [
            ['ABS', '1', 'Absolute value'],
            ['MIN / MAX', '1+', 'Minimum or maximum; supports collection wildcards'],
            ['ROUND', '2 to 3', 'Round at an explicit scale. Decimal rules accept an optional rounding mode'],
            ['DECIMAL', '1', 'Interpret decimal text within an exact rule'],
            ['TO_NUMBER', '1', 'Explicitly convert an exact decimal value to a JavaScript number'],
            ['SUM / COUNT / AVG', '1+', 'Aggregate arguments or a collection wildcard'],
            ['IF', '3', 'Lazy conditional branch IF(condition, whenTrue, whenFalse)'],
            ['COALESCE / IS_NULL', '1+ / 1', 'First non-null value and null check'],
            [
              'SUM_IF / COUNT_IF / ANY / ALL',
              '2 or 3',
              'Filtered aggregates binding $item over arrays',
            ],
            [
              'TEXT / UPPER / LOWER',
              '1',
              'Explicit scalar-to-string conversion and ASCII/Unicode casing',
            ],
            ['LEN / TRIM / MATCH', '1, 1, 2', 'String length, trimming, and regex match'],
            [
              'DATE_DIFF / DATE_ADD / TODAY',
              '2, 2, 0',
              'UTC ISO date difference, day addition, and ISO date for today from the configured clock and timeZone',
            ],
            ['SQRT / POWER / MOD / CEIL / FLOOR', '1 or 2', 'Standard math operations'],
            [
              'CONCAT / CONTAINS',
              '1+ / 2',
              'String concatenation and substring or array membership checks',
            ],
          ],
        },
        code: `const schema = {
  items: {
    collection: { itemSchema: { amount: { value: 0 } } },
  },
  subtotal: { rule: 'SUM(items[*].amount)' },
  shipping: { rule: 'IF(subtotal > 500, 0, 25)' },
  total: { rule: 'subtotal + shipping' },
};`,
      },
      {
        title: 'Precision and rounding',
        paragraphs: [
          'Decimal fields accept canonicalizable strings and expose canonical strings. Set EngineOptions.decimal to bound precision and choose the division scale and rounding mode. Use DECIMAL(text) to parse exact numbers in a rule, TO_NUMBER(value) for explicit number conversion, and roundFixed() for display. Use canonicalDecimal() to normalize external input and migrateLegacyDecimalState() for older snapshots. UnroundedDecimalDivision flags implicit rounding.',
          'canonicalDecimal(text, options?) returns a canonical decimal string. DecimalOptions controls digit, scale and exponent limits, division scale and rounding. Invalid input or arithmetic overflow raises DecimalError in the standalone helper.',
          'Use parseNumericDraft(raw, { exact: true }) to distinguish empty, incomplete, invalid and accepted text. Pass a normalize callback using normalizeNumericText(raw, separator) to translate Arabic digits and a chosen decimal separator.',
        ],
        bullets: [
          'roundFixed(value, fractionDigits, mode?): rounds a number or decimal string to exact fixed fractional places.',
          'roundSignificant(value, sigFigs, mode?): rounds a number or decimal string to exact significant figures.',
          'RoundingMode: named modes HalfUp (default), HalfEven, Floor, and Ceil.',
        ],
        code: `import { RoundingMode, roundFixed, roundSignificant } from '@welltaut/core';

roundFixed(1.005, 2); // '1.01'
roundFixed(2.5, 0, RoundingMode.HalfEven); // '2'
roundSignificant(1234.56, 3); // '1230'`,
      },
      {
        title: 'Validation',
        paragraphs: [
          'WtValidation composes around any WtEngine to evaluate synchronous validation rules and merge resolved async validation results. Built-in rules cover required, requiredTrue, and email; any other expression can reference value to validate the field itself, and a named validator can be registered before or after compilation.',
          'AsyncValidationService auto-registers with WtValidation when constructed. It cancels stale in-flight checks automatically using a monotonic per-path epoch on commit, undo, redo, compile, or destroy, and notifies validation listeners directly without emitting state ChangeSets or mutating history.',
        ],
        bullets: [
          'validateAll(), validateField(path), validateFieldValue(path, value), validatePaths(paths), and validateSubtree(prefix): run synchronous validation checks.',
          'getValidationStatus(paths?) reports live readiness and pending work. Use getValidationSummary() to wait for pending validators before submit.',
          'registerValidators(entries) installs [name, callback] pairs together. If a trimmed name repeats, the last callback wins. Batch subscribers see only committed results.',
          'setDraft(path, { text, message }) records a rejected edit and blocks submission without replacing the committed value. Pass undefined to clear it.',
          'withValidationSummary(consume) waits for pending work and calls consume with the current summary in the same turn. Check summary.ready before submitting.',
          'getValidationState(path) and getFieldSlice(path): read cached per-field state and validation slices.',
          'subscribeToValidations(listener): react to sync and async validation changes.',
          'AsyncValidationService: debounced async validators with AbortController cancellation, execution timeoutMs enforcement (default 5000ms), and automatic epoch invalidation.',
        ],
        code: `import { AsyncValidationService, WtEngine, WtValidation } from '@welltaut/core';

const engine = new WtEngine();
const validation = new WtValidation(engine);
validation.registerValidator('iban', (value) => /^[A-Z]{2}\\d{2}/.test(String(value)));
engine.compile({
  iban: {
    value: '',
    validations: [
      { rule: 'required', message: 'IBAN is required' },
      { rule: 'iban', message: 'Enter a valid IBAN' },
      { rule: 'LEN(value) > 8', message: 'IBAN is too short' },
    ],
  },
});

// Auto-registers with validation and invalidates stale async results by epoch
const asyncValidation = new AsyncValidationService(validation);
const summary = await validation.getValidationSummary();`,
      },
      {
        title: 'Collections',
        paragraphs: [
          'A collection owns an item schema. Appending uses the next slot after the highest live index. Moving a stable key changes its display position. Numeric paths, wildcard order and the indices of surviving rows stay fixed.',
          'Opt in with positionBindings: true to read $position or $parent.position in a rule. Observe orderChangedPaths even on a commit with no field changes.',
          'A row reads siblings by name and its own index through $index or $item.index. Use $parent.rate for the enclosing rate and $parent2.rate for the next ancestor. In a top-level row, $parent.rate can read the root rate.',
          'Declare price once in the item schema. Use SUM(items[*].price) in a rule. To introduce another row scope, declare a nested collection with its own item schema.',
          'Row indices require a real row at the requested level. $parent.index requires two nested collections and $parent2.index requires three. Compilation, metadata patches and linting reject out-of-scope indices.',
        ],
        bullets: [
          'appendItem(collectionPath, overrides?): append a row and assign a stable row key.',
          'removeItem(collectionPath, index) and removeItemByKey(collectionPath, rowKey): delete a row by index or key.',
          'getCollectionRows(collectionPath) returns rows in numeric index order.',
          'getPresentationRows(collectionPath) returns a frozen snapshot in display order.',
          'moveItemByKey(collectionPath, key, toPosition) moves a row to a final zero-based position.',
          'getCollectionRowKey(collectionPath, index) and resolveCollectionPath(collectionPath, rowKey, fieldName): resolve stable keys to concrete paths.',
        ],
        code: `engine.appendItem('items', { description: 'Consulting', amount: 400 });
engine.appendItem('items', { description: 'Design', amount: 250 });

const rows = engine.getCollectionRows('items');
engine.moveItemByKey('items', rows[1].key, 0);
const display = engine.getPresentationRows('items');
const descPath = engine.resolveCollectionPath('items', display[0].key, 'description');
engine.getBlackboard().get(descPath);
engine.removeItemByKey('items', rows[1].key);`,
      },
      {
        title: 'History',
        paragraphs: [
          'EngineHistory stores compact deltas for values and moves. Full checkpoints retain collection row keys and runtime declarations, so undo and redo also restore metadata patches and dynamically added fields. Attach history once or subscribe through an adapter.',
          'Use history.migrate(policy, recompile?) for schema upgrades. Choose a clear policy for a new baseline or transform checkpoints to preserve undo and redo. The optional callback recompiles synchronously. Run undo and redo outside a batch.',
        ],
        code: `import { CommandOrigin, CommandType, EngineHistory } from '@welltaut/core';

const history = new EngineHistory(engine);
history.attach();

engine.dispatch({ type: CommandType.SetValue, path: 'qty', payload: 5, origin: CommandOrigin.User });
history.undo(); // restores previous value and exact collection row keys
history.redo(); // reapplies the change
history.clear();`,
      },
      {
        title: 'Migrations',
        paragraphs: [
          'Use applyMigrations() to upgrade a versioned snapshot. Rename legacy keys with literal brackets in both the schema and the saved data. For example, rename rates[USD].items to an unused path such as usdRates.items. Import skips malformed paths.',
          'After renaming, run migrateLegacyDecimalState(snapshot, targetSchema, options?) to convert older numeric Decimal inputs to strings before import.',
        ],
        code: `import { applyMigrations, ensureDefault, renamePath } from '@welltaut/core';

const result = applyMigrations(exportedState, targetSchema, '2.1', [
  { from: '1.0', to: '2.0', migrate: (state) => renamePath(state, 'oldPrice', 'price') },
  { from: '2.0', to: '2.1', migrate: (state) => ensureDefault(state, 'currency', 'USD') },
]);

engine.importState(result.state);`,
      },
      {
        title: 'Building a framework adapter',
        paragraphs: [
          'Import the typed adapter contract from @welltaut/core/adapter. The same helpers serve React, Angular and custom integrations such as Vue, Svelte or Solid.',
          'getAdapterSnapshot(engine, validation?) and subscribeAdapter(engine, listener, validation?) observe committed state, schema, validation and draft counters in one frozen snapshot. Previews and rolled-back batches leave it intact.',
          'subscribeToDraftChanges(validation, listener) emits FieldDraftChange edits and resets. A reset with schemaOnly marks a silent schema change. subscribeToEditReset(validation, path, listener) clears local formatting for one editor. Both return unsubscribe functions.',
          'Read live validator membership through hasValidationRule(). Use rebindOwnedHistory() after an exact restore or an engine replacement. Use migrateHistoryToEngine() when a synchronous migration can return a new engine.',
        ],
        code: `import { subscribeToEditReset } from '@welltaut/core/adapter';

const unsubscribe = subscribeToEditReset(validation, 'amount', clearLocalText);
// During component teardown
unsubscribe();`,
      },
      {
        title: 'Protocol errors and error codes',
        paragraphs: [
          'Protocol and lifecycle violations throw WtProtocolError carrying a documented ErrorCode from the exported ErrorCode constant. Evaluation errors are stored as error nodes on the blackboard and reported in ChangeSet.errors.',
        ],
        table: {
          columns: ['Code', 'Meaning'],
          rows: [
            ['COMPILE_INVALID_SYNTAX', 'An expression could not be parsed'],
            ['COMPILE_CYCLE_DETECTED', 'Rules form a circular dependency'],
            ['COMPILE_UNDEFINED_IDENTIFIER', 'A rule references an unknown path'],
            [
              'COMPILE_INVALID_METADATA',
              'Invalid collection metadata, schema reference, field key, or PATCH_METADATA payload',
            ],
            ['EVAL_UNDEFINED_RUNTIME_VALUE', 'A referenced path has no value at evaluation time'],
            ['EVAL_TYPE_MISMATCH', 'An operand or argument has the wrong type'],
            ['EVAL_DIVISION_BY_ZERO', 'Division or modulo by zero'],
            ['EVAL_NULL_ACCESS', 'Member or index access attempted on null'],
            ['EVAL_OUT_OF_BOUNDS', 'Array index is outside collection or array bounds'],
            ['EVAL_UNKNOWN_FUNCTION', 'The function name is not registered'],
            ['EVAL_INVALID_ARGUMENTS', 'Wrong argument count passed to a function'],
            ['EVAL_INVALID_ARGUMENT', 'Built-in received a domain-invalid value'],
            ['EVAL_NULL_OPERAND', 'Numeric operator or ordered comparison received null'],
            ['EVAL_NUMERIC_OVERFLOW', 'Evaluation produced NaN or Infinity'],
            ['PARSE_MAX_DEPTH_EXCEEDED', 'Expression nesting exceeded MAX_EXPRESSION_DEPTH'],
            ['MAX_DERIVATION_PASSES_EXCEEDED', 'Plugin deriveCommands exceeded 10 passes'],
            [
              'REENTRANT_TRANSACTION',
              'Forbidden mutation called during emit(), or re-entrant dispatch() exceeded max queue depth',
            ],
            [
              'HISTORY_SCHEMA_VERSION_MISMATCH',
              'Undo or redo hit a snapshot from another schema version',
            ],
            ['WT_UNDO_INSIDE_BATCH', 'EngineHistory.undo() was called while a batch() was open'],
            ['WT_REDO_INSIDE_BATCH', 'EngineHistory.redo() was called while a batch() was open'],
            ['WT_RECOMPILE_INSIDE_BATCH', 'WtEngine.compile() was called while a batch() was open'],
            ['WT_ENGINE_NOT_COMPILED', 'Engine or history operation called before compile()'],
            [
              'WT_UNSUPPORTED_STATE_VERSION',
              'importState() received an unsupported snapshot version',
            ],
            [
              'WT_SCHEMA_VERSION_MISMATCH',
              'importState() received a mismatched defined schemaVersion without allowSchemaVersionMismatch',
            ],
            ['WT_TRANSACTION_ALREADY_ACTIVE', 'Transaction begin() called while already active'],
            [
              'WT_NO_ACTIVE_TRANSACTION',
              'Transaction operation called without an active transaction',
            ],
            ['WT_READONLY_BLACKBOARD', 'Direct mutation attempted on read-only public blackboard'],
            [
              'WT_COLLECTION_LIMIT_EXCEEDED',
              'Collection row count or sparse index exceeded EngineLimit / EngineOptions bounds',
            ],
            [
              'WT_MAX_DERIVED_COMMANDS_EXCEEDED',
              'Cumulative plugin deriveCommands() emissions exceeded maxDerivedCommands in one transaction',
            ],
            ['WT_REGISTRY_FROZEN', 'Function registration attempted after compile()'],
            ['WT_DUPLICATE_FUNCTION', 'Function name was registered more than once'],
            ['WT_INVALID_VALIDATOR_NAME', 'Validator registered with an empty name'],
            ['WT_MIGRATION_ERROR', 'Invalid migration steps, target field path or legacy Decimal input'],
            ['WT_INVALID_SCHEMA_VERSION', 'Authoring schema version is missing or blank'],
            ['WT_INVALID_TIME_ZONE', 'Invalid IANA time zone passed in EngineOptions.timeZone'],
            ['WT_INVALID_COMMAND', 'Invalid command path, payload, value or imported state structure'],
            [
              'WT_PREVIEW_VALIDATOR',
              'Staged custom validator threw, returned a thenable, or accessed the live engine during preview',
            ],
            [
              'WT_READONLY_COMPUTED_FIELD',
              'Attempted to write or mutate a rule-bearing computed field',
            ],
          ],
        },
      },
    ],
  },
  {
    slug: 'angular',
    title: 'Angular adapter',
    summary: 'Signal Forms services, history, form host, nodes, collections, and custom renderers.',
    group: 'Adapters',
    sections: [
      {
        title: 'Install',
        paragraphs: ['Install the engine and the Angular adapter from the next tag.'],
        code: `# pnpm
pnpm add @welltaut/core@next @welltaut/angular@next

# npm
npm install @welltaut/core@next @welltaut/angular@next

# yarn
yarn add @welltaut/core@next @welltaut/angular@next`,
      },
      {
        title: 'Provide the form',
        paragraphs: [
          'provideWtForm() registers a form-scoped WtEngineService, WtFormService, and WtHistoryService. Put it in the providers of the component that declares <wt-form> so each form gets its own isolated engine and undo history. For headless or custom design-system UIs, provideWtEngine(schema, options) binds WT_SCHEMA (accepting either WtSchema or AuthoringSchema) and WT_COMPILE_OPTIONS so WtEngineService compiles automatically on construction, and provideWtHistory() adds form-scoped undo and redo. Forward EngineOptions (defaultPrecision, clock, timeZone, idGenerator, onTrace, onQueuedDispatchError) through provideWtEngineOptions() or options.engineOptions.',
          'Register domain functions, custom validators, and plugins declaratively with composable multi-providers (provideWtFunctions, provideWtValidators, provideWtPlugins). Plugins accept WtPluginInput (WtPlugin or () => WtPlugin); pass plugin factories when replacing engineOptions on a live service. WtEngineService applies functions before compile() freezes the function registry. Add provideWtTextResolver() with a plain object or signal-backed injectable service for reactive i18n in built-in components. The runtime entrypoint ships partial Ivy metadata for Angular 22 AOT builds, and provider helpers use factory providers so they also work in Vitest and Node test environments without the Angular Linker.',
        ],
        code: `import { Component } from '@angular/core';
import {
  provideWtEngine,
  provideWtForm,
  provideWtFunctions,
  provideWtHistory,
  provideWtPlugins,
  provideWtTextResolver,
  provideWtValidators,
} from '@welltaut/angular/runtime';

@Component({
  standalone: true,
  providers: [
    ...provideWtForm(),
    provideWtFunctions(domainFunctions),
    provideWtValidators(domainValidators),
    provideWtPlugins(domainPlugins),
    provideWtTextResolver(AppI18nService),
  ],
  template: '<wt-form [schema]="schema" />',
})
export class OrderFormComponent {
  schema = orderSchema;
}

// Headless provider alternative (auto-compiles WtSchema or AuthoringSchema):
// providers: [
//   ...provideWtEngine(orderSchema, { schemaVersion: '1.2.0' }),
//   provideWtHistory(),
//   provideWtFunctions(domainFunctions),
// ]`,
      },
      {
        title: 'Form host and nodes',
        paragraphs: [
          'wt-form compiles the schema, hosts the Signal Form, and emits formReady, valueChange, statusChange, submitted, and invalidSubmit. wt-node renders a path recursively: object groups, collections, leaf controls, or computed displays. With no projected layout, wt-form renders the full schema tree automatically.',
        ],
        bullets: [
          'wt-node handles nesting by level and respects engine visibility rules.',
          'wt-field renders one control and resolves the field from the schema by fieldName.',
          'wt-field-shell supplies labels, required indicators, hints, and error messages.',
          'wt-collection renders a paginated table keyed by stable core row keys with add, remove, and clear actions.',
          '[wtVisibility] hides projected content using a visibility rule.',
        ],
        code: `<wt-form [schema]="schema">
  <wt-node path="customerName" />
  <wt-node path="items" />
</wt-form>

<wt-field fieldName="customerEmail" />
<wt-collection collectionPath="items" />`,
      },
      {
        title: 'Engine state and collections in components',
        paragraphs: [
          'WtEngineService exposes signal selectors and core-backed collection row-key helpers, so components never read blackboard nodes directly. collectionRowKeys(collectionPath) returns a cached Signal per collection path using structural array equality so unrelated field edits do not recompute row lists.',
        ],
        bullets: [
          'selectValue(), selectNumber(), selectString(), and selectBoolean(): reactive selectors bound to field paths.',
          'selectFieldSlice(path): O(1) field-scoped Signal backed by core getFieldSlice() with Object.is equality.',
          'getUiSchema(), resolveUiField(path), selectValidationStatus(), and getValidationSummary(): authoring UI metadata and merged validation access directly on WtEngineService.',
          'collectionRowKeys(collectionPath): cached Signal of stable row keys for @for tracking.',
          'rowKeyAt(collectionPath, index) and fieldPathForRowKey(collectionPath, rowKey, prop): map row keys to field paths.',
          'removeByKey(collectionPath, rowKey) and clearCollection(collectionPath): transactional row mutations.',
          'registerFunction(), registerValidator(), registerPlugin(), provideWtFunctions(), provideWtValidators(), provideWtPlugins(), and provideWtTextResolver(): modular domain and i18n extension hooks.',
          'WtFormService.schemaVersion: reactive signal incremented whenever the form recompiles or re-initializes.',
        ],
        code: `readonly subtotal = this.engine.selectString('subtotal');
readonly customer = this.engine.selectString('customerName');
readonly itemKeys = this.engine.collectionRowKeys('items');

itemDescPath(rowKey: string): string {
  return this.engine.fieldPathForRowKey('items', rowKey, 'description');
}

removeRow(rowKey: string): void {
  this.engine.removeByKey('items', rowKey);
}`,
      },
      {
        title: 'History',
        paragraphs: [
          'WtHistoryService wraps core EngineHistory with reactive computed() signals (canUndo, canRedo, depth) and automatic DestroyRef cleanup. It is registered by provideWtForm() or standalone provideWtHistory(), listens for compile and state events at construction time, and reattaches automatically when the schema recompiles.',
          'Call WtHistoryService.migrate(policy, recompile?) when changing schemas. The service follows a replacement engine even when the callback throws after the swap.',
          'Outside an Angular injection context, instantiate it headlessly with new WtHistoryService(engineService). Exact collection row keys are restored across undo, redo, applyMigrations(), and importState().',
        ],
        code: `import { inject } from '@angular/core';
import { WtHistoryService } from '@welltaut/angular/runtime';

// Inside a component under provideWtForm():
protected readonly history = inject(WtHistoryService);
// Template: [disabled]="!history.canUndo()" (click)="history.undo()"

// Headless usage outside DI:
const headlessHistory = new WtHistoryService(engineService);`,
      },
      {
        title: 'Validation',
        paragraphs: [
          'WtFormService bridges Core validateFieldValue() results into Signal Forms errors, mapping required, requiredTrue, and email violations to built-in Signal Forms error kinds. Marking the form touched reveals errors without discarding the engine result.',
          'Numeric inputs use type="text" with inputmode="decimal" or inputmode="numeric" for integers. createWtNumericEditor(service, path, options?) lets a custom control preserve incomplete text and submit canonical Decimal strings.',
          'WtEngineService.withValidationSummary(consume) waits for async validators before consuming the current summary. It returns null without a validation runtime.',
        ],
        bullets: [
          'metadata(REQUIRED) drives the asterisk in field shells.',
          'Warning-severity rules do not invalidate a field.',
          'A failing visibility rule hides the field. WtFormService.hasError(path) and getErrors(path) expose wtEval immediately on editable and computed fields. A successful false result clears the error while keeping the field hidden.',
          'setReadonly() and setDisabled() switch the whole form state and gate wt-form submit handling.',
        ],
      },
      {
        title: 'Custom renderers',
        paragraphs: [
          'provideWtFieldRenderers() maps a field type or a ui.component name to a component. The registry resolves the renderer before falling back to the built-in control.',
        ],
        code: `@Component({
  providers: [
    ...provideWtForm(),
    ...provideWtFieldRenderers({ currency: CurrencyFieldComponent }),
  ],
  template: '<wt-form [schema]="schema" />',
})
export class OrderFormComponent {}`,
      },
      {
        title: 'Entry points',
        bullets: [
          '@welltaut/angular: schema transform types and SchemaTransform re-exports (zero @angular/* runtime imports).',
          '@welltaut/angular/runtime: partial Ivy AOT compiled WtEngineService, WtFormService, WtHistoryService, WtFieldRegistryService, WT_SCHEMA, WT_COMPILE_OPTIONS, WT_ENGINE_OPTIONS, WT_FUNCTIONS, WT_VALIDATORS, WT_PLUGINS, WT_TEXT_RESOLVER, provideWtEngine(), provideWtEngineOptions(), provideWtHistory(), provideWtFunctions(), provideWtValidators(), provideWtPlugins(), provideWtTextResolver(), provideWtForm(), provideWtFieldRenderers(), createWtNumericEditor(), components, and directives.',
          '@welltaut/angular/schema-transform: the transform entry point on its own.',
          'Import @welltaut/angular/styles.css once to use the optional component styles.',
        ],
      },
    ],
  },
  {
    slug: 'react',
    title: 'React adapter',
    summary: 'Hooks, history, form context, and headless field, node, and collection primitives.',
    group: 'Adapters',
    sections: [
      {
        title: 'Install',
        paragraphs: ['Install the engine and the React adapter from the next tag.'],
        code: `# pnpm
pnpm add @welltaut/core@next @welltaut/react@next

# npm
npm install @welltaut/core@next @welltaut/react@next

# yarn
yarn add @welltaut/core@next @welltaut/react@next`,
      },
      {
        title: 'Form setup',
        paragraphs: [
          'To load the optional design tokens, import @welltaut/react/styles.css for its side effects in a CSS-aware bundler.',
          'WtForm compiles the schema, creates one engine, and shares a stable WtEngineContext alongside WtTextResolverContext and WtFormContext so built-in WtField, WtCollection, WtNode, and useWtHistory consumers do not re-render when unrelated fields change. Pass an optional textResolver prop for reactive i18n of labels, hints, validation messages, and option labels. It renders the form element and calls onValidSubmit only after validation succeeds, including any pending async validators. Use onInvalidSubmit to inspect field errors, or render subtrees recursively with WtNode.',
        ],
        code: `import { WtField, WtForm, WtNode } from '@welltaut/react';

<WtForm
  schema={invoiceSchema}
  onValidSubmit={(wt) => save(wt.exportState())}
  onInvalidSubmit={(_wt, summary) => console.log(summary.errorsByPath)}
>
  <WtField path="customerName" />
  <WtNode path="billingAddress" />
  <button type="submit">Save</button>
</WtForm>`,
      },
      {
        title: 'Fields and nodes',
        paragraphs: [
          'WtField is a controlled input bound to one path. It reads the authoring field for type, label, options, required state, and error text, and accepts overrides for common cases. WtNode renders any schema subtree recursively, handling nested object groups, collections, and leaf fields while respecting visibility rules.',
        ],
        bullets: [
          'WtField props: path, type, label, options, rows, renderer, and showErrorsOnTouchOnly.',
          'WtNode props: path and optional labels ({ add, remove }) for nested collections.',
          'Errors render under the input; showErrorsOnTouchOnly defers them until edit or blur.',
          'A custom renderer receives path, field, engine, uiField, label, type, and options.',
        ],
        code: `<WtField path="customerName" />
<WtField path="invoiceDate" type="date" />
<WtField path="notes" rows={4} />
<WtNode path="items" labels={{ add: 'Add item', remove: 'Delete' }} />`,
      },
      {
        title: 'Collections',
        paragraphs: [
          'WtCollection is headless and backed by core transactional row identity through useWtCollection(). Key rendered rows with row.key, resolve cell paths with resolveFieldPath(row.key, field), and remove rows with removeByKey(row.key). Calling clear() removes all rows in a single atomic batch.',
        ],
        code: `<WtCollection path="items">
  {({ rows, resolveFieldPath, append, removeByKey, clear }) => (
    <>
      <button onClick={() => append({ description: 'New item' })}>Add</button>
      <button onClick={clear}>Clear</button>
      {rows.map((row) => (
        <div key={row.key}>
          <WtField path={resolveFieldPath(row.key, 'description')} label="" />
          <button onClick={() => removeByKey(row.key)}>Remove</button>
        </div>
      ))}
    </>
  )}
</WtCollection>`,
      },
      {
        title: 'Hooks',
        paragraphs: [
          'useWtEngine owns the engine, state, validation and extension registrations. Pass engineOptions, functions, validators and plugins through UseWtEngineOptions or WtForm options. Use WtPluginFactory for engine replacements and React 19 Activity restoration. Changes to options.validators apply in place by trimmed name.',
          'Set options.engineOptions.onQueuedDispatchError to receive the command and error if a queued dispatch fails. Changing this callback keeps the current engine and history.',
          'Call useWtField(wt.engine, path) for field-scoped subscriptions and useWtCollection for stable row keys. useWtEngine and useEngineVersion update on schema-only patches and history replay even when computed values stay equal.',
          'useWtHistory(wt.engine) provides undo and redo. React 19 Activity preserves both stacks and runtime declarations across hide and reveal. Replacing engine options normally starts a new baseline. Call history.migrate(policy, recompile?) for an explicit synchronous schema migration.',
        ],
        code: `import {
  useWtCollection,
  useWtEngine,
  useWtField,
  useWtHistory,
  useWtValidationStatus,
} from '@welltaut/react';

function useInvoice() {
  const wt = useWtEngine(invoiceSchema);
  const customer = useWtField(wt.engine, 'customerName');
  const items = useWtCollection(wt.engine, 'items');
  const history = useWtHistory(wt.engine);
  const status = useWtValidationStatus(wt);
  return { customer, items, history, status };
}`,
      },
      {
        title: 'Validation',
        paragraphs: [
          'useWtValidationStatus(wt, paths?) subscribes to calculation or form readiness. wt.validations contains merged synchronous and resolved async ValidationResult items; a result is valid when errors is empty. For submit handlers with async validators or computation error gating, await wt.validation.getValidationSummary() to inspect { valid, ready, results, errorsByPath, evaluationErrors }.',
        ],
        bullets: [
          'visibility is a map of path to boolean from wt.visibility.',
          'useEngineVersion(), subscribeEngine(), and getEngineSnapshot() power external subscriptions.',
          'Custom validators can be registered before or after compile via wt.registerValidator() or reactive options.validators props.',
        ],
      },
      {
        title: 'Exports',
        bullets: [
          'Hooks: useWtEngine, useWtField, useWtCollection, useWtHistory, useWtValidationStatus, useEngineVersion, subscribeEngine, getEngineSnapshot.',
          'Components and contexts: WtForm, WtField, WtCollection, WtNode, WtEngineContext, useWtEngineContext, WtTextResolverContext, useWtTextResolver, WtFormContext, useWtFormContext.',
          'Types: WtFunctionRegistration, WtPluginFactory, WtPluginInput, WtTextResolver, UseWtEngineOptions, WtEngineContextValue, UseWtEngineResult, UseWtFieldResult, UseWtCollectionResult, WtCollectionRow, UseWtHistoryResult, WtFieldProps, WtCollectionProps, WtCollectionRenderProps, WtNodeProps, WtNodeLabels, renderer types.',
        ],
      },
    ],
  },
  {
    slug: 'api',
    title: 'API reference',
    summary: 'The classes, functions, and entry points you will use most.',
    group: 'Reference',
    sections: [
      {
        title: 'Core exports',
        table: {
          columns: ['Export', 'Responsibility'],
          rows: [
            [
              'WtEngine',
              'Compile schemas, run transactional dispatch/batch/execute/preview/withPreview with nested savepoints and incremental visibilityChanges, manage row-keyed collections, and inspect state',
            ],
            [
              'WtValidation',
              'Register rules with registerValidators(), record rejected edits with setDraft(), check indexed ValidationQuery scopes, project staged validation with withPreview(), and read merged results via getFieldSlice(), getValidationStatus(), getValidationSummary() or withValidationSummary()',
            ],
            [
              'toStructuredData / importStructuredData',
              'Project committed values as frozen domain JSON and import replace or patch documents atomically',
            ],
            ['checkPattern / testPattern', 'Validate and execute bounded Thompson NFA patterns shared with MATCH'],
            ['WtProtocolError', 'Typed protocol error thrown with a documented ErrorCode'],
            ['Evaluator / PrecisionPolicy', 'Evaluate parsed expressions with Standard or exact Decimal arithmetic and check precision across arithmetic chains'],
            ['canonicalDecimal / DecimalOptions / DecimalError', 'Normalize decimal strings, configure arithmetic limits and identify failures'],
            ['parseNumericDraft / normalizeNumericText', 'Classify draft edits and normalize localized digits and separators'],
            ['migrateLegacyDecimalState', 'Upgrade numeric Decimal inputs in a copied snapshot before import'],
            [
              '@welltaut/core/adapter',
              'Committed AdapterSnapshot subscriptions (getAdapterSnapshot, subscribeAdapter), draft/reset hooks, rule membership, and history helpers for framework integrations',
            ],
            [
              'roundFixed / roundSignificant / RoundingMode',
              'Deterministic BigInt decimal and significant-figure rounding helpers',
            ],
            ['SchemaTransform', 'Convert an authoring schema into core and UI schemas'],
            [
              'EngineHistory',
              'Undo and redo compact value deltas and runtime declarations, preserve row keys and upgrade history with migrate(policy, recompile?)',
            ],
            [
              'AsyncValidationService',
              'Auto-registered debounced async validators with AbortController cancellation and epoch invalidation',
            ],
            ['lintSchema', 'Static schema analysis with a list of issues'],
            ['applyMigrations / renamePath / ensureDefault', 'State migration helpers'],
          ],
        },
      },
      {
        title: 'Angular entry points',
        table: {
          columns: ['Entry point', 'Contents'],
          rows: [
            ['@welltaut/angular', 'Schema transform types and re-exports'],
            ['@welltaut/angular/runtime', 'Services, createWtNumericEditor(), history, components, directives and providers'],
            ['@welltaut/angular/schema-transform', 'SchemaTransform on its own'],
          ],
        },
        bullets: [
          'Services: WtEngineService, WtFormService, WtHistoryService (supports headless new WtHistoryService(engineService)), WtFieldRegistryService.',
          'Use WtHistoryService.migrate(policy, recompile?) to upgrade checkpoints. Read visibility failures through WtFormService.hasError() and getErrors().',
          'Engine helpers: withPreview(), moveItemByKey(), registerFunction(), getUiSchema(), resolveUiField(), selectBoolean(), selectFieldSlice(), selectValidationStatus(), getValidationSummary(), withValidationSummary(), collectionRowKeys(path, order?), rowKeyAt(), fieldPathForRowKey(), removeByKey(), clearCollection().',
          'Components and directives: WtFormComponent, WtNodeComponent, WtFieldComponent, WtFieldShellComponent, WtCollectionComponent, WtVisibilityDirective.',
          'Providers and tokens: provideWtForm(), provideWtEngine(schema, options), provideWtEngineOptions(engineOptions), provideWtHistory(), provideWtFunctions(), provideWtValidators(), provideWtPlugins(), provideWtTextResolver(), WT_SCHEMA, WT_COMPILE_OPTIONS, WT_ENGINE_OPTIONS, WT_FUNCTIONS, WT_VALIDATORS, WT_PLUGINS, WT_TEXT_RESOLVER, provideWtFieldRenderers().',
        ],
      },
      {
        title: 'React exports',
        bullets: [
          'Hooks: useWtEngine, useWtField, useWtCollection, useWtHistory, useWtValidationStatus, useEngineVersion, subscribeEngine, getEngineSnapshot.',
          'Components and contexts: WtForm, WtField, WtCollection, WtNode, WtEngineContext, useWtEngineContext, WtTextResolverContext, useWtTextResolver, WtFormContext, useWtFormContext.',
          'Types: WtFunctionRegistration, WtPluginFactory, WtPluginInput, WtTextResolver, UseWtEngineOptions, WtEngineContextValue, UseWtEngineResult, UseWtFieldResult, UseWtCollectionResult, WtCollectionRow, UseWtHistoryResult, WtFieldProps, WtCollectionProps, WtCollectionRenderProps, WtNodeProps, WtNodeLabels, WtCustomFieldRendererProps.',
        ],
      },
      {
        title: 'Built-in functions',
        table: {
          columns: ['Function', 'Arity', 'Purpose'],
          rows: [
            ['ABS', '1', 'Absolute value'],
            ['MIN / MAX', '1+', 'Minimum or maximum, including collection wildcards'],
            ['ROUND', '2 to 3', 'Round at an explicit scale. Decimal rules accept an optional rounding mode'],
            ['DECIMAL', '1', 'Interpret decimal text within an exact rule'],
            ['TO_NUMBER', '1', 'Explicitly convert an exact decimal value to a JavaScript number'],
            ['SUM / COUNT / AVG', '1+', 'Aggregate arguments or a collection wildcard'],
            ['IF', '3', 'Lazy conditional branch'],
            ['COALESCE / IS_NULL', '1+ / 1', 'First non-null value and null check'],
            [
              'SUM_IF / COUNT_IF / ANY / ALL',
              '2 or 3',
              'Filtered aggregates binding $item over arrays',
            ],
            ['TEXT / UPPER / LOWER', '1', 'Explicit scalar-to-string conversion and case mapping'],
            [
              'LEN / TRIM / MATCH',
              '1, 1, 2',
              'String length, trimming, and regular expression match',
            ],
            [
              'DATE_DIFF / DATE_ADD / TODAY',
              '2, 2, 0',
              'UTC ISO date difference, day addition, and ISO date for today from the configured clock and timeZone',
            ],
            ['SQRT / POWER / MOD / CEIL / FLOOR', '1 or 2', 'Standard math operations'],
            [
              'CONCAT / CONTAINS',
              '1+ / 2',
              'String concatenation and substring or array membership',
            ],
          ],
        },
      },
      {
        title: 'Error codes',
        table: {
          columns: ['Code', 'Meaning'],
          rows: [
            ['COMPILE_INVALID_SYNTAX', 'Expression syntax error during compilation'],
            ['COMPILE_CYCLE_DETECTED', 'Circular dependency between rules'],
            ['COMPILE_UNDEFINED_IDENTIFIER', 'Rule references an unknown field path'],
            [
              'COMPILE_INVALID_METADATA',
              'Invalid collection metadata, schema reference, field key, or PATCH_METADATA payload',
            ],
            ['EVAL_UNDEFINED_RUNTIME_VALUE', 'Referenced path has no value at evaluation time'],
            ['EVAL_TYPE_MISMATCH', 'Operand or argument type mismatch'],
            ['EVAL_DIVISION_BY_ZERO', 'Division or modulo by zero'],
            ['EVAL_NULL_ACCESS', 'Member or index access attempted on null'],
            ['EVAL_OUT_OF_BOUNDS', 'Array index is outside collection or array bounds'],
            ['EVAL_UNKNOWN_FUNCTION', 'Function not found in the registry'],
            ['EVAL_INVALID_ARGUMENTS', 'Invalid argument count passed to a function'],
            ['EVAL_INVALID_ARGUMENT', 'Built-in received a domain-invalid value'],
            ['EVAL_NULL_OPERAND', 'Numeric operator or ordered comparison received null'],
            ['EVAL_NUMERIC_OVERFLOW', 'Evaluation produced NaN or Infinity'],
            ['PARSE_MAX_DEPTH_EXCEEDED', 'Expression nesting exceeded MAX_EXPRESSION_DEPTH'],
            ['MAX_DERIVATION_PASSES_EXCEEDED', 'Plugin deriveCommands exceeded 10 passes'],
            [
              'REENTRANT_TRANSACTION',
              'Forbidden mutation during emit(), or re-entrant dispatch() exceeded max queue depth',
            ],
            [
              'HISTORY_SCHEMA_VERSION_MISMATCH',
              'Undo or redo hit a snapshot from another schema version',
            ],
            ['WT_UNDO_INSIDE_BATCH', 'EngineHistory.undo() called while a batch() was open'],
            ['WT_REDO_INSIDE_BATCH', 'EngineHistory.redo() called while a batch() was open'],
            ['WT_RECOMPILE_INSIDE_BATCH', 'WtEngine.compile() called while a batch() was open'],
            ['WT_ENGINE_NOT_COMPILED', 'Engine or history operation called before compile()'],
            [
              'WT_UNSUPPORTED_STATE_VERSION',
              'importState() received an unsupported snapshot version',
            ],
            [
              'WT_SCHEMA_VERSION_MISMATCH',
              'importState() received a mismatched defined schemaVersion without allowSchemaVersionMismatch',
            ],
            ['WT_TRANSACTION_ALREADY_ACTIVE', 'Transaction begin() called while already active'],
            [
              'WT_NO_ACTIVE_TRANSACTION',
              'Transaction operation called without an active transaction',
            ],
            ['WT_READONLY_BLACKBOARD', 'Direct mutation attempted on read-only public blackboard'],
            [
              'WT_COLLECTION_LIMIT_EXCEEDED',
              'Collection row count or sparse index exceeded EngineLimit / EngineOptions bounds',
            ],
            [
              'WT_MAX_DERIVED_COMMANDS_EXCEEDED',
              'Cumulative plugin deriveCommands() emissions exceeded maxDerivedCommands in one transaction',
            ],
            ['WT_REGISTRY_FROZEN', 'Function registration attempted after compile()'],
            ['WT_DUPLICATE_FUNCTION', 'Function name was registered more than once'],
            ['WT_INVALID_VALIDATOR_NAME', 'Validator registered with an empty name'],
            ['WT_MIGRATION_ERROR', 'Invalid migration steps, target field path or legacy Decimal input'],
            ['WT_INVALID_SCHEMA_VERSION', 'Authoring schema version is missing or blank'],
            ['WT_INVALID_TIME_ZONE', 'Invalid IANA time zone passed in EngineOptions.timeZone'],
            ['WT_INVALID_COMMAND', 'Invalid command path, payload, value or imported state structure'],
            [
              'WT_PREVIEW_VALIDATOR',
              'Staged custom validator threw, returned a thenable, or accessed the live engine during preview',
            ],
            [
              'WT_READONLY_COMPUTED_FIELD',
              'Attempted to write or mutate a rule-bearing computed field',
            ],
          ],
        },
      },
      {
        title: 'Full reference',
        paragraphs: [
          'The repository API document is the source of truth for every signature and type. It is updated with each release.',
        ],
        links: [
          {
            label: 'API.md on GitHub',
            href: repo('API.md'),
            description: 'Complete signatures, types, and error codes.',
          },
          {
            label: 'Changelog',
            href: repo('CHANGELOG.md'),
            description: 'Changes in each published version.',
          },
        ],
      },
    ],
  },
  {
    slug: 'resources',
    title: 'Resources',
    summary: 'Repository documents, release notes, and support.',
    group: 'Reference',
    sections: [
      {
        title: 'Documentation',
        links: [
          {
            label: 'README',
            href: `${GITHUB_URL}#readme`,
            description: 'Project overview, quick start, and workspace scripts.',
          },
          {
            label: 'API reference',
            href: repo('API.md'),
            description: 'Every public signature and type.',
          },
          {
            label: 'Known limitations',
            href: repo('docs/LIMITATIONS.md'),
            description: 'Constraints and unsupported cases.',
          },
          {
            label: 'Changelog',
            href: repo('CHANGELOG.md'),
            description: 'Released changes by version.',
          },
          {
            label: 'Style guide',
            href: repo('STYLE_GUIDE.md'),
            description: 'Repository conventions and formatting rules.',
          },
        ],
      },
      {
        title: 'Project',
        links: [
          { label: 'Source code', href: GITHUB_URL, description: 'The full monorepo on GitHub.' },
          {
            label: 'Issues',
            href: `${GITHUB_URL}/issues`,
            description: 'Report a bug or request a feature.',
          },
          { label: 'License', href: repo('LICENSE'), description: 'MIT license text.' },
        ],
      },
      {
        title: 'Support',
        paragraphs: [
          'For usage questions, open an issue with a minimal schema and the result you expected. For defects, include the package version, the rule that failed, and the exported state if possible.',
        ],
      },
    ],
  },
];
