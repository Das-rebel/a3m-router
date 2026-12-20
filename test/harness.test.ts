/**
 * Stage F: bounded execution harness.
 * Deterministic fakes only; no provider is contacted.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CANDIDATE } from './helpers/decisionFixtures';
import type { Candidate } from '../src/decision/candidateEligibility';
import { BudgetController } from '../src/decision/budgetController';
import type { MonteCarloResult } from '../src/decision/monteCarloEngine';
import { deriveTaskContext } from '../src/intelligence/taskContext';
import { DEFAULT_HARNESS_POLICY, planExecution, type ExecutionPlan } from '../src/harness/executionPlanner';
import { runParallel } from '../src/harness/parallelExecutor';
import { ToolScheduler } from '../src/harness/toolScheduler';
import {
  FileCheckpointStore,
  MemoryCheckpointStore,
  CHECKPOINT_SCHEMA_VERSION,
  type Checkpoint,
} from '../src/harness/checkpointManager';
import { runTaskLoop, type ModelCallResult } from '../src/harness/taskLoop';

const cand = (id: string, over: Partial<Candidate> = {}): Candidate => ({ ...CANDIDATE, id, model: id, ...over });

function decision(entries: Array<[string, number, number, number, number]>): MonteCarloResult {
  // id, expectedUtility, probBest, expectedTaskSuccess, expectedCostUsd
  return {
    candidates: entries.map(([id, u, pb, s, c]) => ({
      candidateId: id,
      provider: 'prov',
      model: id,
      modelVersion: '1',
      expectedUtility: u,
      probBest: pb,
      utilityP10: u - 0.1,
      utilityP90: u + 0.1,
      cvar10: u - 0.2,
      expectedCostUsd: c,
      expectedLatencyMs: 100,
      expectedTaskSuccess: s,
    })),
    bestCandidateId: entries[0]?.[0] ?? null,
    samples: 32,
    seed: 1,
    policyVersion: 'mc-v1',
    weights: { lambdaCost: 0.25, lambdaLatency: 0.15, lambdaRisk: 0.6 },
  };
}

const ctx = deriveTaskContext({ messageText: 'summarize this document', streaming: false });
const budget = () => new BudgetController({ maxModelCalls: 5, maxCostUsd: 1, maxToolCalls: 5 });

describe('execution planner', () => {
  it('is single-call by default', () => {
    const plan = planExecution(
      { task: ctx, decision: decision([['a', 1, 0.9, 0.9, 0.01], ['b', 0.5, 0.1, 0.7, 0.005]]), budget: budget() },
      [cand('a'), cand('b')]
    );
    expect(plan.mode).toBe('direct');
    expect(plan.candidates).toHaveLength(1);
    expect(plan.maxModelCalls).toBe(1);
  });

  it('returns a terminal empty plan when nothing is eligible', () => {
    const plan = planExecution({ task: ctx, decision: decision([]), budget: budget() }, []);
    expect(plan.terminalIfEmpty).toBe(true);
    expect(plan.candidates).toHaveLength(0);
  });

  it('never explores for high-risk tasks', () => {
    const high = deriveTaskContext({ messageText: 'medical dosage', streaming: false, riskClass: 'high' });
    const plan = planExecution(
      {
        task: high,
        decision: decision([['a', 1, 0.5, 0.6, 0.01], ['b', 0.99, 0.5, 0.6, 0.01]]),
        budget: budget(),
        policy: { allowParallel: true, allowEscalation: true, maxParallelism: 2, maxModelCalls: 3 },
      },
      [cand('a'), cand('b')]
    );
    expect(plan.mode).toBe('direct');
    expect(plan.candidates).toHaveLength(1);
    expect(plan.requiresVerification).toBe(true);
  });

  it('uses escalation only when expected success is below target', () => {
    const plan = planExecution(
      {
        task: { ...ctx, qualityTarget: 0.95 },
        decision: decision([['strong', 1, 0.6, 0.7, 0.02], ['cheap', 0.9, 0.3, 0.6, 0.001]]),
        budget: budget(),
        policy: { allowEscalation: true, maxModelCalls: 2 },
      },
      [cand('strong', { costPer1kInputUsd: 0.02 }), cand('cheap', { costPer1kInputUsd: 0.001 })]
    );
    expect(plan.mode).toBe('escalation');
    expect(plan.candidates.map((c) => c.id)).toEqual(['cheap', 'strong']);
  });

  it('uses parallel only when the top two are within the margin', () => {
    const tied = planExecution(
      {
        task: ctx,
        decision: decision([['a', 1, 0.4, 0.8, 0.01], ['b', 0.99, 0.4, 0.8, 0.01]]),
        budget: budget(),
        policy: { allowParallel: true, maxParallelism: 2, maxModelCalls: 2 },
      },
      [cand('a'), cand('b')]
    );
    expect(tied.mode).toBe('parallel');

    const apart = planExecution(
      {
        task: ctx,
        decision: decision([['a', 1, 0.9, 0.8, 0.01], ['b', 0.5, 0.05, 0.8, 0.01]]),
        budget: budget(),
        policy: { allowParallel: true, maxParallelism: 2, maxModelCalls: 2 },
      },
      [cand('a'), cand('b')]
    );
    expect(apart.mode).toBe('direct');
  });

  it('never selects a verified ensemble without demonstrated marginal gain', () => {
    const d = decision([['a', 1, 0.4, 0.8, 0.01], ['b', 0.99, 0.3, 0.8, 0.01], ['c', 0.98, 0.3, 0.8, 0.01]]);
    const noGain = planExecution(
      { task: ctx, decision: d, budget: budget(), policy: { allowEnsemble: true, allowParallel: true, maxParallelism: 3, maxModelCalls: 3 } },
      [cand('a'), cand('b'), cand('c')]
    );
    expect(noGain.mode).not.toBe('verified_ensemble');

    const gain = planExecution(
      { task: ctx, decision: d, budget: budget(), policy: { allowEnsemble: true, maxParallelism: 3, maxModelCalls: 3 }, verifiedMarginalGain: 0.02 },
      [cand('a'), cand('b'), cand('c')]
    );
    expect(gain.mode).toBe('verified_ensemble');
  });

  it('respects the budget caps', () => {
    const b = new BudgetController({ maxModelCalls: 1, maxCostUsd: 1 });
    const plan = planExecution(
      { task: ctx, decision: decision([['a', 1, 0.4, 0.8, 0.01], ['b', 0.99, 0.4, 0.8, 0.01]]), budget: b, policy: { allowParallel: true, maxModelCalls: 3 } },
      [cand('a'), cand('b')]
    );
    expect(plan.maxModelCalls).toBe(1);
    expect(plan.mode).toBe('direct');
  });
});

describe('parallel executor', () => {
  it('never exceeds the concurrency cap', async () => {
    let active = 0;
    let peak = 0;
    const items = [1, 2, 3, 4, 5, 6];
    const out = await runParallel(
      items,
      async (x) => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 5));
        active--;
        return x * 2;
      },
      { maxConcurrency: 2 }
    );
    expect(peak).toBeLessThanOrEqual(2);
    expect(out.every((o) => o.ok)).toBe(true);
  });

  it('surfaces failures per item instead of swallowing them', async () => {
    const out = await runParallel([1, 2], async (x) => {
      if (x === 2) throw new Error('boom');
      return x;
    }, { maxConcurrency: 2 });
    expect(out[0]).toMatchObject({ ok: true, value: 1 });
    expect(out[1].ok).toBe(false);
    if (!out[1].ok) expect(String(out[1].error)).toContain('boom');
  });

  it('starts no new work after cancellation', async () => {
    const ac = new AbortController();
    ac.abort();
    const out = await runParallel([1, 2, 3], async (x) => x, { maxConcurrency: 2, signal: ac.signal });
    expect(out.every((o) => !o.ok)).toBe(true);
  });
});

describe('tool scheduler', () => {
  const tools = [
    { name: 'read', idempotent: true, sideEffects: false },
    { name: 'send', idempotent: false, sideEffects: true },
  ];

  it('refuses tools outside the allowlist', async () => {
    const s = new ToolScheduler(tools, { allowlist: ['read'] });
    const r = await s.execute({ id: '1', name: 'send' }, async () => 'x');
    expect(r.status).toBe('not_allowed');
  });

  it('requires approval for side effects', async () => {
    const denied = await new ToolScheduler(tools, { allowlist: ['send'] }).execute({ id: '1', name: 'send' }, async () => 'sent');
    expect(denied.status).toBe('needs_approval');

    const approved = await new ToolScheduler(tools, { allowlist: ['send'], approveSideEffects: () => true }).execute(
      { id: '1', name: 'send' },
      async () => 'sent'
    );
    expect(approved).toMatchObject({ status: 'ok', output: 'sent', attempts: 1 });
  });

  it('never retries a non-idempotent tool', async () => {
    let runs = 0;
    const s = new ToolScheduler(tools, { allowlist: ['send'], approveSideEffects: () => true, retryLimit: 3 });
    const r = await s.execute({ id: '1', name: 'send' }, async () => {
      runs++;
      throw new Error('network');
    });
    expect(r.status).toBe('error');
    expect(runs).toBe(1);
    expect(r.attempts).toBe(1);
  });

  it('retries an idempotent tool up to the limit', async () => {
    let runs = 0;
    const s = new ToolScheduler(tools, { allowlist: ['read'], retryLimit: 2 });
    const r = await s.execute({ id: '1', name: 'read' }, async () => {
      runs++;
      if (runs < 3) throw new Error('flaky');
      return 'ok';
    });
    expect(runs).toBe(3);
    expect(r.status).toBe('ok');
  });

  it('enforces the call cap', async () => {
    const s = new ToolScheduler(tools, { allowlist: ['read'], maxCalls: 1 });
    expect((await s.execute({ id: '1', name: 'read' }, async () => 'a')).status).toBe('ok');
    expect((await s.execute({ id: '2', name: 'read' }, async () => 'b')).status).toBe('call_limit_exhausted');
  });
});

describe('checkpoints', () => {
  const cp = (over: Partial<Checkpoint> = {}): Checkpoint => ({
    schemaVersion: CHECKPOINT_SCHEMA_VERSION,
    taskId: 't1',
    planMode: 'direct',
    stepIndex: 0,
    candidateIds: ['a'],
    modelCalls: 0,
    toolCalls: 0,
    costUsd: 0,
    toolCallIds: [],
    safeOutputs: {},
    createdAtMs: 1,
    updatedAtMs: 1,
    terminalStatus: 'running',
    policyVersion: 'v1',
    ...over,
  });

  it('round-trips safe metadata', () => {
    const s = new MemoryCheckpointStore();
    s.save(cp({ terminalStatus: 'completed' }));
    expect(s.load('t1')?.terminalStatus).toBe('completed');
    expect(s.list()).toEqual(['t1']);
    s.delete('t1');
    expect(s.load('t1')).toBeNull();
  });

  it('rejects prompts and credentials', () => {
    const s = new MemoryCheckpointStore();
    expect(() => s.save({ ...cp(), safeOutputs: { prompt: 'user text' } })).toThrow(/private field/);
  });

  it('truncates long tool outputs', () => {
    const s = new MemoryCheckpointStore();
    s.save(cp({ safeOutputs: { c1: 'x'.repeat(9999) } }));
    expect(s.load('t1')!.safeOutputs.c1.length).toBe(2000);
  });

  it('applies retention on the file backend', () => {
    const dir = mkdtempSync(join(tmpdir(), 'a3m-cp-'));
    try {
      const s = new FileCheckpointStore(dir, 2);
      for (let i = 0; i < 4; i++) s.save(cp({ taskId: `t${i}`, updatedAtMs: i }));
      expect(s.list().sort()).toEqual(['t2', 't3']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('task loop with fake providers', () => {
  const plan = (over: Partial<ExecutionPlan> = {}): ExecutionPlan => ({
    mode: 'direct',
    candidates: [cand('a')],
    rationale: 'test',
    maxModelCalls: 1,
    maxToolCalls: 0,
    maxParallelism: 1,
    requiresVerification: false,
    terminalIfEmpty: false,
    ...over,
  });

  const result = (over: Partial<ModelCallResult> = {}): ModelCallResult => ({
    candidateId: 'a',
    provider: 'prov',
    model: 'a',
    modelVersion: '1',
    ok: true,
    costUsd: 0.001,
    latencyMs: 10,
    text: 'answer',
    ...over,
  });

  it('completes a direct call and checkpoints without content', async () => {
    const cps = new MemoryCheckpointStore();
    const r = await runTaskLoop(plan(), {
      taskId: 't',
      callModel: async () => result(),
      checkpoint: cps,
      budget: new BudgetController({ maxModelCalls: 2, maxCostUsd: 1 }),
    });
    expect(r.terminal).toBe('completed');
    expect(r.attempts).toHaveLength(1);
    const saved = cps.load('t')!;
    expect(saved.terminalStatus).toBe('completed');
    expect(JSON.stringify(saved)).not.toContain('answer');
  });

  it('reports verification failure and never claims success', async () => {
    const r = await runTaskLoop(plan({ requiresVerification: true }), {
      taskId: 't',
      callModel: async () => result(),
      verify: async () => ({ verified: false, score: 0.2, verifierId: 'unit' }),
      budget: new BudgetController({ maxModelCalls: 2, maxCostUsd: 1 }),
    });
    expect(r.terminal).toBe('verification-failed');
  });

  it('is partial when verification is required but no verifier exists', async () => {
    const r = await runTaskLoop(plan({ requiresVerification: true }), {
      taskId: 't',
      callModel: async () => result(),
      budget: new BudgetController({ maxModelCalls: 2, maxCostUsd: 1 }),
    });
    expect(r.terminal).toBe('partial');
  });

  it('escalates to the next candidate after a weak result', async () => {
    const seen: string[] = [];
    const r = await runTaskLoop(plan({ mode: 'escalation', candidates: [cand('cheap'), cand('strong')], maxModelCalls: 2, requiresVerification: true }), {
      taskId: 't',
      callModel: async (c) => {
        seen.push(c.id);
        return result({ candidateId: c.id });
      },
      verify: async (m) => ({ verified: m.candidateId === 'strong', score: m.candidateId === 'strong' ? 0.9 : 0.2, verifierId: 'v' }),
      qualityTarget: 0.8,
      budget: new BudgetController({ maxModelCalls: 3, maxCostUsd: 1 }),
    });
    expect(seen).toEqual(['cheap', 'strong']);
    expect(r.terminal).toBe('completed');
  });

  it('stops on budget exhaustion', async () => {
    const b = new BudgetController({ maxModelCalls: 1, maxCostUsd: 1 });
    const r = await runTaskLoop(plan({ maxModelCalls: 3 }), {
      taskId: 't',
      callModel: async () => {
        b.recordModelCall(0.001);
        return result();
      },
      budget: b,
    });
    // The single allowed call runs; after it the budget is spent.
    expect(r.attempts).toHaveLength(1);
    expect(r.terminal).toBe('completed');
  });

  it('honours cancellation before any call', async () => {
    const ac = new AbortController();
    ac.abort();
    let called = false;
    const r = await runTaskLoop(plan(), {
      taskId: 't',
      callModel: async () => {
        called = true;
        return result();
      },
      budget: new BudgetController({ maxModelCalls: 2 }),
      signal: ac.signal,
    });
    expect(called).toBe(false);
    expect(r.terminal).toBe('cancelled');
  });

  it('runs parallel candidates within the cap and verifies', async () => {
    let active = 0;
    let peak = 0;
    const r = await runTaskLoop(plan({ mode: 'parallel', candidates: [cand('a'), cand('b')], maxParallelism: 2, maxModelCalls: 2, requiresVerification: true }), {
      taskId: 't',
      callModel: async (c) => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((res) => setTimeout(res, 2));
        active--;
        return result({ candidateId: c.id });
      },
      verify: async () => ({ verified: true, score: 1, verifierId: 'v' }),
      budget: new BudgetController({ maxModelCalls: 4, maxCostUsd: 1 }),
    });
    expect(peak).toBeLessThanOrEqual(2);
    expect(r.attempts).toHaveLength(2);
    expect(r.terminal).toBe('completed');
  });

  it('completes a bounded agentic round with tools', async () => {
    let call = 0;
    const r = await runTaskLoop(plan({ mode: 'agentic', maxToolCalls: 2 }), {
      taskId: 't',
      callModel: async () => {
        call++;
        return call === 1 ? result({ toolCalls: [{ id: 'c1', name: 'read' }] }) : result();
      },
      executeTools: async () => [{ callId: 'c1', status: 'ok', output: 'file body', attempts: 1 }],
      budget: new BudgetController({ maxModelCalls: 3, maxCostUsd: 1 }),
    });
    expect(r.terminal).toBe('completed');
    expect(call).toBe(2);
  });

  it('is deterministic for a fixed plan and fakes', async () => {
    const run = () =>
      runTaskLoop(plan({ mode: 'parallel', candidates: [cand('a'), cand('b')], maxParallelism: 2, maxModelCalls: 2 }), {
        taskId: 't',
        callModel: async (c) => result({ candidateId: c.id }),
        budget: new BudgetController({ maxModelCalls: 4 }),
        now: () => 1_700_000_000_000,
      });
    const [a, b] = await Promise.all([run(), run()]);
    expect(a.terminal).toBe(b.terminal);
    expect(a.costUsd).toBeCloseTo(b.costUsd, 12);
  });
});

describe('default policy is inert', () => {
  it('keeps a single model call and no tools', () => {
    expect(DEFAULT_HARNESS_POLICY.maxModelCalls).toBe(1);
    expect(DEFAULT_HARNESS_POLICY.maxToolCalls).toBe(0);
    expect(DEFAULT_HARNESS_POLICY.maxParallelism).toBe(1);
    expect(DEFAULT_HARNESS_POLICY.allowEscalation).toBe(false);
    expect(DEFAULT_HARNESS_POLICY.allowParallel).toBe(false);
    expect(DEFAULT_HARNESS_POLICY.allowEnsemble).toBe(false);
  });
});
