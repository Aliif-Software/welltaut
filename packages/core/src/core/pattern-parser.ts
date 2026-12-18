import { PatternSource } from './pattern-classes';
import {
  Op,
  PatternIssue,
  PatternLimit,
  PatternReason,
  WordBytes,
  programWords,
  rejectPattern,
  workspaceWords,
  type PatternCheck,
} from './pattern-limits';

interface Size {
  readonly nodes: number;
  /** The shared accept instruction is charged separately. */
  readonly states: number;
}

type AtomOp = Exclude<(typeof Op)[keyof typeof Op], typeof Op.Accept | typeof Op.Split>;
type Atom = { kind: 'atom'; op: AtomOp; operand: number; count: number };
export type PatternNode = Size &
  (
    | Atom
    | { kind: 'concat' | 'choice'; left: PatternNode; right: PatternNode }
    | { kind: 'repeat'; child: PatternNode; minimum: number; maximum: number }
  );

export interface PatternPlan {
  readonly root: PatternNode;
  /** A class site owns one table, even inside a repeated group. */
  readonly intervals: readonly number[];
}

export function checkSize(size: Size, intervals: number, offset: number): void {
  if (size.nodes > PatternLimit.Expansion) rejectPattern(PatternReason.Expansion, offset);
  const states = size.states + 1;
  if (states > PatternLimit.States) rejectPattern(PatternReason.States, offset);
  if (
    programWords(states, intervals) * WordBytes > PatternLimit.ProgramBytes ||
    workspaceWords(states) * WordBytes > PatternLimit.WorkspaceBytes
  )
    rejectPattern(PatternReason.Storage, offset);
}

function atom(op: AtomOp, operand = 0, count = 0): PatternNode {
  return { kind: 'atom', op, operand, count, nodes: 1, states: 1 };
}

function combine(
  kind: 'concat' | 'choice',
  left: PatternNode | undefined,
  right: PatternNode,
): PatternNode {
  if (!left) return right;
  return {
    kind,
    left,
    right,
    nodes: left.nodes + right.nodes + 1,
    states: left.states + right.states + Number(kind === 'choice'),
  };
}

interface Group {
  start: number;
  intervalStart: number;
  alternatives?: PatternNode;
  sequence?: PatternNode;
}

function finish(group: Group): PatternNode {
  return combine('choice', group.alternatives, group.sequence ?? atom(Op.Jump));
}

function decimal(source: PatternSource): number {
  return source.text.charCodeAt(source.pos) - 48;
}

function bound(source: PatternSource, start: number): number {
  const first = source.pos;
  let value = 0;
  for (let next = decimal(source); next >= 0 && next <= 9; next = decimal(source)) {
    if (source.pos > first && value === 0) rejectPattern(PatternReason.Syntax, source.pos);
    // Stop at the first excess digit. No multiplication ever receives an operand over 100.
    value = value * 10 + next;
    if (value > PatternLimit.Repeat) rejectPattern(PatternReason.Repeat, start);
    source.pos++;
  }
  if (source.pos === first) rejectPattern(PatternReason.Syntax, first);
  return value;
}

function quantifier(source: PatternSource): boolean {
  const ch = source.peek();
  return ch === '?' || ch === '*' || ch === '+' || ch === '{';
}

function repeat(source: PatternSource, child: PatternNode, assertion: boolean): PatternNode {
  if (!quantifier(source)) return child;
  const start = source.pos;
  if (assertion) rejectPattern(PatternReason.Syntax, start);
  const marker = source.peek();
  source.pos++;
  let minimum = marker === '+' ? 1 : 0;
  let maximum = marker === '?' ? 1 : Infinity;
  if (marker === '{') {
    minimum = bound(source, start);
    maximum = source.take(',')
      ? source.peek() === '}'
        ? Infinity
        : bound(source, start)
      : minimum;
    if (!source.take('}')) rejectPattern(PatternReason.Syntax, source.pos);
    if (minimum > maximum) rejectPattern(PatternReason.Syntax, start);
  }
  if (quantifier(source)) {
    const modifier = source.peek() === '?' || source.peek() === '+';
    rejectPattern(modifier ? PatternReason.Unsupported : PatternReason.Syntax, source.pos);
  }
  if (maximum === 0) return atom(Op.Jump);
  // For {m,} the last required copy loops. {0,} is a single starred copy.
  const copies = maximum === Infinity ? Math.max(1, minimum) : maximum;
  const splits = maximum === Infinity ? 1 : maximum - minimum;
  // Child sizes are already bounded. Include joins and optional or looping splits.
  return {
    kind: 'repeat',
    child,
    minimum,
    maximum,
    nodes: Math.min(PatternLimit.Expansion + 1, child.nodes * copies + copies - 1 + splits),
    states: Math.min(PatternLimit.States + 1, child.states * copies + splits),
  };
}

