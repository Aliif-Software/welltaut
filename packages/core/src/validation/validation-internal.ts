import type { EngineValue } from '../core/model';
import type { ValidationResult } from './wt-validation';

/** Data only. A scoped read never calls a host-provided async source. */
export interface AsyncEvidence {
  readonly value: EngineValue;
  readonly rowKey: string | undefined;
  readonly epoch: number;
  readonly generation: number;
  readonly result?: ValidationResult;
}

export interface AsyncIndex {
  readonly resolved: ReadonlyMap<string, ValidationResult>;
  readonly registrations: ReadonlyMap<string, readonly unknown[]>;
  readonly evidence: ReadonlyMap<string, AsyncEvidence>;
  readonly epochs: ReadonlyMap<string, number>;
}

/** Defer validation service writes until the outer frame is accepted. */
export const STAGE_ASYNC = Symbol.for('welltaut.validation.stageAsync.v1');

export const ATTACH_ASYNC_INDEX = Symbol.for('welltaut.validation.asyncIndex.v1');

/** Async validation can change pending status without changing field results. */
export const NOTIFY_VALIDATION_STATUS = Symbol.for('welltaut.validation.status.v1');

/** Immediately tear down an owned async validation source during disposal or rollback. */
export const DESTROY_ASYNC = Symbol.for('welltaut.validation.destroyAsync.v1');
