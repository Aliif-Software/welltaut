import assert from 'node:assert/strict';

import { DependencyGraph, getTargetedExecutionPlan } from './reference.mjs';
import { compareTargets } from './targets.mjs';

const column = 'groups[*].items[*].price';
const partial = 'groups[0].items[*].price';
const rows = [0, 1, 2, 3].map((i) => `groups[${i % 2}].items[${i}].price`);
const [a, b, c] = rows;
const commands = [
  ['register', 'all', column, partial, a],
  ['register', 'local', partial],
  ['register', 'invoice', 'all', 'local'],
  ['replace', column, a, b, c, a],
  ['remove', partial, a],
  ['clear', 'groups[0].items[0]'],
  ['add', column, a],
  ['clear', 'groups[*].items'],
  ['replace', column, c, b],
  ['unregister', 'local'],
  ['register', 'local', partial],
  ['add', column, c],
  ['reset', '-'],
  ['wire', 'local', column, a, b, c],
  ['register', 'all', 'invoice'],
  ['register', 'all', column, partial],
  ['register', 'self', 'self'],
  ['unregister', 'self'],
];

function extendTrace(seed, count) {
  let state = seed;
  const pick = (values) => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return values[Math.floor((state / 2 ** 32) * values.length)];
  };
  for (let i = 0; i < count; i++) {
    const row = pick(rows);
    const owner = pick(['all', 'local', 'third']);
    commands.push(
      pick([
        ['add', column, row],
        ['remove', column, row],
        ['replace', column, row, pick(rows)],
        ['register', owner, pick([column, partial]), pick([column, partial, a])],
        ['clear', pick(['groups[0]', 'groups[1]', 'group', 'groups[', 'groups[0].items[2]'])],
        ['unregister', owner],
        ['add', column, row],
        ['remove', partial, a],
      ]),
    );
  }
}
extendTrace(498, 160);

const reference = new DependencyGraph();
function queryGraph(method, key, more) {
  switch (method) {
    case 'deps':
      return reference.getDependencies(key);
    case 'users':
      return reference.getDependents(key);
    case 'cycles':
      return reference.detectCycles().map((component) => component.join(','));
    case 'read':
      return getTargetedExecutionPlan(reference, key, new Set(more));
    case 'plan':
      return reference.getExecutionPlan([key, ...more]);
    default:
      throw new Error(method);
  }
}
const queries = [
  ...rows.map((path) => ['plan', path]),
  ['plan', b, a, b],
  ['plan', 'self'],
  ['cycles', '-'],
  ['read', 'invoice', 'all', 'local', a, b, c],
  ['read', 'invoice', 'all', 'invoice', 'local', a],
  ...rows.map((path) => ['users', path]),
  ...['all', 'local', 'third', 'invoice'].map((path) => ['deps', path]),
];
const trace = [];
const expected = [];
const labels = [];
for (const command of commands) {
  const [op, path, ...args] = command;
  trace.push(command);
  switch (op) {
    case 'wire':
      reference.wireWildcardEdgesForTarget(path, new Map([[args[0], new Set(args.slice(1))]]));
      break;
    case 'register':
      reference.register(path, args);
      break;
    case 'unregister':
      reference.unregister(path);
      break;
    case 'replace':
      reference.replaceWildcardEdges(path, args);
      break;
    case 'add':
      reference.addWildcardEdge(path, args[0]);
      break;
    case 'remove':
      reference.removeWildcardEdge(path, args[0]);
      break;
    case 'clear':
      reference.clearDynamicEdgesForPrefix(path);
      break;
    case 'reset':
      reference.resetDynamic();
      break;
    default:
      throw new Error(op);
  }
  for (const query of queries) {
    trace.push(query);
    labels.push(`line ${trace.length} after ${command} querying ${query}`);
    const [method, key, ...more] = query;
    try {
      const answer = queryGraph(method, key, more);
      expected.push(answer.join('\t'));
    } catch (e) {
      if (e.code !== 'COMPILE_CYCLE_DETECTED') throw e;
      expected.push(e.code);
    }
  }
}

const input = Buffer.from(trace.map((command) => command.join('\t')).join('\n'));
const capacity = Buffer.byteLength(expected.join('\n')) + 65536;
function check(platform, output) {
  const lines = output.split('\n');
  assert.equal(lines.pop(), '');
  assert.equal(lines.length, expected.length);
  for (const [i, value] of expected.entries()) assert.equal(lines[i], value, `${platform} ${labels[i]}`);
  console.log(
    `${platform} agreed with TypeScript on ${lines.length} queries across ${commands.length} graph mutations`,
  );
}
compareTargets('graph', input, capacity, check);
