/**
 * Pinned price snapshots and durable decision receipts (ADR-013 step 1,
 * ADR-015 section 5).
 */

import { describe, expect, it } from 'vitest';
import {
  buildPriceSnapshot,
  costUnderSnapshot,
  priceFor,
  priceSnapshotDigest,
} from '../../src/routing/priceSnapshot';
import {
  InMemoryDecisionReceiptSink,
  appendDecisionReceipt,
  linkDecisionOutcomes,
  resetDecisionReceiptSinkForTests,
  setDecisionReceiptSink,
  type DecisionReceipt,
} from '../../src/routing/decisionReceipt';

const CAPTURED_AT = '2026-12-31T00:00:00.000Z';

describe('price snapshot', () => {
  it('is deterministic regardless of input order', () => {
    const a = buildPriceSnapshot(
      [
        { model: 'b/m', provider: 'b', modelVersion: '1', pricingKnown: true, costPer1kInput: 0.2, costPer1kOutput: 0.4 },
        { model: 'a/m', provider: 'a', modelVersion: '1', pricingKnown: true, costPer1kInput: 0.1, costPer1kOutput: 0.3 },
      ],
      { capturedAt: CAPTURED_AT }
    );
    const b = buildPriceSnapshot(
      [
        { model: 'a/m', provider: 'a', modelVersion: '1', pricingKnown: true, costPer1kInput: 0.1, costPer1kOutput: 0.3 },
        { model: 'b/m', provider: 'b', modelVersion: '1', pricingKnown: true, costPer1kInput: 0.2, costPer1kOutput: 0.4 },
      ],
      { capturedAt: CAPTURED_AT }
    );
    expect(a.snapshotId).toBe(b.snapshotId);
    expect(a.entries.map((e) => e.model)).toEqual(['a/m', 'b/m']);
  });

  it('changes the digest when a price changes', () => {
    const base = {
      model: 'a/m',
      provider: 'a',
      modelVersion: '1',
      pricingKnown: true,
      costPer1kInput: 0.1,
      costPer1kOutput: 0.3,
    };
    const before = buildPriceSnapshot([base], { capturedAt: CAPTURED_AT });
    const after = buildPriceSnapshot(
      [{ ...base, costPer1kOutput: 0.31 }],
      { capturedAt: CAPTURED_AT }
    );
    expect(before.snapshotId).not.toBe(after.snapshotId);
  });

  it('records an unknown price as unknown, never as zero', () => {
    const snapshot = buildPriceSnapshot(
      [
        {
          model: 'a/m',
          provider: 'a',
          modelVersion: '1',
          pricingKnown: false,
          costPer1kInput: null,
          costPer1kOutput: null,
        },
      ],
      { capturedAt: CAPTURED_AT }
    );
    const entry = snapshot.entries[0];
    expect(entry.pricingKnown).toBe(false);
    expect(entry.costPer1kInput).toBeNull();
    expect(priceFor(snapshot, 'a/m')).toBeNull();
  });

  it('never prices a request against an unknown price', () => {
    const snapshot = buildPriceSnapshot(
      [
        {
          model: 'a/m',
          provider: 'a',
          modelVersion: '1',
          pricingKnown: false,
          costPer1kInput: null,
          costPer1kOutput: null,
        },
      ],
      { capturedAt: CAPTURED_AT }
    );
    expect(
      costUnderSnapshot(snapshot, 'a/m', { inputTokens: 1000, outputTokens: 1000 })
    ).toBeNull();
  });

  it('computes cost against the snapshot, including cache pricing', () => {
    const snapshot = buildPriceSnapshot(
      [
        {
          model: 'a/m',
          provider: 'a',
          modelVersion: '1',
          pricingKnown: true,
          costPer1kInput: 0.001,
          costPer1kOutput: 0.002,
          costPer1kCacheRead: 0.0001,
        },
      ],
      { capturedAt: CAPTURED_AT }
    );
    const cost = costUnderSnapshot(snapshot, 'a/m', {
      inputTokens: 1000,
      outputTokens: 1000,
      cacheReadTokens: 1000,
    });
    // 1k input @0.001 + 1k output @0.002 + 1k cache read @0.0001
    expect(cost).toBeCloseTo(0.0031, 10);
  });

  it('carries the price source and verification timestamp', () => {
    const snapshot = buildPriceSnapshot(
      [
        {
          model: 'a/m',
          provider: 'a',
          modelVersion: '1',
          pricingKnown: true,
          costPer1kInput: 0.1,
          costPer1kOutput: 0.3,
          pricingSource: 'builtin-table',
          pricingVerified: '2026-12-01',
        },
      ],
      { capturedAt: CAPTURED_AT }
    );
    expect(snapshot.entries[0].pricingSource).toBe('builtin-table');
    expect(snapshot.entries[0].pricingVerified).toBe('2026-12-01');
  });

  it('exposes a stable digest helper', () => {
    const snapshot = buildPriceSnapshot([], { capturedAt: CAPTURED_AT });
    expect(priceSnapshotDigest(snapshot)).toBe(snapshot.snapshotId);
  });
});

