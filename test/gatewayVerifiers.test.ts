/**
 * V4 Phase 2c: deterministic gateway response verification tests.
 *
 * Transport success, usability and verified correctness stay distinct:
 * - only deterministic contracts (JSON / tool-call schema / truncation) produce
 *   verification evidence;
 * - plain free-form text returns null (never a fake "verified success").
 */

import { describe, expect, it } from 'vitest';
import {
  GATEWAY_CONTRACT_VERIFIER_ID,
  GATEWAY_CONTRACT_VERIFIER_RELIABILITY,
  GATEWAY_CONTRACT_VERIFIER_VERSION,
  MAX_GATEWAY_VERIFICATION_CHARS,
  evaluateGatewayContracts,
  extractRequestedToolNames,
  gatewayContractVerifier,
  unverifiedGatewayVerification,
  verifyGatewayResponse,
} from '../src/evaluation/gatewayVerifiers';
import { validateLearningEvent, LEARNING_EVENT_SCHEMA_VERSION } from '../src/learning/eventLedger';

describe('deterministic gateway contracts', () => {
  it('valid JSON-looking content passes and never stores the response text', () => {
    const content = '{"answer": 42, "secret": "NOT_STORED"}';
    const v = verifyGatewayResponse({ content, finishReason: 'stop' })!;
    expect(v).toMatchObject({
      outcome: 'success',
      verifierId: GATEWAY_CONTRACT_VERIFIER_ID,
      verifierVersion: GATEWAY_CONTRACT_VERIFIER_VERSION,
      verifierKind: 'schema',
      verifierScore: 1,
      verifierReliability: GATEWAY_CONTRACT_VERIFIER_RELIABILITY,
      evidenceStatus: 'validated',
      evidenceProvenance: 'gateway://contract/json',
    });
    expect(v.evidenceReferences).toEqual(['contract:json']);
    expect(JSON.stringify(v)).not.toContain('NOT_STORED');
  });

  it('invalid JSON-looking content fails the JSON contract with a low score', () => {
    const v = verifyGatewayResponse({ content: '{"answer": 42', finishReason: 'stop' })!;
    expect(v.outcome).toBe('failure');
    expect(v.verifierScore).toBe(0.1);
    expect(v.evidenceProvenance).toBe('gateway://contract/json');
    expect(v.evidenceReferences).toContain('failure:response is not valid JSON');
  });

  it('response_format json_object forces JSON checking even for non-JSON text', () => {
    expect(evaluateGatewayContracts({ content: 'not json', responseFormat: { type: 'json_object' } })).toMatchObject({
      verified: false,
      contract: 'json',
    });
    expect(evaluateGatewayContracts({ content: '{"ok":true}', responseFormat: { type: 'json_schema' } })).toMatchObject({
      verified: true,
      contract: 'json',
    });
  });

  it('truncated responses (finish_reason length) are failures', () => {
    const v = verifyGatewayResponse({ content: 'partial answer', finishReason: 'length' })!;
    expect(v.outcome).toBe('failure');
    expect(v.verifierScore).toBe(0.2);
    expect(v.evidenceProvenance).toBe('gateway://contract/finish_reason');
    expect(evaluateGatewayContracts({ content: 'x', finishReason: 'max_tokens' })?.verified).toBe(false);
  });

  it('plain free-form text with a normal finish is NOT claimed as verified', () => {
    expect(verifyGatewayResponse({ content: 'Here is a normal answer.', finishReason: 'stop' })).toBeNull();
    expect(evaluateGatewayContracts({ content: 'Here is a normal answer.', finishReason: 'stop' })).toBeNull();
  });

  it('validates tool-call names and JSON arguments', () => {
    const tools = [
      { type: 'function', function: { name: 'get_weather', parameters: {} } },
      { type: 'function', function: { name: 'search', parameters: {} } },
    ];
    expect(extractRequestedToolNames(tools)).toEqual(['get_weather', 'search']);

    const ok = verifyGatewayResponse({
      content: '',
      finishReason: 'stop',
      requestedToolNames: extractRequestedToolNames(tools),
      toolCalls: [{ function: { name: 'get_weather', arguments: '{"city":"Pune"}' } }],
    })!;
    expect(ok.outcome).toBe('success');
    expect(ok.evidenceProvenance).toBe('gateway://contract/tool_call');

    const unknownTool = verifyGatewayResponse({
      content: '',
      requestedToolNames: ['get_weather'],
      toolCalls: [{ function: { name: 'delete_everything', arguments: '{}' } }],
    })!;
    expect(unknownTool.outcome).toBe('failure');
    expect(unknownTool.evidenceReferences).toContain('failure:unknown tool delete_everything');

    const badArgs = verifyGatewayResponse({
      content: '',
      requestedToolNames: ['get_weather'],
      toolCalls: [{ function: { name: 'get_weather', arguments: '{bad json' } }],
    })!;
    expect(badArgs.outcome).toBe('failure');
    expect(badArgs.evidenceReferences).toEqual(
      expect.arrayContaining(['failure:tool get_weather arguments not valid JSON'])
    );

    const missingName = verifyGatewayResponse({
      content: '',
      toolCalls: [{ function: { arguments: '{}' } }],
    })!;
    expect(missingName.outcome).toBe('failure');
  });

  it('is a valid VerifierRegistry-shaped verifier', () => {
    expect(gatewayContractVerifier.id).toBe(GATEWAY_CONTRACT_VERIFIER_ID);
    expect(gatewayContractVerifier.kind).toBe('schema');
    expect(gatewayContractVerifier.reliabilityPrior).toBe(GATEWAY_CONTRACT_VERIFIER_RELIABILITY);
    expect(gatewayContractVerifier.verify({ content: '{"ok":1}' })).toMatchObject({
      verified: true,
      score: 1,
    });
    expect(gatewayContractVerifier.verify({ content: 'plain text' })).toMatchObject({
      verified: false,
      confidence: 0,
    });
  });

  it('exposes an explicit bounded-buffer policy and an unverified result helper', () => {
    expect(MAX_GATEWAY_VERIFICATION_CHARS).toBe(1_000_000);
    const v = unverifiedGatewayVerification('size_limit');
    expect(v).toMatchObject({
      outcome: 'unverified',
      verifierId: GATEWAY_CONTRACT_VERIFIER_ID,
      verifierVersion: GATEWAY_CONTRACT_VERIFIER_VERSION,
      verifierKind: 'schema',
      evidenceStatus: 'observed',
      evidenceProvenance: 'gateway://contract/skipped:size_limit',
      evidenceReferences: ['skipped:size_limit'],
    });
    expect(v.verifierScore).toBeUndefined();
  });

  it('produces learning-compatible verification fields', () => {
    const v = verifyGatewayResponse({ content: '{"ok":1}' })!;
    const event = {
      eventId: 'e1',
      requestId: 'r1',
      attemptId: 'r1:a1',
      type: 'verification_completed' as const,
      eventSchemaVersion: LEARNING_EVENT_SCHEMA_VERSION,
      taskNiche: { coding: 1 },
      featureSchemaVersion: 'task-signature-v1',
      provider: 'alpha',
      model: 'model-a',
      modelVersion: '1',
      taskOutcome: v.outcome,
      verifierId: v.verifierId,
      verifierVersion: v.verifierVersion,
      verifierKind: v.verifierKind,
      verifierScore: v.verifierScore,
      verifierReliability: v.verifierReliability,
      evidenceStatus: v.evidenceStatus,
      evidenceProvenance: v.evidenceProvenance,
      evidenceReferences: v.evidenceReferences,
      decisionPolicyVersion: 'legacy-policy-v1',
      timestamp: '2026-12-21T00:00:00.000Z',
    };
    expect(validateLearningEvent(event)).toEqual([]);
  });
});
