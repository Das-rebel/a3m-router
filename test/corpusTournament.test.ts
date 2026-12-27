/**
 * Tests for src/benchmark/corpusTournament.ts (Pi replay corpus -> tournament
 * bundle).
 */

import { describe, expect, it } from 'vitest';
import {
  CANONICAL_CANDIDATE_ID_SCHEMA_VERSION,
  CORPUS_TOURNAMENT_SCHEMA_VERSION,
  bundleTournamentFromCorpus,
  parseCorpusModelKey,
  type ReplayCorpusRecord,
} from '../src/benchmark/corpusTournament';
import { candidateIdentity } from '../src/identity/candidateIdentity';

function rec(over: Partial<ReplayCorpusRecord> = {}): ReplayCorpusRecord {
  return {
    schemaVersion: 'pi-replay-corpus-v1',
    taskId: 'task-1',
    workflowId: 'pi-wf1',
    group: 'reproducible',
    project: 'a3m-router',
    repoRootBasename: 'a3m-router',
    repoCommit: 'a'.repeat(40),
    taskSignature: {
      taskFingerprint: '1'.repeat(64),
      intent: 'code',
      language: 'en',
      taskNiche: { coding: 1 },
      complexity: 0.4,
      riskClass: 'low',
      contextSizeTokens: 500,
      outputContract: 'text',
      toolsRequired: ['search'],
      executionMode: 'non_stream',
    },
    assistantTurns: 2,
    toolCalls: 3,
    bashCommands: 1,
    bashErrors: 0,
    acceptanceKinds: ['tests'],
    acceptanceCommands: 1,
    lastAcceptanceErrored: false,
    stopReasons: { stop: 2 },
    models: { 'alpha/model-a': 10, 'beta/model-b': 2 },
    timestamp: '2026-12-01T00:00:00.000Z',
    ...over,
  };
}

describe('corpus model key parsing', () => {
  it('accepts provider/model and rejects malformed keys', () => {
    expect(parseCorpusModelKey('openrouter/anthropic/claude-3.5-sonnet')).toEqual({
      provider: 'openrouter',
      model: 'anthropic/claude-3.5-sonnet',
      candidateId: candidateIdentity('openrouter', 'anthropic/claude-3.5-sonnet', 'unknown'),
    });
    expect(parseCorpusModelKey('no-slash')).toBeNull();
    expect(parseCorpusModelKey('/model')).toBeNull();
    expect(parseCorpusModelKey('provider/')).toBeNull();
    expect(parseCorpusModelKey('bad provider/model')).toBeNull();
    expect(parseCorpusModelKey('provider/bad model name')).toBeNull();
  });
});

