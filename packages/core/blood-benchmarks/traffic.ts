import { Buffer } from 'node:buffer';

import type { Session } from '../../../bindings/typescript/calculate.mts';

// Observe only requests and replies delivered through the packaged client.
// These values are independent of the reference engine's private data model.
export function observeTraffic<T>(engine: object, run: () => T) {
  const session = Reflect.get(engine, 'session') as Session;
  const execute = session.execute;
  const counts = {
    calls: 0,
    requestBytes: 0,
    replyBytes: 0,
    projects: 0,
    snapshots: 0,
    siblingReads: 0,
    values: 0,
    written: 0,
    invalidations: 0,
    rows: 0,
    exports: 0,
    imports: 0,
    documents: 0,
    records: 0,
    rowsOut: 0,
  };
  const own = Object.hasOwn(session, 'execute');
  session.execute = function (command) {
    const reply = execute.call(session, command);
    const operation = 'stage' in command ? command.stage : command;
    const request = JSON.stringify(operation);
    const response = JSON.stringify(reply);
    counts.calls++;
    if ('structuredImport' in operation || 'structuredBegin' in operation) counts.records++;
    if ('structuredExport' in operation) counts.documents++;
    if ('import' in operation || 'restore' in operation) counts.imports++;
    if ('export' in operation && reply.ok && 'state' in reply) {
      counts.exports++;
      for (const group of Object.values(reply.state.rowKeys ?? {})) counts.rowsOut += group.length;
    }
    if (reply.ok && 'values' in reply) {
      const width = Object.keys(reply.values).length;
      counts.values += width;
      if ('structuredImport' in operation || 'batch' in operation) counts.written += width;
    }
    if (reply.ok && 'validationChangedPaths' in reply)
      counts.invalidations += reply.validationChangedPaths?.length ?? 0;
    if (reply.ok && 'rows' in reply) counts.rows += reply.rows.presentation.length;
    counts.requestBytes += Buffer.byteLength(request);
    counts.replyBytes += Buffer.byteLength(response);
    if ('project' in operation) counts.projects++;
    if (
      'export' in operation ||
      ('read' in operation && operation.read === null) ||
      ('schema' in operation && operation.schema === null)
    )
      counts.snapshots++;
    if (request.includes('sibling[') || response.includes('sibling[')) counts.siblingReads++;
    return reply;
  } as Session['execute'];
  try {
    return { result: run(), counts };
  } finally {
    if (own) session.execute = execute;
    else Reflect.deleteProperty(session, 'execute');
  }
}
