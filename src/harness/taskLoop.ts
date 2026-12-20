/**
 * Bounded task loop for the execution harness.
 *
 * Guarantees:
 * - never exceeds the plan's model-call cap or the budget;
 * - honours cancellation before every call;
 * - reports an explicit terminal state, never "still running";
 * - checkpoints resumption metadata (never prompts) after each attempt.
 *
 * The caller injects `callModel`, `verify` and tool execution, so tests use
 * deterministic fakes and no provider is contacted.
 */

import type { Candidate } from '../decision/candidateEligibility';
import type { BudgetController } from '../decision/budgetController';
import type { ExecutionPlan } from './executionPlanner';
import { runParallel } from './parallelExecutor';
import { shouldEscalate } from './escalationPolicy';
import {
  CHECKPOINT_SCHEMA_VERSION,
  type Checkpoint,
  type CheckpointStore,
  type TerminalStatus,
} from './checkpointManager';
import type { ToolCall, ToolOutcome } from './toolScheduler';

export interface ModelCallResult {
  candidateId: string;
  provider: string;
  model: string;
  modelVersion: string;
  ok: boolean;
  costUsd: number;
  latencyMs: number;
  text?: string;
  toolCalls?: ToolCall[];
  error?: string;
}

export interface VerificationResult {
  verified: boolean;
  score?: number;
  verifierId: string;
}

export interface TaskLoopDeps {
  taskId: string;
  callModel: (c: Candidate, signal?: AbortSignal) => Promise<ModelCallResult>;
  verify?: (r: ModelCallResult, plan: ExecutionPlan) => Promise<VerificationResult>;
  executeTools?: (calls: ToolCall[], signal?: AbortSignal) => Promise<ToolOutcome[]>;
  checkpoint?: CheckpointStore;
  budget: BudgetController;
  signal?: AbortSignal;
  now?: () => number;
  policyVersion?: string;
  /** Task quality target used by the escalation policy (default 0.5). */
  qualityTarget?: number;
  /** Estimated cost of one more model call, for budget checks. */
  nextCallCostUsd?: number;
}

export interface TaskRunResult {
  taskId: string;
  terminal: TerminalStatus;
  attempts: ModelCallResult[];
  verification?: VerificationResult;
  costUsd: number;
  checkpointSaved: boolean;
}

function isAborted(signal?: AbortSignal): boolean {
  return signal?.aborted === true;
}

