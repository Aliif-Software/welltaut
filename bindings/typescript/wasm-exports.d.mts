export const memory: WebAssembly.Memory;
export function blood_alloc(size: number, alignment: number): number;
export function blood_free(ptr: number, size: number): void;
export function wt_calculate_v1(input: number, length: number, output: number, capacity: number): number;
export function wt_session_create_v1(): bigint;
export function wt_session_submit_v1(handle: bigint, input: number, length: number): number;
export function wt_session_take_v1(handle: bigint, output: number, capacity: number): number;
export function wt_session_dispose_v1(handle: bigint): number;
export function __wasm_call_ctors(): void;
