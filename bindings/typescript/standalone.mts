import type { GraphCommand, PatternResult, Runtime, Session } from './protocol.mjs';
import { request } from './request.mts';

type Host = Pick<Runtime, 'createSession'>;
type Owner = { session: Session; references: number };
type Handle = { owner: Owner; id: number };

function graph(session: Session, command: GraphCommand) {
  return request(session, { graph: command }).result;
}

function release({ owner, id }: Handle) {
  if (--owner.references === 0) owner.session.dispose();
  else graph(owner.session, { op: 'release', id });
}

// The public graph supports independent clones. Each clone shares a transport
// with its parent while owning a separate native graph. Dispose is also
// available to callers with a deterministic lifetime.
export function createGraphClass(runtime: Host) {
  const cleanup = typeof FinalizationRegistry === 'function' ? new FinalizationRegistry<Handle>(release) : undefined;
  return class DependencyGraph {
    readonly #owner: Owner;
    readonly #id: number;
    #disposed = false;

    constructor(parent?: DependencyGraph) {
      if (parent) {
        this.#owner = parent.#owner;
        this.#id = parent.#run({ op: 'clone', id: parent.#id }) as number;
        this.#owner.references++;
      } else {
        const session = runtime.createSession();
        this.#owner = { session, references: 1 };
        try {
          this.#id = graph(session, { op: 'create' }) as number;
        } catch (error) {
          session.dispose();
          throw error;
        }
      }
      cleanup?.register(this, { owner: this.#owner, id: this.#id }, this);
    }
    #run(command: GraphCommand) {
      if (this.#disposed) throw new Error('Graph is disposed');
      return graph(this.#owner.session, command);
    }
    dispose() {
      if (this.#disposed) return;
      this.#disposed = true;
      cleanup?.unregister(this);
      release({ owner: this.#owner, id: this.#id });
    }
    register(path: string, paths: string[]) {
      this.#run({ id: this.#id, op: 'register', path, paths });
    }
    unregister(path: string) {
      this.#run({ id: this.#id, op: 'unregister', path });
    }
    resetDynamic() {
      this.#run({ id: this.#id, op: 'reset' });
    }
    clearDynamicEdgesForPrefix(path: string) {
      this.#run({ id: this.#id, op: 'clear', path });
    }
    replaceWildcardEdges(path: string, paths: string[]) {
      this.#run({ id: this.#id, op: 'replace', path, paths });
    }
    addWildcardEdge(path: string, member: string) {
      this.#run({ id: this.#id, op: 'add', path, member });
    }
    removeWildcardEdge(path: string, member: string) {
      this.#run({ id: this.#id, op: 'remove', path, member });
    }
    wireWildcardEdgesForTarget(path: string, values: ReadonlyMap<string, ReadonlySet<string>>) {
      const columns = Object.fromEntries([...values].map(([key, paths]) => [key, [...paths]]));
      this.#run({ id: this.#id, op: 'wire', path, columns });
    }
    clone(): DependencyGraph {
      return new DependencyGraph(this);
    }
    hasPath(path: string) {
      return this.#run({ id: this.#id, op: 'has', path }) as boolean;
    }
    getDependencies(path: string) {
      return this.#run({ id: this.#id, op: 'dependencies', path }) as string[];
    }
    getDependents(path: string) {
      return this.#run({ id: this.#id, op: 'dependents', path }) as string[];
    }
    getExecutionPlan(paths: string[]) {
      return this.#run({ id: this.#id, op: 'plan', paths }) as string[];
    }
    detectCycles() {
      return this.#run({ id: this.#id, op: 'cycles' }) as string[][];
    }
  };
}

function units(text: string, limit: number) {
  const result: number[] = [];
  for (let i = 0; i < text.length && i <= limit; i++) result.push(text.charCodeAt(i));
  return result;
}

export function createPatternTools(runtime: Host) {
  function run(pattern: string, input?: string) {
    const session = runtime.createSession();
    try {
      return request(session, {
        pattern: { source: units(pattern, 200), ...(input !== undefined && { subject: units(input, 16384) }) },
      }).result;
    } finally {
      session.dispose();
    }
  }

  return bindPatternTools(run);
}

export function bindPatternTools(run: (pattern: string, input?: string) => PatternResult) {
  function checkPattern(pattern: string) {
    if (typeof pattern !== 'string') return { ok: false, reason: 'syntax', offset: 0 } as const;
    return run(pattern);
  }
  function testPattern(input: string, pattern: string) {
    if (typeof input !== 'string' || typeof pattern !== 'string')
      return { ok: false, error: { code: 'EVAL_TYPE_MISMATCH', message: 'MATCH expected two strings' } } as const;
    const result = run(pattern, input);
    if (result.ok) return { ok: true, value: result.value! } as const;
    return {
      ok: false,
      error: {
        code: 'EVAL_INVALID_ARGUMENT',
        patternProblem: result.reason,
        message: 'MATCH failed (' + result.reason + ').',
      },
    } as const;
  }
  return { checkPattern, testPattern };
}
