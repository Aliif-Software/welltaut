// Browser and worker bundles keep the single full module by default.
// Node entries replace this loader during packaging to read the slim
// import-free scalar module first and load welltaut.wasm on demand.
export function loadScalarModule(): WebAssembly.Module | undefined {
  return undefined;
}
