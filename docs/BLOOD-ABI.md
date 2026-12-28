# WellTaut native and WebAssembly ABI

The `_v1` suffix versions the calling convention and JSON protocol. Snapshots use version 2. Native and WebAssembly targets exchange the same UTF-8 bytes. The generated `welltaut.h` defines the native types. The `Command` and `SessionResult` types in the standalone transport describe the full message set.

## Run a calculation

For a stateless calculation pass one JSON object with `inputs` and `rules`, or use a `schema` of field declarations. Optional `edits` apply atomically after compilation. Decimal input fields take strings or null. Supply `today` as an ISO calendar date when a rule needs the current day.

```json
{
  "inputs": { "price": "19.99", "quantity": 2 },
  "precision": { "price": "DECIMAL" },
  "rules": { "total": "price * quantity" }
}
```

Call `wt_calculate_v1(input, inputLength, output, capacity)`. A positive result gives the byte count to decode. A negative result smaller than `-1` gives the required capacity by magnitude. This operation is stateless, so retry with a larger output buffer. `-1` signals an input over 1 MiB or a result over 4 MiB. Reject a zero result. Buffers must be distinct, valid for the duration of the call and sized in bytes. JSON has no trailing terminator.

For the example, `values.total` is `"39.98"`. Check `ok` before reading fields. Command rejection returns `ok: false` with a code and path. A successful reply may still contain individual field errors. `decimals` identifies computed decimal values, which are serialized as canonical strings.

## Text

Use UTF-8 for JSON. The engine counts UTF-16 units for `LEN`, parser offsets and pattern matching. It preserves isolated surrogate units when supplied as JSON escapes such as `\ud800`. A host whose own decoder rejects isolated units should restrict strings to valid Unicode scalars.

`UPPER` and `LOWER` use locale-independent Unicode 17.0 mappings, including multi-character expansions and contextual final sigma. `TRIM` and expression parsing use ECMAScript whitespace. This pins results across runtimes with different Unicode versions. Check or regenerate `core/unicode_data.blood` with `node scripts/generate-blood-unicode.mjs --check` or `node scripts/generate-blood-unicode.mjs` on Node 24.22.1.

## Keep a session

Allocate a separate handle for each independent document. Serialize operations per handle, including host callback rounds. One command object contains exactly one operation. The following lines are four separate requests.

```jsonl
{"compile":{"schema":{"qty":{"value":2},"total":{"rule":"qty * 10"}}}}
{"preview":[{"path":"qty","value":3}]}
{"batch":[{"path":"qty","value":4}]}
{"export":null}
```

The first result contains a total of 20. Preview returns 30 while leaving committed state alone. Batch commits 40 and the export contains 40. A rejected batch preserves the previous state.

| Entry point                                        | Contract                                                                                                            |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `wt_session_create_v1()`                           | Returns an opaque unsigned 64-bit token. Zero means allocation failed.                                              |
| `wt_session_submit_v1(handle, input, inputLength)` | Returns the pending reply length, including for a rejected command. Submit exactly once.                            |
| `wt_session_take_v1(handle, output, capacity)`     | Copies the pending reply. A short buffer returns the negative required length. Retry **take** with a larger buffer. |
| `wt_session_dispose_v1(handle)`                    | Releases all session resources, including any pending reply. Returns 1 on release and 0 for an invalid handle.      |

Submit returns `-1` for requests over 128 MiB. Submit and take return `-2` for invalid handles and `-3` for a pending or missing reply respectively. A zero sentinel can indicate a native trap. Check `blood_last_trap_code()` immediately after the native call on the calling thread. Dispose of the handle if a command may have committed and the reply is lost. Replaying the command can apply it twice.

A live reply defaults to a maximum size of 4 MiB. Set `options.maxReplyBytes` on compilation for larger documents, up to 128 MiB. `options.retainHistory` defaults to true and keeps up to 50 committed changes. Set it to false if the host maintains its own history. Replacing a schema clears undo and redo only after successful compilation. Watch `revision`, `canUndo` and `canRedo` to track commits.

## WebAssembly host

Instantiate `welltaut.wasm` without imports. The module uses SIMD, bulk memory and 64-bit integers. Call `__wasm_call_ctors` once per instance when exported. Allocate scratch space with `blood_alloc(length, 16)` and return it with `blood_free(pointer, length)`. Recreate memory views after allocations and calls that can grow linear memory. Preserve 64-bit tokens exactly, using `bigint` in JavaScript. A session belongs to its creating module instance.

The SDK includes a transport that implements these rules.

```js
import { readFile } from 'node:fs/promises';

import { createRuntime } from './bindings/typescript/calculate.mjs';

const runtime = createRuntime(await WebAssembly.compile(await readFile('welltaut.wasm')));
const session = runtime.createSession();
try {
  const reply = session.execute({ compile: { inputs: { x: 2 }, rules: { square: 'x * x' } } });
  if (!reply.ok) throw new Error(reply.code);
  console.log(reply.values.square);
} finally {
  session.dispose();
}
```

## Commands

| Task             | Commands and behavior                                                                                                                                                                                                      |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Check or compile | `discover`, `preflight`, `lint` and `compile` accept core declarations. Transform higher-level authoring schemas in the host.                                                                                              |
| Query            | `read`, `schema` and `visibility` accept a path array or null. Use `lookup`, `explain`, `dependencies` and `precision` for metadata and graph inspection.                                                                  |
| Edit             | `batch` and `preview` accept ordered commands. The compact value form is `{"path":"qty","value":4}`. Full commands include `SET_VALUE`, `DELETE`, `RESET`, `PATCH_METADATA`, `APPEND_ITEM`, `REMOVE_ITEM` and `MOVE_ITEM`. |
| Collections      | `rows` returns numeric and presentation order. Use the stable row key across moves. A numeric path identifies a slot which can later be reused.                                                                            |
| Data exchange    | `export` produces a V2 snapshot. `import` validates and restores one against the live schema. `structuredImport` and `structuredExport` exchange business data. `migrate` supports rename and default steps.               |
| History          | `undo` and `redo` take null. `restore` accepts a trusted checkpoint with declaration and row information.                                                                                                                  |
| Validation       | `validate` tests a field or candidate. `validationStatus` supports exact and scoped checks. `asyncValidation` issues and resolves tickets. Run I/O in the host only when a ticket was issued.                              |
| Tools            | `parse`, `evaluate`, `fieldExpression`, `graph` and `pattern` expose expression, dependency and bounded matching tools.                                                                                                    |

A callback batch uses `stage` with `begin`, repeated `apply` or `read` operations, `seal` and `commit`. If the host has no need to inspect the prepared result, it can send `{"stage":{"finish":null}}` on the outer stage in place of `seal` followed by `commit`. The engine validates the complete reply before publishing. On a callback error, discard the active stage. Nested stages are savepoints. Commit a nested stage into its parent before sealing the outer stage. For a read-only value projection, send `stage.project` with the writes, use `stage.read`, then `stage.discard`.

For eager custom functions, `withFunctions` wraps a command, function definitions and answers grouped by opaque scope. A reply with `calls` is provisional. Return answers in request order and resubmit the wrapper with the same revision and the accumulated answers. The .NET binding includes this loop and examples of synchronous callbacks and asynchronous validation.

Plain JSON arrays carry indexed values. The TypeScript transport also encodes deep or shared arrays in a `$wtArray` table with backward `$ref` links. Keep this reserved representation for the transport. Ordinary interoperable documents should use plain arrays. The JSON decoder caps nesting at 128 levels.
