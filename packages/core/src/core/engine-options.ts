import { EngineLimit } from '../constants';
import { type DecimalOptions } from '../precision/big-decimal';
import {
  ActionCommand,
  EvaluationTraceEvent,
  EngineLogger,
  IBlackboard,
  PrecisionMode,
} from './model';
import { IFunctionRegistry } from './registry';

export interface EngineOptions {
  readonly blackboard?: IBlackboard;
  readonly registry?: IFunctionRegistry;
  readonly maxReentrantQueueDepth?: number;
  readonly maxDerivationPasses?: number;
  readonly maxHiddenResetPasses?: number;
  readonly maxCollectionRows?: number;
  readonly maxTotalCollectionRows?: number;
  readonly maxCollectionIndex?: number;
  readonly maxDerivedCommands?: number;
  readonly defaultPrecision?: PrecisionMode;
  readonly decimal?: DecimalOptions;
  readonly clock?: () => number;
  readonly timeZone?: string;
  readonly idGenerator?: () => string;
  readonly onTrace?: (event: EvaluationTraceEvent) => void;
  readonly onQueuedDispatchError?: (command: ActionCommand, error: unknown) => void;
  readonly logger?: EngineLogger;
}

export function engineLimits(options: EngineOptions) {
  const depth = options.maxReentrantQueueDepth ?? EngineLimit.MaxReentrantQueueDepth;
  if (!Number.isInteger(depth) || depth < 1) {
    throw new RangeError('maxReentrantQueueDepth must be a positive integer');
  }
  const derivationPasses = options.maxDerivationPasses ?? EngineLimit.MaxDerivationPasses;
  const hiddenResetPasses = options.maxHiddenResetPasses ?? EngineLimit.MaxHiddenResetPasses;
  const maxCollectionRows = options.maxCollectionRows ?? EngineLimit.MaxCollectionRows;
  const maxTotalCollectionRows =
    options.maxTotalCollectionRows ?? EngineLimit.MaxTotalCollectionRows;
  const maxCollectionIndex = options.maxCollectionIndex ?? EngineLimit.MaxCollectionIndex;
  const maxDerivedCommands = options.maxDerivedCommands ?? EngineLimit.MaxDerivedCommands;
  for (const [name, value] of [
    ['maxDerivationPasses', derivationPasses],
    ['maxHiddenResetPasses', hiddenResetPasses],
    ['maxCollectionRows', maxCollectionRows],
    ['maxTotalCollectionRows', maxTotalCollectionRows],
    ['maxCollectionIndex', maxCollectionIndex],
    ['maxDerivedCommands', maxDerivedCommands],
  ] as const) {
    if (!Number.isInteger(value) || value < 1) {
      throw new RangeError(`${name} must be a positive integer`);
    }
  }
  return {
    depth,
    derivationPasses,
    hiddenResetPasses,
    maxDerivedCommands,
    maxCollectionRows,
    maxTotalCollectionRows,
    maxCollectionIndex,
  };
}

export type EngineLimits = ReturnType<typeof engineLimits>;