describe('bundleTournamentFromCorpus', () => {
  const records: ReplayCorpusRecord[] = [
    rec({
      taskId: 'task-2',
      workflowId: 'wf-2',
      models: { 'beta/model-b': 5 },
      // Extra content that must NEVER be carried into the bundle.
      prompt: 'SECRET_PROMPT_DO_NOT_LEAK',
      content: 'SECRET_PROMPT_DO_NOT_LEAK',
    } as unknown as ReplayCorpusRecord),
    rec({ taskId: 'task-1', workflowId: 'wf-1' }),
    rec({
      taskId: 'task-3',
      workflowId: 'wf-3',
      group: 'partially_reproducible',
      models: { 'gamma/model-c': 3 },
    }),
    rec({
      taskId: 'task-4',
      workflowId: 'wf-4',
      group: 'observational',
      models: { 'malformed model key with spaces': 7 },
      repoCommit: null,
    }),
  ];

  it('defaults to reproducible tasks and derives candidates from observed models', () => {
    const bundle = bundleTournamentFromCorpus(records, { repeats: 2 });
    expect(bundle.schemaVersion).toBe(CORPUS_TOURNAMENT_SCHEMA_VERSION);
    expect(bundle.groups).toEqual(['reproducible']);
    expect(bundle.tasks.map((t) => t.taskId)).toEqual(['task-1', 'task-2']);
    expect(bundle.candidates.map((c) => c.candidateId)).toEqual([
      candidateIdentity('alpha', 'model-a', 'unknown'),
      candidateIdentity('beta', 'model-b', 'unknown'),
    ]);
    // historical model = most-used model of the task
    expect(bundle.tasks[0].historicalCandidateId).toBe(
      candidateIdentity('alpha', 'model-a', 'unknown')
    );
    expect(bundle.tasks[1].historicalCandidateId).toBe(
      candidateIdentity('beta', 'model-b', 'unknown')
    );
    // signature reconstructed faithfully, no prompt text
    expect(bundle.tasks[0].taskSignature).toMatchObject({
      intent: 'code',
      language: 'en',
      taskFingerprint: '1'.repeat(64),
      executionMode: 'non_stream',
      toolsRequired: ['search'],
      modality: 'text',
    });
    expect(bundle.tasks[0].repoCommit).toBe('a'.repeat(40));
    expect(JSON.stringify(bundle)).not.toContain('SECRET_PROMPT_DO_NOT_LEAK');
    expect(Object.keys(bundle.tasks[0])).not.toContain('prompt');
    expect(Object.keys(bundle.tasks[0])).not.toContain('content');

    // plan: 2 tasks x 2 candidates x 2 repeats
    expect(bundle.plan.totalRuns).toBe(8);
    expect(bundle.plan.holdoutTasks).toBe(1);
    expect(bundle.plan.trainingTasks).toBe(1);
    // derived candidates have no pricing -> explicit unknown
    expect(bundle.plan.estimatedCostUsd).toBeNull();
    expect(bundle.plan.estimatedCostNote).toMatch(/pricing unknown/);
  });

  it('uses an explicit candidate catalog (versions + pricing) for identity and cost', () => {
    const candidates = [
      {
        candidateId: candidateIdentity('alpha', 'model-a', '2026-01'),
        provider: 'alpha',
        model: 'model-a',
        modelVersion: '2026-01',
        available: true,
        costPer1kInputUsd: 0.01,
        costPer1kOutputUsd: 0.03,
      },
      {
        candidateId: candidateIdentity('beta', 'model-b', '2026-02'),
        provider: 'beta',
        model: 'model-b',
        modelVersion: '2026-02',
        available: true,
        costPer1kInputUsd: 0.02,
        costPer1kOutputUsd: 0.06,
      },
    ];
    const bundle = bundleTournamentFromCorpus(records, { repeats: 1, candidates });
    expect(bundle.tasks[0].historicalCandidateId).toBe(
      candidateIdentity('alpha', 'model-a', '2026-01')
    );
    expect(bundle.tasks[1].historicalCandidateId).toBe(
      candidateIdentity('beta', 'model-b', '2026-02')
    );
    expect(bundle.plan.estimatedCostUsd).not.toBeNull();
    expect(bundle.plan.estimatedCostUsd).toBeGreaterThan(0);
    expect(bundle.candidates.map((c) => c.modelVersion)).toEqual(['2026-01', '2026-02']);
  });

  it('supports multiple groups, maxTasks and is order-independent', () => {
    const a = bundleTournamentFromCorpus(records, {
      groups: ['reproducible', 'partially_reproducible'],
      maxTasks: 2,
    });
    expect(a.tasks).toHaveLength(2);
    expect(a.tasks.map((t) => t.taskId)).toEqual(['task-1', 'task-2']);
    const b = bundleTournamentFromCorpus([...records].reverse(), {
      groups: ['reproducible', 'partially_reproducible'],
      maxTasks: 2,
    });
    expect(b).toEqual(a);
  });

  it('normalises numeric epoch timestamps from the corpus', () => {
    const b = bundleTournamentFromCorpus([
      rec({
        taskId: 'task-9',
        timestamp: Date.parse('2026-12-02T00:00:00.000Z') as unknown as string,
      }),
    ]);
    expect(b.tasks[0].timestamp).toBe('2026-12-02T00:00:00.000Z');
    expect(typeof b.tasks[0].timestamp).toBe('string');
  });

  it('ignores malformed model keys and handles an empty corpus', () => {
    const observational = bundleTournamentFromCorpus(records, { groups: ['observational'] });
    expect(observational.tasks).toHaveLength(1);
    expect(observational.tasks[0].historicalCandidateId).toBeNull();
    expect(observational.candidates).toEqual([]);

    const empty = bundleTournamentFromCorpus([], {});
    expect(empty.tasks).toEqual([]);
    expect(empty.candidates).toEqual([]);
    expect(empty.plan.totalRuns).toBe(0);
  });
});
