/**
 * Bounded parallel execution with a concurrency cap and cancellation.
 *
 * Never launches more than `maxConcurrency` tasks, and starts no new task once
 * the signal aborts. Failures are returned per item, never swallowed.
 */

export type ParallelOutcome<T, R> =
  | { item: T; index: number; ok: true; value: R }
  | { item: T; index: number; ok: false; error: unknown };

export interface ParallelOptions {
  maxConcurrency: number;
  signal?: AbortSignal;
}

export async function runParallel<T, R>(
  items: T[],
  fn: (item: T, index: number) => Promise<R>,
  opts: ParallelOptions
): Promise<Array<ParallelOutcome<T, R>>> {
  const limit = Math.max(1, Math.floor(opts.maxConcurrency));
  const results: Array<ParallelOutcome<T, R>> = new Array(items.length);
  let next = 0;

  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      if (opts.signal?.aborted) {
        results[index] = { item: items[index], index, ok: false, error: new Error('aborted') };
        continue;
      }
      const item = items[index];
      try {
        results[index] = { item, index, ok: true, value: await fn(item, index) };
      } catch (error) {
        results[index] = { item, index, ok: false, error };
      }
    }
  };

  const workers = Array.from({ length: Math.min(limit, items.length) }, () => worker());
  await Promise.all(workers);
  return results;
}
