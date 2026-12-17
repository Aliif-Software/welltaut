import { PatternLimit, WordBytes, patternProblems, type PatternCheck } from './pattern-limits';

export type CompiledPattern = Uint16Array | Extract<PatternCheck, { ok: false }>;

// Records are [word length, key length, reason (one-based or zero), offset, ...key, ...program].
// The index holds only word offsets. No caller strings, ASTs or subject results survive a lookup.
const header = 4;
const capacity = PatternLimit.CacheBytes / WordBytes;
const largest = header + PatternLimit.Source + PatternLimit.ProgramBytes / WordBytes;

/** A single FIFO ring. Each savepoint needs just the length of the append-only suffix. */
export class PatternCache {
  private arena: Uint16Array | undefined;
  private readonly slots: number[] = [];
  private depth = 0;

  begin(): number {
    this.depth++;
    return this.slots.length;
  }

  end(mark: number, commit: boolean): void {
    if (!this.depth) return; // Destroying an engine cancels all outstanding frames.
    if (!commit) {
      while (this.slots.length > mark) this.erase(this.slots.pop());
      if (!mark) this.arena = undefined;
    }
    this.depth--;
    if (!this.depth && commit && this.slots.length > mark) this.reserve();
  }

  clear(): void {
    this.slots.length = 0;
    this.depth = 0;
    this.arena = undefined;
  }

  get(source: string): CompiledPattern | undefined {
    const words = this.arena;
    if (!words || source.length > PatternLimit.Source) return;
    records: for (const start of this.slots) {
      if (words[start + 1] !== source.length) continue;
      const key = start + header;
      for (let i = 0; i < source.length; i++)
        if (words[key + i] !== source.charCodeAt(i)) continue records;
      const reason = patternProblems[(words[start + 2] as number) - 1];
      if (reason) return { ok: false, reason, offset: words[start + 3] as number };
      return words.subarray(key + source.length, start + (words[start] as number));
    }
  }

  private erase(start: number | undefined): void {
    const words = this.arena;
    if (words && start !== undefined) words.fill(0, start, start + (words[start] as number));
  }

  private free(length: number): number | undefined {
    if (this.slots.length >= PatternLimit.Entries) return;
    const first = this.slots[0];
    const last = this.slots.at(-1);
    if (first === undefined || last === undefined || !this.arena) return 0;
    const end = last + (this.arena[last] as number);
    if (last < first) return end + length <= first ? end : undefined;
    if (end + length <= capacity) return end;
    return length <= first ? 0 : undefined;
  }

  // Keep room for one maximum-size speculative insert. When the suffix
  // fills, further misses run uncached. Never evict a parent on a miss.
  private reserve(): void {
    while (this.free(largest) === undefined) this.erase(this.slots.shift());
  }

  put(source: string, result: CompiledPattern): void {
    if (source.length > PatternLimit.Source) return;
    const program = result instanceof Uint16Array;
    if (program && result.byteLength > PatternLimit.ProgramBytes) return;
    const length = header + source.length + (program ? result.length : 0);
    const start = this.free(length);
    if (start === undefined) return;
    const words = (this.arena ??= new Uint16Array(capacity));
    words[start] = length;
    words[start + 1] = source.length;
    words[start + 2] = program ? 0 : patternProblems.indexOf(result.reason) + 1;
    words[start + 3] = program ? 0 : result.offset;
    const key = start + header;
    for (let i = 0; i < source.length; i++) words[key + i] = source.charCodeAt(i);
    if (program) words.set(result, key + source.length);
    this.slots.push(start);
    if (!this.depth) this.reserve();
  }
}
