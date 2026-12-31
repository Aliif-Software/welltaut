export const memory: WebAssembly.Memory;
export function blood_alloc(size: number, alignment: number): number;
export function blood_free(ptr: number, size: number): void;
export function wt_scalar_create_v1(): bigint;
export function wt_scalar_compile_v1(
  handle: bigint,
  input: number,
  length: number,
  output: number,
  capacity: number,
): number;
export function wt_scalar_edit_v1(
  handle: bigint,
  path: number,
  length: number,
  value: number,
  mode: number,
  output: number,
  capacity: number,
): number;
export function wt_scalar_export_v1(handle: bigint, output: number, capacity: number): number;
export function wt_scalar_read_v1(
  handle: bigint,
  path: number,
  length: number,
  output: number,
  capacity: number,
): number;
export function wt_scalar_is_rule_v1(handle: bigint, path: number, length: number): number;
export function wt_scalar_dispose_v1(handle: bigint): number;
export function __wasm_call_ctors(): void;
