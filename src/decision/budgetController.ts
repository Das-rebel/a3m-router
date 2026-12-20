/**
 * Per-request budget and termination control for the execution harness.
 *
 * Every limit is a hard cap: the harness stops rather than overspending, and
 * reports a terminal reason instead of silently continuing.
 */

export type TerminalReason =
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'budget-exhausted'
  | 'deadline-exceeded'
  | 'model-calls-exhausted'
  | 'tool-calls-exhausted'
  | 'verification-failed'
  | 'partial';

export interface BudgetLimits {
  maxCostUsd?: number;
  maxWallClockMs?: number;
  maxModelCalls?: number;
  maxToolCalls?: number;
  maxParallelism?: number;
}

export interface BudgetState {
  costUsdSpent: number;
  modelCalls: number;
  toolCalls: number;
  startedMs: number;
}

export class BudgetController {
  readonly limits: BudgetLimits;
  private state: BudgetState;
  private readonly now: () => number;

  constructor(limits: BudgetLimits = {}, now: () => number = Date.now) {
    this.limits = limits;
    this.now = now;
    this.state = { costUsdSpent: 0, modelCalls: 0, toolCalls: 0, startedMs: now() };
  }

  get snapshot(): BudgetState & { elapsedMs: number } {
    return { ...this.state, elapsedMs: this.now() - this.state.startedMs };
  }

  get remainingCostUsd(): number {
    return this.limits.maxCostUsd == null ? Infinity : Math.max(0, this.limits.maxCostUsd - this.state.costUsdSpent);
  }

  get remainingModelCalls(): number {
    return this.limits.maxModelCalls == null ? Infinity : Math.max(0, this.limits.maxModelCalls - this.state.modelCalls);
  }

  get remainingToolCalls(): number {
    return this.limits.maxToolCalls == null ? Infinity : Math.max(0, this.limits.maxToolCalls - this.state.toolCalls);
  }

  get remainingMs(): number {
    return this.limits.maxWallClockMs == null
      ? Infinity
      : Math.max(0, this.limits.maxWallClockMs - (this.now() - this.state.startedMs));
  }

  /** Null while work may continue; otherwise the terminal reason. */
  exhausted(): TerminalReason | null {
    if (this.remainingMs <= 0) return 'deadline-exceeded';
    if (this.remainingCostUsd <= 0) return 'budget-exhausted';
    if (this.remainingModelCalls <= 0) return 'model-calls-exhausted';
    if (this.remainingToolCalls <= 0) return 'tool-calls-exhausted';
    return null;
  }

  canAffordModelCall(estimatedCostUsd: number, count = 1): boolean {
    return estimatedCostUsd <= this.remainingCostUsd && count <= this.remainingModelCalls && this.remainingMs > 0;
  }

  recordModelCall(costUsd: number): void {
    this.state.costUsdSpent += Math.max(0, Number.isFinite(costUsd) ? costUsd : 0);
    this.state.modelCalls += 1;
  }

  recordToolCall(): void {
    this.state.toolCalls += 1;
  }
}