describe('decision receipts', () => {
  it('records a receipt with its identity and price snapshot', () => {
    resetDecisionReceiptSinkForTests();
    const sink = new InMemoryDecisionReceiptSink();
    setDecisionReceiptSink(sink);
    const receipt = appendDecisionReceipt({
      requestId: 'req-1',
      policyId: 'memory_challenger',
      policyVersion: '1',
      shadowOnly: true,
      candidateId: 'acme/coder@1',
      taskKey: 'task-1',
      taskFingerprint: 'fp-1',
      priceSnapshotId: 'snap-1',
      nowMs: 1_700_000_000_000,
    });
    expect(receipt.decisionId).toBe('decision:req-1:memory_challenger');
    expect(receipt.outcome).toBeNull();
    expect(sink.all()).toHaveLength(1);
    resetDecisionReceiptSinkForTests();
  });

  it('links a receipt to the outcome of the SAME task', () => {
    const receipts: DecisionReceipt[] = [
      {
        schemaVersion: 'decision-receipt-v1',
        decisionId: 'd1',
        requestId: 'r1',
        policyId: 'p',
        policyVersion: '1',
        shadowOnly: true,
        candidateId: 'acme/coder@1',
        incumbentCandidateId: 'acme/cheap@1',
        taskKey: 'task-1',
        taskFingerprint: 'fp-1',
        priceSnapshotId: null,
        createdAt: CAPTURED_AT,
        outcome: null,
      },
    ];
    const result = linkDecisionOutcomes(receipts, [
      {
        taskKey: 'task-1',
        candidateId: 'acme/coder@1',
        taskOutcome: 'success',
        evidenceId: 'receipt-1',
        costUsd: 0.02,
        observedAt: CAPTURED_AT,
      },
    ]);
    expect(result.linked).toBe(1);
    expect(receipts[0].outcome?.taskOutcome).toBe('success');
    expect(receipts[0].outcome?.matchedCandidate).toBe(true);
    expect(receipts[0].outcome?.evidenceId).toBe('receipt-1');
  });

  it('does NOT link a receipt to a different task', () => {
    const receipts: DecisionReceipt[] = [
      {
        schemaVersion: 'decision-receipt-v1',
        decisionId: 'd1',
        requestId: 'r1',
        policyId: 'p',
        policyVersion: '1',
        shadowOnly: true,
        candidateId: 'acme/coder@1',
        incumbentCandidateId: null,
        taskKey: 'task-1',
        taskFingerprint: 'fp-1',
        priceSnapshotId: null,
        createdAt: CAPTURED_AT,
        outcome: null,
      },
    ];
    const result = linkDecisionOutcomes(receipts, [
      {
        taskKey: 'task-OTHER',
        candidateId: 'acme/coder@1',
        taskOutcome: 'success',
        observedAt: CAPTURED_AT,
      },
    ]);
    expect(result.linked).toBe(0);
    expect(receipts[0].outcome).toBeNull();
    expect(result.pendingReceiptIds).toEqual(['d1']);
  });

  it('never links a receipt that has no task key', () => {
    const receipts: DecisionReceipt[] = [
      {
        schemaVersion: 'decision-receipt-v1',
        decisionId: 'd1',
        requestId: 'r1',
        policyId: 'p',
        policyVersion: '1',
        shadowOnly: true,
        candidateId: 'acme/coder@1',
        incumbentCandidateId: null,
        taskKey: null,
        taskFingerprint: null,
        priceSnapshotId: null,
        createdAt: CAPTURED_AT,
        outcome: null,
      },
    ];
    const result = linkDecisionOutcomes(receipts, [
      {
        taskKey: 'task-1',
        candidateId: 'acme/coder@1',
        taskOutcome: 'success',
        observedAt: CAPTURED_AT,
      },
    ]);
    expect(result.linked).toBe(0);
  });

  it('records when the recommended candidate was NOT the one that succeeded', () => {
    const receipts: DecisionReceipt[] = [
      {
        schemaVersion: 'decision-receipt-v1',
        decisionId: 'd1',
        requestId: 'r1',
        policyId: 'p',
        policyVersion: '1',
        shadowOnly: true,
        candidateId: 'acme/coder@1',
        incumbentCandidateId: null,
        taskKey: 'task-1',
        taskFingerprint: null,
        priceSnapshotId: null,
        createdAt: CAPTURED_AT,
        outcome: null,
      },
    ];
    linkDecisionOutcomes(receipts, [
      {
        taskKey: 'task-1',
        candidateId: 'acme/other@1',
        taskOutcome: 'success',
        observedAt: CAPTURED_AT,
      },
    ]);
    expect(receipts[0].outcome?.matchedCandidate).toBe(false);
  });
});
