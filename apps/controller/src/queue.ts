/** Runs tasks with the same key one after another. Tasks with different keys run in parallel. */
export class KeyedQueue {
  #last = new Map<string, Promise<void>>();
  #counts = new Map<string, number>();

  /** How many tasks with this key run or wait. */
  count(key: string): number {
    return this.#counts.get(key) ?? 0;
  }

  /** The keys whose tasks run or wait. */
  keys(): IterableIterator<string> {
    return this.#counts.keys();
  }

  run<T>(key: string, task: () => Promise<T>): Promise<T> {
    this.#counts.set(key, this.count(key) + 1);
    const result = (this.#last.get(key) ?? Promise.resolve()).then(task);
    const forget = () => {
      this.#counts.set(key, this.count(key) - 1);
      if (this.#last.get(key) !== settled) return;
      this.#last.delete(key);
      this.#counts.delete(key);
    };
    const settled: Promise<void> = result.then(forget, forget);
    this.#last.set(key, settled);
    return result;
  }
}

/** Runs at most `count` tasks at once. The others wait in order. */
export class Slots {
  #free: number;
  #waiting: (() => void)[] = [];

  constructor(count: number) {
    this.#free = count;
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.#free > 0) this.#free--;
    else await new Promise<void>((resolve) => this.#waiting.push(resolve));
    try {
      return await task();
    } finally {
      const next = this.#waiting.shift();
      if (next) next();
      else this.#free++;
    }
  }
}
