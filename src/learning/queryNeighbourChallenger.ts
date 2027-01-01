/**
 * Query-neighbour routing challenger (RouterEval-style, ADR-012).
 *
 * A3M contributed an executable query-neighbour routing baseline to RouterEval
 * (PR #4, merged upstream). This is the local implementation: for a new query,
 * find the k most similar historical tasks and weight each candidate model's
 * verified outcomes by similarity, then select the candidate with the best
 * weighted verified-success rate that has enough support.
 *
 * Privacy: the terms come from the privacy-safe TaskSignature (or any
 * already-redacted term list). Raw prompts are never stored in the task
 * history.
 *
 * This policy is shadow-only: it never influences production routing.
 */

import { lexicalSimilarity } from './retrieval';
import type { TaskSignature } from './taskSignature';
import { signatureTerms } from './retrieval';

export const QUERY_NEIGHBOUR_SCHEMA_VERSION = 'query-neighbour-challenger-v1';
export const DEFAULT_NEIGHBOUR_K = 5;
export const DEFAULT_MIN_SIMILARITY = 0.1;
export const DEFAULT_MIN_WEIGHT = 0.25;

export interface QueryNeighbourOutcome {
  candidateId: string;
  outcome: 'success' | 'failure';
}

/**
 * One historical task in the neighbour index.
 *
 * `terms` are privacy-safe signature terms (`signatureTerms(taskSignature)`),
 * never raw prompt text.
 */
export interface QueryNeighbourTask {
  taskId: string;
  terms: string[];
  outcomes: QueryNeighbourOutcome[];
}

export interface QueryNeighbourNeighbour {
  taskId: string;
  similarity: number;
  outcomes: QueryNeighbourOutcome[];
}

export interface QueryNeighbourCandidateScore {
  candidateId: string;
  /** Sum of similarity weights over the neighbours where this candidate succeeded. */
  weightedSuccess: number;
  /** Sum of similarity weights over the neighbours where this candidate was observed. */
  weightedTotal: number;
  /** weightedSuccess / weightedTotal, or null when there is no support. */
  estimate: number | null;
  neighboursWithEvidence: number;
}

export interface QueryNeighbourSelection {
  selectedCandidateId: string | null;
  neighbours: QueryNeighbourNeighbour[];
  scores: QueryNeighbourCandidateScore[];
  reason: string;
}

export interface QueryNeighbourOptions {
  /** Number of neighbours to retrieve (default 5). */
  k?: number;
  /** Minimum similarity for a task to count as a neighbour (default 0.1). */
  minSimilarity?: number;
  /** Minimum summed similarity weight for a candidate to be selectable (default 0.25). */
  minWeight?: number;
  /** Minimum verified neighbours required before selecting anything (default 1). */
  minNeighbours?: number;
}

/**
 * Select a candidate from the k most similar historical tasks.
 *
 * Deterministic for a given input. Returns `selectedCandidateId: null` with a
 * reason when there is no neighbour evidence.
 */
export function selectWithQueryNeighbours(input: {
  terms: string[];
  candidateIds: string[];
  tasks: QueryNeighbourTask[];
  options?: QueryNeighbourOptions;
}): QueryNeighbourSelection {
  const k = Math.max(1, input.options?.k ?? DEFAULT_NEIGHBOUR_K);
  const minSimilarity = input.options?.minSimilarity ?? DEFAULT_MIN_SIMILARITY;
  const minWeight = input.options?.minWeight ?? DEFAULT_MIN_WEIGHT;
  const minNeighbours = Math.max(1, input.options?.minNeighbours ?? 1);

  const candidates = [...new Set(input.candidateIds)].sort();
  const candidateSet = new Set(candidates);

  const neighbours: QueryNeighbourNeighbour[] = input.tasks
    .map((task) => ({
      task,
      similarity: lexicalSimilarity(input.terms, task.terms),
    }))
    // Only tasks that actually carry an outcome for a candidate in the pool
    // can contribute, and only above the similarity floor.
    .filter(
      ({ task, similarity }) =>
        similarity >= minSimilarity &&
        similarity > 0 &&
        task.outcomes.some((o) => candidateSet.has(o.candidateId))
    )
    .sort((a, b) =>
      b.similarity !== a.similarity
        ? b.similarity - a.similarity
        : a.task.taskId.localeCompare(b.task.taskId)
    )
    .slice(0, k)
    .map(({ task, similarity }) => ({
      taskId: task.taskId,
      similarity,
      outcomes: task.outcomes.filter((o) => candidateSet.has(o.candidateId)),
    }));

  const scores: QueryNeighbourCandidateScore[] = candidates.map((candidateId) => {
    let weightedSuccess = 0;
    let weightedTotal = 0;
    let neighboursWithEvidence = 0;
    for (const n of neighbours) {
      const o = n.outcomes.find((x) => x.candidateId === candidateId);
      if (!o) continue;
      neighboursWithEvidence++;
      weightedTotal += n.similarity;
      if (o.outcome === 'success') weightedSuccess += n.similarity;
    }
    return {
      candidateId,
      weightedSuccess,
      weightedTotal,
      estimate: weightedTotal > 0 ? weightedSuccess / weightedTotal : null,
      neighboursWithEvidence,
    };
  });

  const withSupport = scores
    .filter((s) => s.weightedTotal >= minWeight)
    .sort(
      (a, b) =>
        (b.estimate ?? -1) - (a.estimate ?? -1) ||
        b.weightedTotal - a.weightedTotal ||
        a.candidateId.localeCompare(b.candidateId)
    );

  if (neighbours.length < minNeighbours) {
    return {
      selectedCandidateId: null,
      neighbours,
      scores,
      reason: `no similar neighbour tasks found (need >= ${minNeighbours}, similarity >= ${minSimilarity})`,
    };
  }
  if (withSupport.length === 0) {
    return {
      selectedCandidateId: null,
      neighbours,
      scores,
      reason: `no candidate has enough weighted neighbour evidence (min weight ${minWeight})`,
    };
  }

  const best = withSupport[0];
  return {
    selectedCandidateId: best.candidateId,
    neighbours,
    scores,
    reason: `selected ${best.candidateId} with weighted verified-success ${best.estimate!.toFixed(4)} over ${best.neighboursWithEvidence} neighbour(s)`,
  };
}

/**
 * Build the query-neighbour index entry for a task from a TaskSignature plus
 * its candidate outcomes. Raw prompt text never enters the index.
 */
export function queryNeighbourTaskFromSignature(input: {
  taskId: string;
  taskSignature: TaskSignature | undefined | null;
  outcomes: QueryNeighbourOutcome[];
}): QueryNeighbourTask {
  return {
    taskId: input.taskId,
    terms: signatureTerms(input.taskSignature),
    outcomes: input.outcomes,
  };
}
