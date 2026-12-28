// Checked with tsc --noEmit. Exercise the public contract through the transport entry point.
import type { Command, OrderedSnapshot, Row, Session, ValidationResult } from '../bindings/typescript/calculate.mjs';

declare const session: Session;
declare const choose: boolean;

const snapshot = session.execute({ export: null });
if (snapshot.ok) {
  snapshot.state satisfies OrderedSnapshot;
  // @ts-expect-error Exports carry a snapshot, not a change set.
  snapshot.deletedPaths;
} else {
  snapshot.code satisfies string;
}

const staged = session.execute({ stage: { read: { rows: 'items' } } });
if (staged.ok) {
  staged.rows.presentation satisfies Row[];
  staged.rows.numeric satisfies Row[];
  // @ts-expect-error A row listing does not include the schema.
  staged.schema;
}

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
  if (reply.ok && !reply.accepted) reply.result;
}

const wrapped = session.execute({
  withFunctions: { command: { read: null }, functions: {}, answers: {} },
});
if (wrapped.ok && !('calls' in wrapped)) wrapped.values.x;

// @ts-expect-error Only queries may run through the savepoint reader.
const invalid: Command = { stage: { read: { batch: [] } } };
// @ts-expect-error A row query needs the collection path.
session.execute({ rows: null });
// @ts-expect-error Async completion requires the original ticket.
session.execute({ asyncValidation: { type: 'resolve', path: 'x', errors: [] } });
