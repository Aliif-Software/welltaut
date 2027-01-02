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

With `retainHistory: false`, a value-only commit can write the reply directly from the current cells. Blood checks the reply size before committing. It can prepare independent results up front or keep the rollback journal until the reply fits. If the command returns `WT_RESPONSE_TOO_LARGE`, the values and revision stay unchanged. A short output buffer during **take** is different. The command has already run and the reply is pending.

## Compact schema promotion

The JavaScript binding retains the bytes accepted by `wt_scalar_compile_v1` for promotion through `wt_session_compile_v1`. Field tag 7 carries a string default with explicit `DECIMAL` precision, using the same little-endian four-byte length and ASCII payload as text tag 5. The bytes preserve the original declaration, including trailing zeros. The scalar module exports canonical strings. For individual reads, tag 5 identifies text or an explicit decimal input and tag 6 identifies a calculated decimal. Both carry a four-byte length. Scalar edits use the same tag 5 and two-byte length as `wt_session_edit_v2`. Tags are local to each operation.

## Optional compact edits

Existing hosts can continue to use submit and take for every command. The JavaScript engine can use three additional exports for actions it has already captured and validated. It keeps callbacks, public change sets, previews, and revision notifications on the same session. Direct calls to `session.execute()` with ordinary command objects use JSON. The binding limits compact transport to the current synchronous submission. Retaining and resubmitting the command object gives it no special status. For a successful compact commit, the JavaScript binding uses the record count to distinguish an effective edit from a no-op. A pending JSON reply still gets full processing, including diagnostics and decimal tags.

The two input formats accept ASCII paths, validate declarations in Blood and canonicalize numeric zero. Use nonoverlapping buffers. A result of `-2` means an invalid handle and `-3` means an earlier reply is pending. For a **zero** result, first rule out a native trap as described above. Otherwise the extension declined before changing state and the caller can submit the original JSON command. A lost reply or a trap must never trigger a retry.

### One edit

`wt_session_edit_v1(handle, input, inputLength, number, mode, output, capacity)` takes a finite double, an integer mode and 1 to 255 input bytes. It needs at least eight output bytes and a compiled session with `retainHistory: false`. The input is the path except for mode 8.

| Mode    | Operation                                                                                                                                             |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0, 1, 2 | Set a number in a commit, a preview or an open stage, respectively                                                                                    |
| 3, 4, 5 | Set a boolean in the same three contexts, using 0 for false or 1 for true                                                                             |
| 6       | Append a row in an open stage with default values                                                                                                     |
| 7       | Remove a row in an open stage by a nonnegative safe integer index                                                                                     |
| 8       | Append a row in an open stage with one numeric override. Send a one-byte path length, the collection path and the override key in the remaining bytes |

A positive return value is the number of bytes already written. The first eight bytes give the unsigned little-endian revision. Staged acknowledgements end here. A commit or preview has zero or more records in reply order. Each starts with a one-byte tag and a one-byte name length, then the ASCII name. A zero length reuses the input path. Tag 0 adds an eight-byte little-endian IEEE 754 double. Tags 1 and 2 represent false and true field values. Tags 3 and 4 represent hidden and visible fields. The compact reply has empty errors and decimal tags, with both history flags false. Previews and unchanged writes keep the previous revision.

A return value below `-3` gives the **negative length of a pending JSON reply**. Retrieve it with `wt_session_take_v1`. This includes rejected edits, replies with diagnostics or decimal tags, and replies that did not fit the compact buffer. The compact writer uses at most 4,096 bytes and honors the configured JSON reply limit. A short compact buffer can therefore leave a successful commit awaiting take. Never submit the edit twice.

`wt_session_edit_v2(handle, input, inputLength, number, mode, output, capacity)` uses the same signature and modes as `wt_session_edit_v1`, with two additions for hosts that keep history in Blood or evaluate exact decimal formulas:

- It accepts sessions compiled with `retainHistory: true` for single commit and preview operations (modes 0, 1, 3, and 4) when no stage is open.
- Tag 5 encodes an exact decimal value. After the tag, one-byte name length, and optional ASCII name, it writes a two-byte little-endian unsigned length followed by the canonical ASCII decimal bytes. Decoders add the field name to `decimals`.
- Tag 6 is a single byte meaning `canUndo` is `true`. Tag 7 is a single byte meaning `canRedo` is `true`. Neither tag has a name length byte.

The TypeScript, C, .NET, and Python bindings prefer `wt_session_edit_v2` when exported and fall back to JSON or `wt_session_edit_v1` otherwise.

### Numeric batches

`wt_session_numbers_v1(handle, input, inputLength)` takes a nonempty sequence of records up to 1 MiB in total. Each contains a one-byte path length from 1 to 255, that many ASCII bytes and a finite little-endian IEEE 754 double. The engine decodes the complete sequence before running the usual atomic batch. A **positive** result is the length of a pending JSON reply. Retrieve it with take, including for rejected batches.

