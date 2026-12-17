import { InstructionWords, Op, programWords } from './pattern-limits';
import type { PatternNode, PatternPlan } from './pattern-parser';

type Task =
  | PatternNode
  | { kind: 'branch'; other: PatternNode; tail: number }
  | { kind: 'join'; alternative: number }
  | { kind: 'optional'; child: PatternNode }
  | { kind: 'loop'; split: number; star: boolean };

/**
 * Emit backwards, passing the index of the known continuation to each child. A concatenation needs
 * no jump or patch list. Only a loop's own split needs a fixup. A counted repetition pushes
 * references, never copied subtrees.
 */
export function emitPattern({ root, intervals }: PatternPlan): Uint16Array {
  const count = root.states + 1;
  const table = programWords(count, 0);
  const program = new Uint16Array(table + intervals.length);
  program.set(intervals, table);
  let pc = 0;
  function emit(op: number, next: number, operand = 0, size = 0) {
    const index = ++pc * InstructionWords;
    program[index] = op;
    program[index + 1] = next;
    program[index + 2] = operand;
    program[index + 3] = size;
    return pc;
  }
  let entry = emit(Op.Accept, 0);
  const tasks: Task[] = [root];
  while (tasks.length) {
    const node = tasks.pop();
    if (!node) break;
    switch (node.kind) {
      case 'atom':
        entry = emit(
          node.op,
          entry,
          node.op === Op.Class ? table + node.operand : node.operand,
          node.count,
        );
        break;
      case 'concat':
        tasks.push(node.left, node.right);
        break;
      case 'choice':
        tasks.push({ kind: 'branch', other: node.left, tail: entry }, node.right);
        break;
      case 'branch':
        tasks.push({ kind: 'join', alternative: entry }, node.other);
        entry = node.tail;
        break;
      case 'join':
        entry = emit(Op.Split, entry, node.alternative);
        break;
      case 'optional':
        tasks.push({ kind: 'join', alternative: entry }, node.child);
        break;
      case 'repeat': {
        const { minimum, maximum, child } = node;
        const looping = maximum === Infinity;
        const required = looping ? minimum - 1 : minimum;
        for (let i = 0; i < required; i++) tasks.push(child);
        if (looping) {
          entry = emit(Op.Split, 0, entry);
          tasks.push({ kind: 'loop', split: entry, star: minimum === 0 }, child);
        } else {
          for (let i = minimum; i < maximum; i++) tasks.push({ kind: 'optional', child });
        }
        break;
      }
      case 'loop':
        program[node.split * InstructionWords + 1] = entry;
        if (node.star) entry = node.split;
        break;
    }
  }
  program[0] = entry;
  program[1] = count;
  return program;
}
