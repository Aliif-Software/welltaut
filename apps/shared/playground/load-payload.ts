import { importStructuredData, toStructuredData, WtEngine, type WtValidation } from '@welltaut/core';
import { getAdapterSnapshot } from '@welltaut/core/adapter';

import { compileAnySchema, formatJson, type CompiledState } from './compile';
import { SCHEMA_COMPILE_DEBOUNCE_MS, SchemaFormat, ShareMode } from './constants';
import { createDeterministicEngineConfig } from './determinism';
import { getPresetById } from './presets';
import { collectSchemaFieldPaths } from './schema-utils';
import type { SharePayload } from './share';

// New loads and text edits supersede pending reads. The snapshot also
// detects form edits, including rejected drafts, before a read completes.
export function createLoadGuard() {
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: (() => void) | undefined;

  function resumeCompile() {
    if (!pending || timer !== undefined) return;
    timer = setTimeout(() => {
      const compile = pending;
      timer = undefined;
      pending = undefined;
      compile?.();
    }, SCHEMA_COMPILE_DEBOUNCE_MS);
  }

  function reset() {
    generation++;
    clearTimeout(timer);
    timer = undefined;
    pending = undefined;
  }

  return {
    reset,
    cancelCompile() {
      clearTimeout(timer);
      timer = undefined;
      pending = undefined;
    },
    cancelRead() {
      generation++;
      resumeCompile();
    },
    scheduleCompile(compile: () => void) {
      reset();
      pending = compile;
      resumeCompile();
    },
    begin(validation: WtValidation) {
      // An older debounce must not change the snapshot while the file is being read.
      clearTimeout(timer);
      timer = undefined;
      const token = ++generation;
      const snapshot = getAdapterSnapshot(validation.engine, validation);
      return () => {
        if (token !== generation) return false;
        if (snapshot !== getAdapterSnapshot(validation.engine, validation)) {
          // A newer form edit supersedes both the read and the paused compile.
          reset();
          return false;
        }
        // A successful import calls reset synchronously. Failed imports keep the edit.
        resumeCompile();
        return true;
      };
    },
  };
}

function importPayload(engine: WtEngine, payload: SharePayload): void {
  if (payload.mode === ShareMode.Inputs) importStructuredData(engine, payload.data, { mode: 'replace' });
  else engine.importState(payload.state);
}

// Compile and import on an isolated engine before resetting the live form.
// Keep the live owner and its subscriptions when replaying a verified payload.
export function loadSharedPayload(
  payload: SharePayload,
  engine: WtEngine,
  compile: (schema: CompiledState['coreSchema']) => void,
) {
  const schema = payload.schema ?? getPresetById(payload.preset).schema;
  const result = compileAnySchema(schema, payload.schemaFormat ?? SchemaFormat.JsonSchema);
  if (!result.ok) throw new Error(result.issues[0]?.message ?? 'Shared schema failed compilation.');
  const compiled = result.state;
  const candidate = new WtEngine(createDeterministicEngineConfig());
  try {
    candidate.compile(compiled.coreSchema);
    importPayload(candidate, payload);
    const data =
      payload.mode === ShareMode.Inputs ? payload.data : toStructuredData(candidate, { includeComputed: false });
    const next = {
      compiled,
      schemaText: formatJson(schema),
      dataText: formatJson(data),
      selectedPath: collectSchemaFieldPaths(compiled.schemaObject)[0] ?? '',
      message:
        payload.mode === ShareMode.Inputs
          ? 'Loaded shared inputs payload.'
          : 'Loaded exact exported engine state snapshot.',
    };
    compile(compiled.coreSchema);
    importPayload(engine, payload);
    return next;
  } finally {
    candidate.destroy();
  }
}
