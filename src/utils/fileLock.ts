/**
 * Cross-process file mutex used by the JSONL fallback stores and durable
 * ledger. Uses the atomic O_EXCL create (`openSync(..., 'wx')`) with stale-lock
 * breaking and bounded waiting.
 */

import { closeSync, mkdirSync, openSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';

export const LOCK_STALE_MS = 10_000;
export const LOCK_TIMEOUT_MS = 5_000;

export function sleepSync(ms: number): void {
  if (ms <= 0) return;
  const sab = new SharedArrayBuffer(4);
  const view = new Int32Array(sab);
  Atomics.wait(view, 0, 0, ms);
}

export function withFileLock<T>(lockPath: string, fn: () => T, timeoutMs = LOCK_TIMEOUT_MS): T {
  mkdirSync(dirname(lockPath), { recursive: true });
  const start = Date.now();
  let fd: number | null = null;
  while (fd === null) {
    try {
      fd = openSync(lockPath, 'wx');
      try {
        writeSync(fd, `${process.pid}\n`);
      } catch {
        /* best effort owner note */
      }
    } catch (err: any) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          try {
            unlinkSync(lockPath);
          } catch {
            /* another process broke it first */
          }
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() - start > timeoutMs) {
        throw new Error(`Timed out waiting for memory file lock ${lockPath}`);
      }
      sleepSync(10);
    }
  }
  try {
    return fn();
  } finally {
    try {
      closeSync(fd);
    } catch {
      /* already closed */
    }
    try {
      unlinkSync(lockPath);
    } catch {
      /* already removed */
    }
  }
}
