/**
 * Bounded tool scheduling with an allowlist, side-effect approval and explicit
 * idempotency semantics.
 *
 * Rules:
 * - a tool not on the allowlist is never executed;
 * - a tool with side effects runs only after explicit approval;
 * - a NON-idempotent tool is never retried automatically;
 * - the total number of executions is capped.
 */

export interface ToolSpec {
  name: string;
  /** Safe to retry after a transport failure. */
  idempotent: boolean;
  /** Mutates the world (write, send, book, delete). */
  sideEffects: boolean;
}

export interface ToolCall {
  id: string;
  name: string;
  args?: Record<string, unknown>;
}

export type ToolStatus =
  | 'ok'
  | 'error'
  | 'refused'
  | 'not_allowed'
  | 'needs_approval'
  | 'call_limit_exhausted';

export interface ToolOutcome {
  callId: string;
  status: ToolStatus;
  output?: string;
  error?: string;
  attempts: number;
}

export interface ToolSchedulerOptions {
  allowlist: string[];
  /** Explicit approval for side-effecting calls; false/absent means no. */
  approveSideEffects?: (call: ToolCall) => boolean;
  maxCalls?: number;
  /** Extra attempts for idempotent tools only. */
  retryLimit?: number;
}

export class ToolScheduler {
  private calls = 0;

  constructor(
    private readonly tools: ToolSpec[],
    private readonly opts: ToolSchedulerOptions
  ) {}

  private spec(name: string): ToolSpec | undefined {
    return this.tools.find((t) => t.name === name);
  }

  async execute(call: ToolCall, run: (call: ToolCall) => Promise<string>): Promise<ToolOutcome> {
    const spec = this.spec(call.name);
    if (!spec || !this.opts.allowlist.includes(call.name)) {
      return { callId: call.id, status: 'not_allowed', attempts: 0 };
    }
    if (spec.sideEffects && !this.opts.approveSideEffects?.(call)) {
      return { callId: call.id, status: 'needs_approval', attempts: 0 };
    }
    const maxCalls = this.opts.maxCalls ?? Infinity;
    if (this.calls >= maxCalls) {
      return { callId: call.id, status: 'call_limit_exhausted', attempts: 0 };
    }

    const maxAttempts = spec.idempotent ? 1 + Math.max(0, this.opts.retryLimit ?? 0) : 1;
    let lastError = 'unknown error';
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      this.calls++;
      try {
        const output = await run(call);
        return { callId: call.id, status: 'ok', output, attempts: attempt };
      } catch (e) {
        lastError = e instanceof Error ? e.message : String(e);
      }
    }
    return { callId: call.id, status: 'error', error: lastError, attempts: maxAttempts };
  }

  get callCount(): number {
    return this.calls;
  }
}
