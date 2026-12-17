import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';

import {
  InstructionWords,
  Op,
  PatternIssue,
  PatternLimit,
  PatternReason,
} from '../src/core/pattern-limits';
import { PatternMachine } from '../src/core/pattern-machine';
import { planPattern } from '../src/core/pattern-parser';
import { emitPattern } from '../src/core/pattern-program';

export function record(data: object) {
  if (process.env.WT_PATTERN_COUNTS)
    appendFileSync(process.env.WT_PATTERN_COUNTS, JSON.stringify(data) + '\n');
}

export function compile(source: string) {
  const plan = planPattern(source);
  if (!('root' in plan)) throw new Error(JSON.stringify({ source, plan }));
  const program = emitPattern(plan);
  assert.equal(program[1], plan.root.states + 1);
  assert(program.byteLength <= PatternLimit.ProgramBytes);
  return { plan, program };
}

interface Queue {
  generation: Uint16Array;
  queue: Uint16Array;
  size: number;
}

interface Machine {
  remaining: number;
  current: Queue;
  pending: Queue;
  charge(): void;
  enqueue(queue: Queue, pc: number, generation: number): void;
  inClass(unit: number, start: number, count: number): boolean;
}

// Intercept one instance only. Decode each first visit from the actual queue
// and predict the next charge using the opcode. No counter in published code.
export function observe(program: Uint16Array, subject: string) {
  const machine = new PatternMachine(program);
  const m = machine as unknown as Machine;
  const { charge, enqueue, inClass } = m;
  const states = Number(program[1]);
  const workspace = [m.current, m.pending].reduce(
    (sum, f) => sum + f.queue.byteLength + f.generation.byteLength,
    0,
  );
  const counts = {
    resets: 0,
    injections: 0,
    epsilon: 0,
    consuming: 0,
    visits: 0,
    assertions: 0,
    tests: 0,
    comparisons: 0,
  };
  let peak = 0,
    duplicates = 0,
    probes = 0,
    comparisonPeak = 0;
  let queue: Queue | undefined;
  let index = 0;
  let edge: 'injections' | 'epsilon' | 'consuming' | undefined;
  let check: 'assertions' | 'tests' | undefined;
  let searching = false;
  let refused = false;
  const seen = new Uint16Array(states + 1);
  const units = () => Object.values(counts).reduce((a, b) => a + b, 0);
  let outcome: boolean | typeof PatternReason.Steps;
  try {
    m.charge = () => {
      if (m.remaining === 0) refused = true;
      charge.call(m);
      if (edge) counts[edge]++;
      else if (searching) counts.comparisons++;
      else if (check) {
        counts[check]++;
        check = undefined;
      } else if (queue !== m.current) {
        queue = m.current;
        counts.resets++;
        index = 0;
      } else {
        assert(index < queue.size);
        const pc = Number(queue.queue[index++]);
        assert(pc >= 1 && pc <= states && seen[pc] !== counts.resets);
        seen[pc] = counts.resets;
        counts.visits++;
        const op = Number(program[pc * InstructionWords]);
        if (op === Op.Start || op === Op.End) check = 'assertions';
        else if (op >= Op.Dot && counts.resets <= subject.length) check = 'tests';
      }
    };
    m.enqueue = (target, pc, generation) => {
      assert(!check);
      edge =
        counts.injections < counts.resets
          ? 'injections'
          : target === m.current
            ? 'epsilon'
            : 'consuming';
      const duplicate = target.generation[pc] === generation;
      const size = target.size;
      const before = m.remaining;
      enqueue.call(m, target, pc, generation);
      assert(m.remaining === before - 1 && target.size === size + Number(!duplicate));
      probes++;
      if (duplicate) duplicates++;
      peak = Math.max(peak, target.size);
      edge = undefined;
    };
    m.inClass = (unit, start, count) => {
      assert(!check);
      searching = true;
      const before = counts.comparisons;
      try {
        return inClass.call(m, unit, start, count);
      } finally {
        comparisonPeak = Math.max(comparisonPeak, counts.comparisons - before);
        searching = false;
      }
    };
    try {
      outcome = machine.run(subject);
      assert(!check && !refused);
    } catch (error) {
      if (!(error instanceof PatternIssue) || error.reason !== PatternReason.Steps) throw error;
      assert(refused && error.offset === 0 && m.remaining === 0);
      outcome = error.reason;
    }
    const total = units();
    const boundaries = subject.length + 1;
    assert.equal(total, PatternLimit.Steps - m.remaining);
    assert.equal(probes, counts.injections + counts.epsilon + counts.consuming);
    assert(counts.injections <= counts.resets && counts.resets <= boundaries);
    assert(counts.visits <= boundaries * states && peak <= states);
    assert(counts.epsilon + counts.consuming <= 2 * counts.visits);
    assert(comparisonPeak <= 9 && counts.comparisons <= counts.tests * 9);
    assert(total <= Math.min(PatternLimit.Steps, boundaries * (13 * states + 1)));
    assert(program.byteLength + workspace <= PatternLimit.WorkspaceBytes);
    return {
      ...counts,
      duplicates,
      probes,
      peak,
      comparisonPeak,
      total,
      outcome,
      states,
      workspace,
      program: program.byteLength,
    };
  } finally {
    Reflect.deleteProperty(m, 'charge');
    Reflect.deleteProperty(m, 'enqueue');
    Reflect.deleteProperty(m, 'inClass');
  }
}
