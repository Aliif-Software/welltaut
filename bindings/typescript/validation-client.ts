import {
  previewCommands,
  previewValidator,
  projectValidation,
} from '../../packages/core/src/validation/validation-preview';
import type { ValidationQuery, ValidationContext, ValidationStatus, ValidationResult } from './calculate.mts';
import { WtProtocolError, type Action, type ChangeSet, type PreviewView } from './engine.mts';
import { cloneData, immutable, sameData } from './immutable.mts';
import { request, structuredContext } from './request.mts';
import type { SyncResult } from './stage.mts';
import { checkQuery, selectedFields } from './validation-query.mts';
import { WtValidation as LiveValidation } from './validation.mts';
import { isInput } from './value-input.mts';

export interface ValidationPreviewView extends PreviewView {
  getValidationStatus(query?: ValidationQuery): ValidationStatus;
}
export type ValidationPreviewCallback<T> = (view: ValidationPreviewView, changes: ChangeSet) => SyncResult<T>;

// The host owns descriptor-safe copying, budgets and view expiry. This narrow
// bridge keeps the shared host helpers independent of either engine's classes.
const snapshot = previewCommands as unknown as (commands: readonly Action[]) => Action[];
const projectView = projectValidation as unknown as <T>(
  source: { view: PreviewView; read: ValidationPreviewView['getValidationStatus'] },
  changes: ChangeSet,
  project: ValidationPreviewCallback<T>,
) => SyncResult<T>;

type Outcomes = Record<string, boolean | null>;

export class WtValidation extends LiveValidation {
  withPreview<T>(commands: readonly Action[], project: ValidationPreviewCallback<T>): T {
    if (this.disposed)
      throw new WtProtocolError('WT_INVALID_COMMAND', '', 'Validation has been disposed.', { reason: 'disposed' });
    if (typeof project !== 'function') throw new WtProtocolError('WT_INVALID_COMMAND');
    if (this.engine.isEmitting()) throw new WtProtocolError('REENTRANT_TRANSACTION');
    if (this.engine.isInTransaction()) throw new WtProtocolError('WT_TRANSACTION_ALREADY_ACTIVE');
    if (!this.engine.isCompiled()) throw new WtProtocolError('WT_ENGINE_NOT_COMPILED');
    return this.engine.withPreview<T>(snapshot(commands), (view, changes) => {
      const shadowed = this.engine.beginValidationProjection();
      for (const path of [...Object.keys(changes.changes), ...Object.keys(changes.errors), ...changes.deletedPaths])
        shadowed.add(path);
      const { board } = this.engine[structuredContext]();
      const drafts = this.getDrafts();
      const seen = new Map<string, Outcomes | null>();
      const session = this.engine.readSession;
      const read = (query: ValidationQuery = {}) => {
        checkQuery(query);
        const paths = Array.isArray(query)
          ? request(session, { validationPaths: query }).paths
          : [...(selectedFields(session, query) ?? [])];
        const context: ValidationContext = { today: this.engine.today(), preview: true, opaque: this.opaqueSource };
        const outcomes: Record<string, Outcomes> = Object.create(null);
        const extra: ValidationResult[] = [];
        const { schema } = request(session, { schema: paths });
        for (const path of paths) {
          if (!Object.hasOwn(schema, path)) continue;
          const draft = drafts.get(path);
          if (draft && !shadowed.has(path) && path.includes('[')) {
            const previous = request(this.session, { lookup: path }).field?.ancestors;
            const current = request(session, { lookup: path }).field?.ancestors;
            if (!sameData(previous, current)) shadowed.add(path);
          }
          if (draft && !shadowed.has(path)) {
            const error = {
              rule: 'draft',
              message: draft.message,
              ...(draft.code === undefined ? {} : { code: draft.code }),
            };
            extra.push({ path, valid: false, errors: [error], warnings: [] });
          }
          const rules = schema[path].validations;
          if (!rules?.length) continue;
          const cached = seen.get(path);
          if (cached === null)
            throw new WtProtocolError('WT_INVALID_COMMAND', '', 'Recursive staged validation.', {
              reason: 'stagedRead',
            });
          if (cached) {
            outcomes[path] = cached;
            continue;
          }
          const row: Outcomes = Object.create(null);
          seen.set(path, null);
          try {
            for (const { rule } of rules) {
              const callback = this.previewCallback(rule);
              if (!callback || !view.isFieldVisible(path)) continue;
              // Unchanged values can still be owned by a custom blackboard.
              // Never pass a cyclic or malformed value to a preview callback.
              const prior =
                board?.get &&
                !Object.hasOwn(changes.changes, path) &&
                !Object.hasOwn(changes.errors, path) &&
                !changes.deletedPaths.includes(path)
                  ? board.get(path)
                  : undefined;
              const value = prior?.kind === 'value' ? prior.value : view.explain(path).value;
              if (value !== undefined && !isInput(value)) {
                row[rule.trim()] = null;
                continue;
              }
              const result = previewValidator(
                callback as unknown as Parameters<typeof previewValidator>[0],
                rule,
                path,
                cloneData(value) as Parameters<typeof previewValidator>[3],
              );
              row[rule.trim()] = result === 'valid' ? true : result === 'failed' ? false : null;
            }
          } catch (error) {
            seen.delete(path);
            throw error;
          }
          seen.set(path, row);
          outcomes[path] = row;
        }
        if (extra.length) context.supplemental = extra;
        if (Object.keys(outcomes).length) context.validators = outcomes;
        return immutable(request(session, { validationView: { query, context } }).status);
      };
      return projectView<T>({ view, read }, changes, project);
    });
  }
}
