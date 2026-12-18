import { check } from './check';
import { emit } from './emit';
import { analyze } from './expressions';
import { graph } from './graph';
import { Refusal } from './issue';
import { prepare } from './keywords';
import type { JsonSchemaCompilation } from './types';

export type {
  CompiledJsonSchema,
  JsonSchemaAnnotations,
  JsonSchemaCode,
  JsonSchemaCompilation,
  JsonSchemaIssue,
} from './types';

/** Compile a closed Draft 2020-12 record. Check input and evaluated output separately. */
export function compileJsonSchema(schema: unknown): JsonSchemaCompilation {
  try {
    const { top, nodes, definitions } = graph(schema);
    prepare(nodes);
    const { coreSchema, annotations, paths, analysis } = emit(top, definitions, nodes);
    analyze(analysis, paths);
    const value = Object.freeze({
      coreSchema,
      annotations,
      check: (data: unknown) => check(top, data),
    });
    return Object.freeze({ ok: true, value });
  } catch (error) {
    if (error instanceof Refusal) return Object.freeze({ ok: false, issues: error.issues });
    throw error;
  }
}
