export class AsyncQueue<T> implements AsyncIterable<T> {
  private values: T[] = [];
  private waiters: Array<(result: IteratorResult<T>) => void> = [];
  private closed = false;

  constructor(private readonly limit = 128) {}

  get size(): number {
    return this.values.length;
  }

  /** Returns false when the bounded queue is full. */
  push(value: T): boolean {
    if (this.closed) return false;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter({ value, done: false });
      return true;
    }
    if (this.values.length >= this.limit) return false;
    this.values.push(value);
    return true;
  }

  /**
   * Latest-only producer policy. Returns the number of queued stale values replaced,
   * or null when closed. A waiting consumer receives the new value directly.
   */
  pushLatest(value: T): number | null {
    if (this.closed) return null;
    const waiter = this.waiters.shift();
    if (waiter) {
      this.values = [];
      waiter({ value, done: false });
      return 0;
    }
    const dropped = this.values.length;
    this.values = [value];
    return dropped;
  }

  /** Return a stable snapshot of pending values, excluding the active consumer. */
  snapshot(): T[] {
    return [...this.values];
  }

  /**
   * Atomically transform pending values. A null result removes that value;
   * waiters and the currently executing value are never modified.
   */
  updateWhere(predicate: (value: T) => boolean, update: (value: T) => T | null): { updated: T[]; removed: T[] } {
    const updated: T[] = [];
    const removed: T[] = [];
    const retained: T[] = [];
    for (const value of this.values) {
      if (!predicate(value)) {
        retained.push(value);
        continue;
      }
      const next = update(value);
      if (next === null) removed.push(value);
      else {
        retained.push(next);
        updated.push(next);
      }
    }
    this.values = retained;
    return { updated, removed };
  }

  /** Remove matching pending values without disturbing the active consumer. */
  removeWhere(predicate: (value: T) => boolean): T[] {
    const removed: T[] = [];
    const retained: T[] = [];
    for (const value of this.values) {
      if (predicate(value)) removed.push(value);
      else retained.push(value);
    }
    this.values = retained;
    return removed;
  }

  close(): void {
    this.closed = true;
    this.values = [];
    for (const waiter of this.waiters.splice(0)) waiter({ value: undefined, done: true });
  }

  private next(): Promise<IteratorResult<T>> {
    const value = this.values.shift();
    if (value !== undefined) return Promise.resolve({ value, done: false });
    if (this.closed) return Promise.resolve({ value: undefined, done: true });
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  async *[Symbol.asyncIterator](): AsyncIterator<T> {
    while (true) {
      const result = await this.next();
      if (result.done) return;
      yield result.value;
    }
  }
}

export class LatestSlot<T> {
  private current: T | null = null;
  private revision = 0;

  replace(value: T): void {
    this.current = value;
    this.revision += 1;
  }

  get value(): T | null {
    return this.current;
  }

  get version(): number {
    return this.revision;
  }
}

interface Waiter {
  resolve: (version: number) => void;
}

export interface ChangeWait {
  promise: Promise<number>;
  cancel: () => void;
}

/** A versioned wake-up signal. Slow consumers see the latest version, not a backlog. */
export class ChangeSignal {
  private revision = 0;
  private waiters = new Set<Waiter>();

  get version(): number {
    return this.revision;
  }

  notify(): number {
    this.revision += 1;
    for (const waiter of this.waiters) waiter.resolve(this.revision);
    this.waiters.clear();
    return this.revision;
  }

  wait(after: number): ChangeWait {
    if (this.revision > after) {
      return { promise: Promise.resolve(this.revision), cancel: () => undefined };
    }
    let waiter: Waiter;
    const promise = new Promise<number>((resolve) => {
      waiter = { resolve };
      this.waiters.add(waiter);
    });
    return {
      promise,
      cancel: () => this.waiters.delete(waiter),
    };
  }
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

export function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(0, ms));
    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      reject(abortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function abortError(): Error {
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  return error;
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

export const monotonicNow = (): number =>
  typeof performance !== 'undefined' ? performance.now() : Date.now();