### Callback batches

`wt_session_stage_v1(handle, mode, output, capacity)` requires a compiled session with `retainHistory: false` and at least 16 writable bytes. The JavaScript binding checks for this export and can use JSON with earlier modules.

- Mode 0 opens an outer stage with tracing disabled. A successful call writes two unsigned little-endian 64-bit integers, the current revision and `maxDerivedCommands`, and returns 16. Send each edit using the ordinary stage commands or the compact edit modes above.
- Mode 1 finishes an eligible batch of independent numeric edits. A positive result gives the number of bytes written. The first eight bytes hold the new revision, followed by tag 0 records in declaration order with explicit ASCII names. The compact writer uses at most 65,536 bytes. As with a single edit, a result below `-3` means the JSON reply is pending. Take it once, even when the output buffer was too short. If the configured JSON limit rejects the finish, the revision stays unchanged and the stage remains open for discard.

A zero result without a trap allows the equivalent JSON operation, such as `{"stage":{"finish":null}}` for a batch with shared formulas. The earlier edits are still staged. Send only the declined operation.

## WebAssembly host

Instantiate `welltaut.wasm` without imports. The module uses SIMD, bulk memory and 64-bit integers. Call `__wasm_call_ctors` once per instance when exported. Allocate scratch space with `blood_alloc(length, 16)` and return it with `blood_free(pointer, length)`. Recreate memory views after allocations and calls that can grow linear memory. Preserve 64-bit tokens exactly, using `bigint` in JavaScript. A session belongs to its creating module instance.

If a WebAssembly call traps, discard the instance and all its sessions. Do not call `blood_free` or dispose handles on that instance, even during cleanup. Create a fresh instance for new work. Never replay a command that may have committed. Python closes the affected `Runtime`. The JavaScript session pool removes the instance, so new sessions can use a fresh one.

The SDK includes a transport that implements these rules. The packaged JavaScript engine can grow the instance before compiling large schemas. Its 160 MiB reservation target applies to that optimization only. Raw ABI hosts choose their own growth policy, and the command and reply limits still apply independently.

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
| Query            | `read`, `schema` and `visibility` accept a path array or null. Use `cell` for a single value or error, `lookup` for metadata and `explain`, `dependencies` or `precision` for detailed queries.                            |
| Edit             | `batch` and `preview` accept ordered commands. The compact value form is `{"path":"qty","value":4}`. Full commands include `SET_VALUE`, `DELETE`, `RESET`, `PATCH_METADATA`, `APPEND_ITEM`, `REMOVE_ITEM` and `MOVE_ITEM`. |
| Collections      | `rows` returns numeric and presentation order. Use the stable row key across moves. A numeric path identifies a slot which can later be reused.                                                                            |
| Data exchange    | `export` produces a V2 snapshot. `import` validates and restores one against the live schema. `structuredImport` and `structuredExport` exchange business data. `migrate` supports rename and default steps.               |
| History          | `undo` and `redo` take null. `restore` accepts a trusted checkpoint with declaration and row information.                                                                                                                  |
| Validation       | `validate` tests a field or candidate. `validationStatus` supports exact and scoped checks. `asyncValidation` issues and resolves tickets. Run I/O in the host only when a ticket was issued.                              |
| Tools            | `parse`, `evaluate`, `fieldExpression`, `graph` and `pattern` expose expression, dependency and bounded matching tools.                                                                                                    |

### Read one field

Send `{"cell":"qty"}` for a compact response. A present null is encoded as `{"exists":true,"visible":true,"value":null}` in `cell`. An unset field omits `value`. Evaluation failures supply `error`. Unknown paths return `exists:false` and default to visible. Use `lookup` to inspect visibility and row ancestry without serializing the value. An unknown path returns `field:null`. Both queries work inside `stage.read`.

## Host extensions

The high-level SDKs handle the exchanges below. A direct host keeps callback identities, resources and subscription handles in its process. Use the same session for the complete exchange. Never put executable code in a snapshot.

### State transitions

Send `{"transitionPlan":{"updates":{"count":"next"},"condition":"can","validate":["total"]}}` on an idle compiled session. Keys in `updates` must identify writable inputs. The response includes ordered `commands` and validation `paths`. A false guard returns success without either member. Planning reads committed values and never writes.

Keep exclusive ownership through the step. Begin a stage, apply each command with normal plugin derivation and seal the stage. Reject nonempty `errors` or any non-null entry in `visibilityErrorChanges`. Obtain named validator inputs using the staged `validationInputs` query and the returned paths. Send `{"stage":{"read":{"transitionCheck":{"plan":{"updates":{"count":"next"},"condition":"can","validate":["total"]},"context":{}}}}}` with the original plan and staged validator outcomes. Blood rechecks field declarations and requires a ready validation report. Discard on error or preview. Otherwise commit the sealed stage. Repeat starts with a fresh plan for each iteration.

