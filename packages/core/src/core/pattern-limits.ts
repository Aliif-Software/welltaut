export const PatternLimit = {
  Source: 200,
  Depth: 16,
  Repeat: 100,
  Expansion: 1_024,
  States: 512,
  Intervals: 256,
  ProgramBytes: 32 * 1024,
  WorkspaceBytes: 128 * 1024,
  Input: 16_384,
  Steps: 1_048_576,
  Entries: 128,
  CacheBytes: 512 * 1024,
} as const;

export const PatternReason = {
  Syntax: 'syntax',
  Unsupported: 'unsupported',
  Length: 'length',
  Depth: 'depth',
  Repeat: 'repeat',
  Expansion: 'expansion',
  States: 'states',
  Input: 'input',
  Steps: 'steps',
  Storage: 'storage',
} as const;
export type PatternProblem = (typeof PatternReason)[keyof typeof PatternReason];
export type PatternCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: PatternProblem; readonly offset: number };

export const patternProblems = Object.values(PatternReason);

export function rejectPattern(reason: PatternProblem, offset: number): never {
  throw new PatternIssue(reason, offset);
}

/** Internal control flow only. Public rejections contain no source or subject text. */
export class PatternIssue {
  constructor(
    readonly reason: PatternProblem,
    readonly offset: number,
  ) {}
}

// The header and each instruction take four 16-bit words. State indices start at one.
export const InstructionWords = 4;
export const WordBytes = Uint16Array.BYTES_PER_ELEMENT;

export function programWords(states: number, intervalWords: number): number {
  return (states + 1) * InstructionWords + intervalWords;
}

export function workspaceWords(states: number): number {
  // Each frontier has a dense list and a generation table, including the unused zero index.
  return 4 * (states + 1);
}

export const Op = {
  Accept: 0,
  Split: 1,
  Jump: 2,
  Start: 3,
  End: 4,
  Dot: 5,
  Literal: 6,
  Class: 7,
} as const;
