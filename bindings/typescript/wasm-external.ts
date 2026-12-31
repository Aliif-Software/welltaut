// Private to the external entry. Installing a module must never change the
// runtime of an engine imported from a different entry or an existing session.
let installed: WebAssembly.Module | undefined;

export function installWasm(module: WebAssembly.Module): void {
  if (installed) {
    if (module !== installed) throw new Error('A different WellTaut module is already installed');
    return;
  }
  const exports = WebAssembly.Module.exports(module);
  const functions = new Set(exports.filter((item) => item.kind === 'function').map((item) => item.name));
  if (
    WebAssembly.Module.imports(module).length ||
    !exports.some((item) => item.kind === 'memory' && item.name === 'memory') ||
    ![
      'blood_alloc',
      'blood_free',
      'wt_calculate_v1',
      'wt_session_create_v1',
      'wt_session_submit_v1',
      'wt_session_take_v1',
      'wt_session_dispose_v1',
      'wt_session_compile_v1',
      'wt_session_export_v1',
    ].every((name) => functions.has(name))
  ) {
    throw new TypeError('Expected the full welltaut.wasm module from this SDK');
  }
  installed = module;
}

export function loadModule(): WebAssembly.Module {
  if (!installed) {
    throw new Error(
      'This operation requires the full engine. Call installWasm with welltaut.wasm from this SDK first.',
    );
  }
  return installed;
}
