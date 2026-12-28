// Only the private wildcardMatcher helper needs the probe package.
import { runNative, runWasm } from './targets.mjs';
export { DependencyGraph, Parser, extractDependencies } from './engine-bridge.mjs';
const invoke = process.env.WT_TARGET === 'native' ? runNative : runWasm;
function probe(name, text) {
  return invoke(name, Buffer.from(text), 65536);
}

export function wildcardMatcher(pattern) {
  return (path) => probe('match', JSON.stringify([pattern, path])) === '1';
}
