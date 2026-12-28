// Only graph internals need this private trace adapter.
import { runNative, runWasm } from './targets.mjs';
export { Parser, extractDependencies } from './engine-bridge.mjs';
const invoke = process.env.WT_TARGET === 'native' ? runNative : runWasm;
function probe(name, text) {
  return invoke(name, Buffer.from(text), 65536);
}

export function wildcardMatcher(pattern) {
  return (path) => probe('match', JSON.stringify([pattern, path])) === '1';
}

export class DependencyGraph {
  #trace = [];
  register(target, deps) {
    this.#trace.push(['register', target, ...deps]);
  }
  unregister(target) {
    this.#trace.push(['unregister', target]);
  }
  replaceWildcardEdges(key, paths) {
    this.#trace.push(['replace', key, ...paths]);
  }
  addWildcardEdge(key, path) {
    this.#trace.push(['add', key, path]);
  }
  removeWildcardEdge(key, path) {
    this.#trace.push(['remove', key, path]);
  }
  clearDynamicEdgesForPrefix(prefix) {
    this.#trace.push(['clear', prefix]);
  }
  resetDynamic() {
    this.#trace.push(['reset', '-']);
  }
  clone() {
    const copy = new DependencyGraph();
    copy.#trace = [...this.#trace, ['clone', '-']];
    return copy;
  }
  #query(...command) {
    const input = [...this.#trace, command].map((parts) => parts.join('\t')).join('\n');
    const result = probe('graph', input).slice(0, -1);
    if (result === 'COMPILE_CYCLE_DETECTED') throw new Error(result);
    return result ? result.split('\t') : [];
  }
  hasPath(path) {
    return this.#query('has', path)[0] === 'true';
  }
  getDependencies(path) {
    return this.#query('deps', path);
  }
  getDependents(path) {
    return this.#query('users', path);
  }
  getExecutionPlan(changes) {
    return this.#query('plan', ...changes);
  }
  detectCycles() {
    return this.#query('cycles', '-').map((group) => group.split(','));
  }
}