### Staged derivation

A callback batch uses `stage` with `begin`, repeated `apply` or `read` operations, `seal` and `commit`. After accepting the delta from `seal`, a host can use `{"stage":{"publish":null}}` in place of `commit` to receive only the session status. This requires a sealed outer stage. If the host has no need to inspect the prepared result, it can send `{"stage":{"finish":null}}` on the outer stage in place of `seal` followed by `commit`. The engine validates the complete reply before publishing. On a callback error, discard the active stage. Nested stages are savepoints. Commit a nested stage into its parent before sealing the outer stage. For a read-only value projection, send `stage.project` with the writes, use `stage.read`, then `stage.discard`.

For each original command, send `stage.apply`, then ask the installed plugins for derived commands in registration order. Use `stage.read` inside a hook to inspect the current tentative state. Submit the ordered array with `stage.derive`, including an empty array when there are no children. The reply's `action` is the next command, already applied. Derive its children in turn. An `action` of null ends the traversal for this root. Do not reapply the returned action.

```jsonl
{"stage":{"begin":null}}
{"stage":{"apply":{"type":"SET_VALUE","path":"qty","payload":4}}}
{"stage":{"read":{"cell":"line"}}}
{"stage":{"derive":[{"type":"SET_VALUE","path":"fee","payload":9}]}}
{"stage":{"derive":[]}}
{"stage":{"finish":null}}
```

Descendants run before siblings. The `stage.begin` reply exposes `maxDerivedCommands`. Use it to bound lazy host generators across all roots. Blood enforces the same limit of 256 commands and a maximum depth of 10 below each root. While a traversal is active the host can read, derive or discard. A rejection requires discarding the stage. For previews, use `seal` followed by `discard`. Only a changed committed revision triggers transaction notifications.

For a structured import with callbacks, send `stage.structuredBegin` with the same input as `structuredImport`. Request `stage.structuredNext` until its `action` is null. Treat each non-null action as an already applied system command, finishing its derivation before requesting the next action. Discard the entire stage on failure.

### Functions

Send `{"checkFunction":{"name":"TWICE","arity":{"kind":"exact","count":1}}}` before recording the callback. It checks identifier syntax, arity, built-in name collisions and registry lifetime. The host checks duplicates in its own registry. A range uses `{"kind":"range","min":1,"max":3}` and a variadic function uses `{"kind":"variadic","min":1}`. The registry freezes at the first successful compilation.

For eager custom functions, `withFunctions` wraps a command, function definitions and answers grouped by opaque scope. A reply with `calls` is provisional. Return answers in request order and resubmit the wrapper with the same revision and the accumulated answers. Answer each call with `{"value":8}` or a field diagnostic such as `{"error":{"code":"OUT_OF_RANGE","message":"Too large"}}`. Discard the stage if a callback aborts. Keep calculations free of external side effects because a preview or failed transaction can evaluate them too.

### Named and asynchronous checks

Normalize the registration key with `{"validatorName":" underLimit "}`. The reply's `name` follows ECMAScript whitespace trimming, including the byte order mark. Empty names are rejected.

Request `{"validationInputs":{"path":"qty","value":4,"names":["underLimit"]}}` to select callbacks for a candidate. Omitting `value` selects the stored field. An explicit null is a candidate. To inspect a group, replace `path` and `value` with `query` set to null, a path array or an object with `scopes`. A scope identifies a `field`, `object`, `collection` or `row` by `kind` and `path`. A row also requires `rowKey`.

The `inputs` array contains paths, applicable rule names and available values. Hidden stored fields are skipped. Run the requested predicates and send their outcomes in the context of `validate` or `validationView`. Each named outcome is true, false or null for a callback failure. Blood owns rule ordering, severity and diagnostics.

```jsonl
{"validate":{"path":"qty","value":4,"context":{"validators":{"qty":{"underLimit":false}}}}}
{"asyncValidation":{"type":"register","path":"code"}}
{"asyncValidation":{"type":"begin","path":"code","value":"taken"}}
```

A null ticket starts no work. For an issued ticket, collect messages from registered checks in order. Between callbacks send `{"asyncValidation":{"type":"pending","path":"code","ticket":1}}` with the issued path and ticket. The `pending` boolean answers that one query without listing other fields. Use `inspect` for a document-wide view. Resolve with `type` set to `resolve`, the original `path` and `ticket`, an `errors` array of strings and any named predicate `context` for that candidate. A result with `accepted` set to false is stale. Cancel by ticket or unregister the path to invalidate pending work. The C facade uses a separate host ticket for each callback in a chain.

### Arrays

Plain JSON arrays carry indexed values. The TypeScript transport also encodes deep or shared arrays in a `$wtArray` table with backward `$ref` links. Keep this reserved representation for the transport. Ordinary interoperable documents should use plain arrays. The JSON decoder caps nesting at 128 levels.
