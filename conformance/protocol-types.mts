// Checked with tsc --noEmit. Exercise the public contract through the transport entry point.
import type { Command, OrderedSnapshot, Row, Session, ValidationResult } from '../bindings/typescript/calculate.mjs';

declare const session: Session;
declare const choose: boolean;

const snapshot = session.execute({ export: null });
if (snapshot.ok) {
  snapshot.state satisfies OrderedSnapshot;
  // @ts-expect-error A snapshot has no deletedPaths property.
  void snapshot.deletedPaths;
} else {
  snapshot.code satisfies string;
}

const staged = session.execute({ stage: { read: { rows: 'items' } } });
if (staged.ok) {
  staged.rows.presentation satisfies Row[];
  staged.rows.numeric satisfies Row[];
  // @ts-expect-error A row listing does not include the schema.
  void staged.schema;
}

const finished = session.execute({ stage: { finish: null } });
if (finished.ok) {
  finished.revision satisfies number;
  void finished.values.x;
}
// @ts-expect-error A single-step commit takes no additional edits.
session.execute({ stage: { finish: [] } });

const selection = choose ? ({ dependencies: 'x' } as const) : ({ lookup: 'x' } as const);
const lookup = session.execute(selection);
if (lookup.ok) {
  if ('dependencies' in lookup) lookup.dependencies satisfies string[];
  else lookup.field?.isGroup satisfies boolean | undefined;
}

const started = session.execute({ asyncValidation: { type: 'begin', path: 'x', value: 1 } });
if (started.ok && started.ticket !== null) {
  const reply = session.execute({
    asyncValidation: { type: 'resolve', path: 'x', ticket: started.ticket, errors: [] },
  });
  if (reply.ok && reply.accepted) reply.result satisfies ValidationResult;
  // @ts-expect-error Stale tickets have no result.
  if (reply.ok && !reply.accepted) void reply.result;
}

const wrapped = session.execute({
  withFunctions: { command: { read: null }, functions: {}, answers: {} },
});
if (wrapped.ok && !('calls' in wrapped)) void wrapped.values.x;

// @ts-expect-error Only queries may run through the savepoint reader.
void ({ stage: { read: { batch: [] } } } satisfies Command);
// @ts-expect-error A row query needs the collection path.
session.execute({ rows: null });
// @ts-expect-error Async completion requires the original ticket.
session.execute({ asyncValidation: { type: 'resolve', path: 'x', errors: [] } });

session.execute({ checkFunction: { name: 'DOUBLE', arity: { kind: 'exact', count: 1 } } });
const derived = session.execute({ stage: { derive: [{ path: 'n', value: 1 }] } });
if (derived.ok && derived.action) derived.action.path satisfies string;
const predicates = session.execute({ validationInputs: { names: ['allowed'], query: null } });
if (predicates.ok) predicates.inputs[0].rules satisfies string[];

const name = session.execute({ validatorName: ' check ' });
if (name.ok) name.name satisfies string;
const opened = session.execute({ stage: { begin: null } });
if (opened.ok) opened.maxDerivedCommands satisfies number;
const cell = session.execute({ stage: { read: { cell: 'x' } } });
if (cell.ok) {
  cell.cell.exists satisfies boolean;
  // @ts-expect-error Only an explanation includes graph edges.
  void cell.cell.dependents;
}
