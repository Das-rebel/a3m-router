/**
 * RouterEval-style query-neighbour challenger (ADR-012).
 */

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MIN_SIMILARITY,
  DEFAULT_NEIGHBOUR_K,
  QUERY_NEIGHBOUR_SCHEMA_VERSION,
  queryNeighbourTaskFromSignature,
  selectWithQueryNeighbours,
  type QueryNeighbourTask,
} from '../../src/learning/queryNeighbourChallenger';
import { signatureTerms } from '../../src/learning/retrieval';
import { makeSignature } from '../helpers/workloadFixtures';

const codingTerms = ['intent:code', 'language:en', 'risk:low', 'family:coding'];
const toolTerms = ['intent:tool_use', 'language:en', 'risk:high', 'family:structured_tool'];

function task(taskId: string, terms: string[], outcomes: [string, 'success' | 'failure'][]): QueryNeighbourTask {
  return {
    taskId,
    terms,
    outcomes: outcomes.map(([candidateId, outcome]) => ({ candidateId, outcome })),
  };
}

describe('query-neighbour challenger', () => {
  it('declares its schema and defaults', () => {
    expect(QUERY_NEIGHBOUR_SCHEMA_VERSION).toBe('query-neighbour-challenger-v1');
    expect(DEFAULT_NEIGHBOUR_K).toBe(5);
    expect(DEFAULT_MIN_SIMILARITY).toBeGreaterThan(0);
  });

  it('selects the candidate with the best similarity-weighted verified-success rate', () => {
    const tasks = [
      task('h1', codingTerms, [
        ['acme/a@1', 'success'],
        ['acme/b@1', 'failure'],
      ]),
      task('h2', codingTerms, [
        ['acme/a@1', 'success'],
        ['acme/b@1', 'failure'],
      ]),
      task('h3', codingTerms, [
        ['acme/a@1', 'failure'],
        ['acme/b@1', 'success'],
      ]),
    ];
    const res = selectWithQueryNeighbours({
      terms: codingTerms,
      candidateIds: ['acme/a@1', 'acme/b@1'],
      tasks,
      options: { minSimilarity: 0.1, minWeight: 0.1 },
    });
    // a: 2/3 weighted successes; b: 1/3
    expect(res.selectedCandidateId).toBe('acme/a@1');
    expect(res.neighbours).toHaveLength(3);
    const a = res.scores.find((s) => s.candidateId === 'acme/a@1')!;
    expect(a.estimate).toBeCloseTo(2 / 3, 10);
    expect(res.reason).toContain('acme/a@1');
  });

  it('only retrieves the k most similar neighbours', () => {
    const tasks = [
      task('h1', ['alpha', 'beta'], [['acme/a@1', 'success']]),
      task('h2', ['alpha', 'beta'], [['acme/a@1', 'success']]),
      task('h3', ['alpha', 'beta'], [['acme/a@1', 'failure']]),
      task('h4', ['alpha', 'beta'], [['acme/a@1', 'failure']]),
    ];
    const res = selectWithQueryNeighbours({
      terms: ['alpha', 'beta'],
      candidateIds: ['acme/a@1'],
      tasks,
      options: { k: 2 },
    });
    expect(res.neighbours).toHaveLength(2);
    expect(res.neighbours.map((n) => n.taskId)).toEqual(['h1', 'h2']);
    expect(res.scores[0].estimate).toBe(1);
  });

  it('ignores neighbours below the similarity floor', () => {
    const res = selectWithQueryNeighbours({
      terms: ['alpha', 'beta'],
      candidateIds: ['acme/a@1'],
      tasks: [
        task('close', ['alpha', 'beta'], [['acme/a@1', 'success']]),
        task('far', ['gamma', 'delta'], [['acme/a@1', 'failure']]),
      ],
      options: { minSimilarity: 0.5 },
    });
    expect(res.neighbours.map((n) => n.taskId)).toEqual(['close']);
    expect(res.selectedCandidateId).toBe('acme/a@1');
    expect(res.scores[0].estimate).toBe(1);
  });

  it('returns no selection when there are no similar neighbours', () => {
    const res = selectWithQueryNeighbours({
      terms: ['alpha', 'beta'],
      candidateIds: ['acme/a@1'],
      tasks: [task('far', ['gamma', 'delta'], [['acme/a@1', 'success']])],
      options: { minSimilarity: 0.5 },
    });
    expect(res.selectedCandidateId).toBeNull();
    expect(res.reason).toContain('no similar neighbour tasks');
  });

  it('returns no selection when no candidate has enough weighted support', () => {
    const res = selectWithQueryNeighbours({
      terms: ['alpha', 'beta'],
      candidateIds: ['acme/a@1', 'acme/b@1'],
      tasks: [task('h1', ['alpha', 'beta'], [['acme/a@1', 'success']])],
      options: { minWeight: 10 },
    });
    expect(res.selectedCandidateId).toBeNull();
    expect(res.reason).toContain('min weight');
  });

  it('ignores outcomes for candidates outside the eligible pool', () => {
    const res = selectWithQueryNeighbours({
      terms: ['alpha', 'beta'],
      candidateIds: ['acme/a@1'],
      tasks: [task('h1', ['alpha', 'beta'], [['acme/other@1', 'success']])],
      options: { minSimilarity: 0.1 },
    });
    expect(res.selectedCandidateId).toBeNull();
    expect(res.scores.every((s) => s.weightedTotal === 0)).toBe(true);
  });

  it('is deterministic including tie-breaks', () => {
    const tasks = [
      task('h1', ['alpha', 'beta'], [
        ['acme/a@1', 'success'],
        ['acme/b@1', 'success'],
      ]),
    ];
    const r1 = selectWithQueryNeighbours({
      terms: ['alpha', 'beta'],
      candidateIds: ['acme/b@1', 'acme/a@1'],
      tasks,
    });
    const r2 = selectWithQueryNeighbours({
      terms: ['alpha', 'beta'],
      candidateIds: ['acme/a@1', 'acme/b@1'],
      tasks,
    });
    expect(r1).toEqual(r2);
    // exact tie on estimate and weight -> candidateId ascending
    expect(r1.selectedCandidateId).toBe('acme/a@1');
  });

  it('builds index entries from a TaskSignature without storing raw prompt text', () => {
    const sig = makeSignature(0, 1);
    const entry = queryNeighbourTaskFromSignature({
      taskId: 't1',
      taskSignature: sig,
      outcomes: [{ candidateId: 'acme/a@1', outcome: 'success' }],
    });
    expect(entry.terms).toEqual(signatureTerms(sig));
    expect(JSON.stringify(entry)).not.toContain('prompt');
  });
});
