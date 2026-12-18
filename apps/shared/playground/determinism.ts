import { PLAYGROUND_CLOCK_EPOCH_MS, PLAYGROUND_TIME_ZONE } from './constants';

export interface DeterministicEngineConfig {
  readonly clock: () => number;
  readonly timeZone: string;
  readonly idGenerator: () => string;
}

/** Creates a seeded monotonic ID generator so shared links reproduce identically across machines. */
export function createSeededIdGenerator(prefix = 'pg'): () => string {
  let counter = 0;
  return () => {
    counter += 1;
    return `${prefix}_${counter.toString(36)}`;
  };
}

export function createDeterministicEngineConfig(prefix = 'pg'): DeterministicEngineConfig {
  return {
    clock: () => PLAYGROUND_CLOCK_EPOCH_MS,
    timeZone: PLAYGROUND_TIME_ZONE,
    idGenerator: createSeededIdGenerator(prefix),
  };
}