export async function runTaskLoop(plan: ExecutionPlan, deps: TaskLoopDeps): Promise<TaskRunResult> {
  const now = deps.now ?? Date.now;
  const startedMs = now();
  const attempts: ModelCallResult[] = [];
  let verification: VerificationResult | undefined;
  let costUsd = 0;
  let toolCalls = 0;
  const toolCallIds: string[] = [];
  const safeOutputs: Record<string, string> = {};
  let terminal: TerminalStatus = 'running';
  const checkpointSavedRef = { value: false };

  const save = (status: TerminalStatus): void => {
    if (!deps.checkpoint) return;
    const cp: Checkpoint = {
      schemaVersion: CHECKPOINT_SCHEMA_VERSION,
      taskId: deps.taskId,
      planMode: plan.mode,
      stepIndex: attempts.length,
      candidateIds: plan.candidates.map((c) => c.id),
      modelCalls: attempts.length,
      toolCalls,
      costUsd,
      toolCallIds: [...toolCallIds],
      safeOutputs: { ...safeOutputs },
      createdAtMs: startedMs,
      updatedAtMs: now(),
      terminalStatus: status,
      policyVersion: deps.policyVersion ?? 'harness-v1',
    };
    deps.checkpoint.save(cp);
    checkpointSavedRef.value = true;
  };

  const call = async (c: Candidate): Promise<ModelCallResult | null> => {
    if (isAborted(deps.signal)) return null;
    if (deps.budget.exhausted() !== null) return null;
    const r = await deps.callModel(c, deps.signal);
    attempts.push(r);
    costUsd += Math.max(0, Number.isFinite(r.costUsd) ? r.costUsd : 0);
    deps.budget.recordModelCall(r.costUsd);
    save('running');
    return r;
  };

  const verify = async (r: ModelCallResult): Promise<VerificationResult | undefined> => {
    if (!deps.verify) return undefined;
    verification = await deps.verify(r, plan);
    return verification;
  };

  const finish = (t: TerminalStatus): TaskRunResult => {
    terminal = t;
    save(t);
    return { taskId: deps.taskId, terminal: t, attempts, verification, costUsd, checkpointSaved: checkpointSavedRef.value };
  };

  if (plan.terminalIfEmpty) {
    return finish(plan.rationale === 'budget_exhausted' ? 'budget-exhausted' : 'failed');
  }
  if (isAborted(deps.signal)) return finish('cancelled');

  switch (plan.mode) {
    case 'direct': {
      const r = await call(plan.candidates[0]);
      if (!r) return finish(isAborted(deps.signal) ? 'cancelled' : 'budget-exhausted');
      if (!r.ok) return finish('failed');
      const v = await verify(r);
      if (v) return finish(v.verified ? 'completed' : 'verification-failed');
      return finish(plan.requiresVerification ? 'partial' : 'completed');
    }

    case 'escalation': {
      for (let i = 0; i < plan.candidates.length && attempts.length < plan.maxModelCalls; i++) {
        const r = await call(plan.candidates[i]);
        if (!r) return finish(isAborted(deps.signal) ? 'cancelled' : 'budget-exhausted');
        if (!r.ok) continue;
        const v = await verify(r);
        if (v?.verified) return finish('completed');
        const next = plan.candidates[i + 1];
        if (!next) break;
        if (
          !shouldEscalate({
            verified: v?.verified ?? false,
            verifierScore: v?.score,
            qualityTarget: deps.qualityTarget ?? 0.5,
            attemptsUsed: attempts.length,
            maxModelCalls: plan.maxModelCalls,
            budget: deps.budget,
            nextCandidateCostUsd: deps.nextCallCostUsd ?? 0,
          })
        ) {
          break;
        }
      }
      return finish(verification ? 'verification-failed' : 'partial');
    }

    case 'parallel':
    case 'verified_ensemble': {
      const outcomes = await runParallel(
        plan.candidates,
        (c) => deps.callModel(c, deps.signal),
        { maxConcurrency: plan.maxParallelism, signal: deps.signal }
      );
      for (const o of outcomes) {
        if (!o.ok) continue;
        attempts.push(o.value);
        costUsd += Math.max(0, Number.isFinite(o.value.costUsd) ? o.value.costUsd : 0);
        deps.budget.recordModelCall(o.value.costUsd);
        save('running');
      }
      if (isAborted(deps.signal)) return finish('cancelled');
      const okAttempts = attempts.filter((a) => a.ok);
      if (okAttempts.length === 0) return finish('failed');
      if (plan.mode === 'verified_ensemble') {
        if (!deps.verify) return finish('partial');
        let best: VerificationResult | undefined;
        for (const a of okAttempts) {
          const v = await deps.verify(a, plan);
          if (!best || (v.score ?? 0) > (best.score ?? 0)) best = v;
          if (v.verified) break;
        }
        verification = best;
        return finish(best?.verified ? 'completed' : 'verification-failed');
      }
      const v = await verify(okAttempts[0]);
      if (v) return finish(v.verified ? 'completed' : 'verification-failed');
      return finish(plan.requiresVerification ? 'partial' : 'completed');
    }

    case 'agentic': {
      const r = await call(plan.candidates[0]);
      if (!r) return finish(isAborted(deps.signal) ? 'cancelled' : 'budget-exhausted');
      if (!r.ok) return finish('failed');
      if (r.toolCalls?.length && deps.executeTools) {
        const toolOutcomes = await deps.executeTools(r.toolCalls, deps.signal);
        for (const o of toolOutcomes) {
          toolCalls++;
          toolCallIds.push(o.callId);
          if (o.output != null) safeOutputs[o.callId] = String(o.output).slice(0, 500);
        }
        save('running');
        if (isAborted(deps.signal)) return finish('cancelled');
        const followUp = await call(plan.candidates[0]);
        if (!followUp) return finish('partial');
        if (!followUp.ok) return finish('partial');
        const v = await verify(followUp);
        if (v) return finish(v.verified ? 'completed' : 'verification-failed');
        return finish('completed');
      }
      const v = await verify(r);
      if (v) return finish(v.verified ? 'completed' : 'verification-failed');
      return finish(plan.requiresVerification ? 'partial' : 'completed');
    }
  }
  // Exhaustive switch above; this is unreachable but keeps the return type honest.
  return finish(terminal === 'running' ? 'partial' : terminal);
}
