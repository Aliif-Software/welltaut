import { installWasm } from './external';

export * from './external';

let ready: Promise<void> | undefined;

// Import the same compressed engine used by the self-contained entry.
// Only the caller decides when it is safe to cross this async boundary.
export function preloadEngine(): Promise<void> {
  return (ready ??= import('./wasm')
    .then(({ decodeModule }) => WebAssembly.compile(decodeModule()))
    .then(installWasm)
    .catch((error) => {
      ready = undefined;
      throw error;
    }));
}
