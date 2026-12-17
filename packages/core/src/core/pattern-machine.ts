import {
  InstructionWords,
  Op,
  PatternLimit,
  PatternReason,
  WordBytes,
  rejectPattern,
  workspaceWords,
} from './pattern-limits';

interface Frontier {
  readonly queue: Uint16Array;
  readonly generation: Uint16Array;
  size: number;
}

function frontier(length: number): Frontier {
  return { queue: new Uint16Array(length), generation: new Uint16Array(length), size: 0 };
}

/**
 * Two queues share all search starts. Mark before enqueueing, even on epsilon transitions. A
 * generation fits in 16 bits at the input ceiling.
 */
export class PatternMachine {
  private remaining: number = PatternLimit.Steps;
  private current: Frontier;
  private pending: Frontier;

  constructor(private readonly program: Uint16Array) {
    const states = program[1] as number;
    if (workspaceWords(states) * WordBytes > PatternLimit.WorkspaceBytes)
      rejectPattern(PatternReason.Storage, 0);
    this.current = frontier(states + 1);
    this.pending = frontier(states + 1);
  }

  private charge(): void {
    if (this.remaining === 0) rejectPattern(PatternReason.Steps, 0);
    this.remaining--;
  }

  /** Charge the start or edge before probing the generation, including duplicates. */
  private enqueue(target: Frontier, pc: number, generation: number): void {
    this.charge();
    if (target.generation[pc] === generation) return;
    target.generation[pc] = generation;
    target.queue[target.size++] = pc;
  }

  private inClass(unit: number, start: number, count: number): boolean {
    const words = this.program;
    let lo = 0,
      hi = count;
    while (lo < hi) {
      this.charge();
      const middle = (lo + hi) >>> 1;
      const offset = start + 2 * middle;
      if (unit < (words[offset] as number)) hi = middle;
      else if (unit > (words[offset + 1] as number)) lo = middle + 1;
      else return true;
    }
    return false;
  }

  private matches(op: number, input: string, at: number, operand: number, count: number): boolean {
    this.charge();
    const unit = input.charCodeAt(at);
    if (op === Op.Literal) return unit === operand;
    if (op === Op.Dot) return unit !== 10 && unit !== 13 && unit !== 0x2028 && unit !== 0x2029;
    return this.inClass(unit, operand, count);
  }

  run(input: string): boolean {
    const words = this.program;
    for (let at = 0; at <= input.length; at++) {
      this.charge();
      const queue = this.current;
      const next = this.pending;
      next.size = 0;
      const generation = at + 1;
      this.enqueue(queue, words[0] as number, generation);
      for (let i = 0; i < queue.size; i++) {
        this.charge();
        const index = (queue.queue[i] as number) * InstructionWords;
        const op = words[index] as number;
        if (op === Op.Accept) return true;
        const target = words[index + 1] as number;
        const operand = words[index + 2] as number;
        if (op === Op.Split || op === Op.Jump) {
          this.enqueue(queue, target, generation);
          if (op === Op.Split) this.enqueue(queue, operand, generation);
        } else if (op === Op.Start || op === Op.End) {
          this.charge();
          if (at === (op === Op.Start ? 0 : input.length)) this.enqueue(queue, target, generation);
        } else if (
          at < input.length &&
          this.matches(op, input, at, operand, words[index + 3] as number)
        ) {
          this.enqueue(next, target, generation + 1);
        }
      }
      this.current = next;
      this.pending = queue;
    }
    return false;
  }
}
