// Blood retires the entire instance after a trap, including its allocator.
// Guard the export boundary so host-side validation errors don't retire it.
export function instantiate<T extends WebAssembly.Exports>(module: WebAssembly.Module, retire?: () => void) {
  const exports = new WebAssembly.Instance(module).exports;
  const wasm: Record<string, WebAssembly.ExportValue> = Object.create(null);
  let retired = false;
  for (const [name, value] of Object.entries(exports)) {
    if (typeof value !== 'function') {
      wasm[name] = value;
      continue;
    }
    wasm[name] = (...args: unknown[]) => {
      if (retired) {
        // Nested scratch buffers unwind through finally after a failed call.
        if (name === 'blood_free') return;
        throw new Error('WASM instance retired after a trap');
      }
      try {
        return value(...args);
      } catch (error) {
        retired = true;
        retire?.();
        throw error;
      }
    };
  }
  return { wasm: wasm as T, retired: () => retired };
}
