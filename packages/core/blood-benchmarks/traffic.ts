import { Buffer } from 'node:buffer';

import type { Session } from '../../../bindings/typescript/calculate.mts';

// Observe only requests and replies delivered through the packaged client.
// These values are independent of the reference engine's private data model.
export function observeTraffic<T>(engine: object, run: () => T) {
  const session = Reflect.get(engine, 'session') as Session;
  const execute = session.execute;
  const counts = { calls: 0, requestBytes: 0, replyBytes: 0, projects: 0, snapshots: 0, siblingReads: 0 };
  const own = Object.hasOwn(session, 'execute');
  session.execute = function (command) {
    const reply = execute.call(session, command);
    const operation = 'stage' in command ? command.stage : command;
    const request = JSON.stringify(operation);
    const response = JSON.stringify(reply);
    counts.calls++;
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