function parse(source: PatternSource): PatternPlan {
  const parents: Group[] = [];
  const intervals: number[] = [];
  let group: Group = { start: 0, intervalStart: 0 };
  while (source.peek()) {
    let start = source.pos;
    if (source.take('(')) {
      if (parents.length >= PatternLimit.Depth) rejectPattern(PatternReason.Depth, start);
      if (source.take('?') && !source.take(':')) {
        if (!source.peek()) rejectPattern(PatternReason.Syntax, source.pos);
        rejectPattern(PatternReason.Unsupported, start);
      }
      parents.push(group);
      group = { start, intervalStart: intervals.length };
      continue;
    }
    if (source.take('|')) {
      group.alternatives = finish(group);
      delete group.sequence;
      // Even an empty next branch needs a split and one instruction.
      checkSize(finish(group), intervals.length, start);
      continue;
    }
    let node: PatternNode;
    let assertion = false;
    let intervalStart = intervals.length;
    if (source.take(')')) {
      const parent = parents.pop();
      if (!parent) rejectPattern(PatternReason.Syntax, start);
      const body = finish(group);
      node = { ...body, nodes: body.nodes + 1 };
      start = group.start;
      intervalStart = group.intervalStart;
      group = parent;
    } else if (source.take('^')) {
      assertion = true;
      node = atom(Op.Start);
    } else if (source.take('$')) {
      assertion = true;
      node = atom(Op.End);
    } else if (source.take('.')) node = atom(Op.Dot);
    else {
      if (quantifier(source) || source.peek() === '}' || source.peek() === ']')
        rejectPattern(PatternReason.Syntax, start);
      const value = source.take('[') ? source.characterClass(start) : source.unit(false);
      if (typeof value === 'number') node = atom(Op.Literal, value);
      else {
        node = atom(Op.Class, intervals.length, value.length);
        for (const [lo, hi] of value) intervals.push(lo, hi);
      }
    }
    checkSize(node, intervals.length, start);
    const at = source.pos;
    const repeated = repeat(source, node, assertion);
    // Distinguish an overflowing atom from an overflowing quantifier.
    // {0} replaces the atom with a jump, so only the jump contributes.
    if (node !== repeated && repeated.kind === 'atom' && repeated.op === Op.Jump) {
      intervals.length = intervalStart;
    } else if (node !== repeated && repeated.kind === 'repeat') {
      const base = combine('concat', group.sequence, node);
      checkSize(combine('choice', group.alternatives, base), intervals.length, start);
    }
    group.sequence = combine('concat', group.sequence, repeated);
    checkSize(finish(group), intervals.length, node === repeated ? start : at);
  }
  if (parents.length) rejectPattern(PatternReason.Syntax, source.pos);
  const root = finish(group);
  checkSize(root, intervals.length, source.pos);
  return { root, intervals };
}

export function planPattern(pattern: string): PatternPlan | Extract<PatternCheck, { ok: false }> {
  if (typeof pattern !== 'string') return { ok: false, reason: PatternReason.Syntax, offset: 0 };
  if (pattern.length > PatternLimit.Source)
    return { ok: false, reason: PatternReason.Length, offset: PatternLimit.Source };
  try {
    return parse(new PatternSource(pattern));
  } catch (error) {
    if (!(error instanceof PatternIssue)) throw error;
    return { ok: false, reason: error.reason, offset: error.offset };
  }
}

export function checkPattern(pattern: string): PatternCheck {
  const result = planPattern(pattern);
  return 'root' in result ? { ok: true } : result;
}
