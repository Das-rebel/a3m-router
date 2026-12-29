/**
 * Model-version provenance (PR 2).
 *
 * The identity of a candidate is (provider, model, modelVersion). A version
 * must come from reliable evidence and must be distinguishable by source;
 * unknown stays unknown.
 */

import { describe, expect, it } from 'vitest';
import {
  MODEL_VERSION_PROVENANCE_SCHEMA_VERSION,
  MODEL_VERSION_SOURCES,
  classifyExistingModelVersion,
  extractImmutableModelVersion,
  isModelVersionSource,
  isMutableAliasModel,
  resolveModelVersionProvenance,
  summarizeVersionProvenance,
} from '../../src/identity/modelVersionProvenance';
import { UNKNOWN_MODEL_VERSION, candidateIdentity } from '../../src/identity/candidateIdentity';
import {
  InMemoryMemoryStore,
  GatewayMemory,
  LEARNING_EVENT_SCHEMA_VERSION,
} from '../../src/learning/durableMemory';
import { validateLearningEvent } from '../../src/learning/eventLedger';
import {
  InMemoryEpisodeStore,
  REQUEST_RECORD_SCHEMA_VERSION,
  ATTEMPT_RECORD_SCHEMA_VERSION,
  validateAttemptRecord,
} from '../../src/learning/episodeStore';
import { deriveTaskSignature } from '../../src/learning/taskSignature';

describe('model-version provenance', () => {
  it('declares its schema version and the four source classes', () => {
    expect(MODEL_VERSION_PROVENANCE_SCHEMA_VERSION).toBe('model-version-provenance-v1');
    expect(MODEL_VERSION_SOURCES).toEqual([
      'exact_version',
      'configured_version',
      'mutable_alias',
      'unknown_version',
    ]);
  });

  describe('extractImmutableModelVersion', () => {
    it('recognises dated snapshot identifiers', () => {
      expect(extractImmutableModelVersion('gpt-4o-2024-08-06')).toBe('2024-08-06');
      expect(extractImmutableModelVersion('claude-sonnet-4-20250514')).toBe('20250514');
      expect(extractImmutableModelVersion('anthropic.claude-3-5-sonnet-20241022')).toBe('20241022');
      expect(extractImmutableModelVersion('anthropic/claude-3.5-sonnet-2024-10-22')).toBe('2024-10-22');
    });

    it('never treats a marketing name, a year or an alias as an immutable version', () => {
      expect(extractImmutableModelVersion('gpt-4o')).toBeNull();
      expect(extractImmutableModelVersion('gpt-4o-latest')).toBeNull();
      expect(extractImmutableModelVersion('llama-2024')).toBeNull();
      expect(extractImmutableModelVersion('model-v2')).toBeNull();
      expect(extractImmutableModelVersion('gpt-4o-2024-13-40')).toBeNull();
      expect(extractImmutableModelVersion('')).toBeNull();
      expect(extractImmutableModelVersion(undefined as unknown as string)).toBeNull();
    });
  });

  describe('isMutableAliasModel', () => {
    it('treats non-dated model names as aliases', () => {
      expect(isMutableAliasModel('gpt-4o')).toBe(true);
      expect(isMutableAliasModel('gemini-2.0-flash')).toBe(true);
      expect(isMutableAliasModel('gpt-4o-latest')).toBe(true);
    });
    it('does not treat a dated snapshot as an alias', () => {
      expect(isMutableAliasModel('gpt-4o-2024-08-06')).toBe(false);
    });
    it('returns false for empty input', () => {
      expect(isMutableAliasModel('')).toBe(false);
    });
  });

  describe('resolveModelVersionProvenance', () => {
    it('prefers an exact version reported by the provider', () => {
      const p = resolveModelVersionProvenance({
        provider: 'openai',
        model: 'gpt-4o',
        configuredVersion: '2024-05-13',
        runtimeExactVersion: '2024-11-20',
        runtimeEvidence: 'provider-metadata',
      });
      expect(p.source).toBe('exact_version');
      expect(p.modelVersion).toBe('2024-11-20');
      expect(p.evidence).toBe('provider-metadata');
    });
    it('uses an explicit configured version second', () => {
      const p = resolveModelVersionProvenance({
        provider: 'openai',
        model: 'gpt-4o-2024-08-06',
        configuredVersion: ' 2024-11-20 ',
      });
      expect(p.source).toBe('configured_version');
      expect(p.modelVersion).toBe('2024-11-20');
      expect(p.evidence).toBe('provider.modelVersions');
    });
    it('uses an immutable dated model identifier third', () => {
      const p = resolveModelVersionProvenance({
        provider: 'openai',
        model: 'gpt-4o-2024-08-06',
      });
      expect(p.source).toBe('exact_version');
      expect(p.modelVersion).toBe('2024-08-06');
      expect(p.evidence).toBe('immutable-model-identifier');
    });
    it('marks a plain model name as a mutable alias and does NOT invent a version', () => {
      const p = resolveModelVersionProvenance({ provider: 'openai', model: 'gpt-4o' });
      expect(p.source).toBe('mutable_alias');
      expect(p.modelVersion).toBe(UNKNOWN_MODEL_VERSION);
      expect(p.evidence).toBe('mutable-model-alias');
    });
    it('keeps unknown unknown', () => {
      expect(resolveModelVersionProvenance({}).source).toBe('unknown_version');
      expect(resolveModelVersionProvenance({ model: '' }).source).toBe('unknown_version');
      expect(resolveModelVersionProvenance({ model: 'unknown' }).source).toBe('unknown_version');
      expect(resolveModelVersionProvenance({ configuredVersion: '   ' }).modelVersion).toBe(
        UNKNOWN_MODEL_VERSION
      );
    });
  });

  describe('version isolation', () => {
    it('different exact versions produce different candidate identities', () => {
      const a = resolveModelVersionProvenance({ model: 'gpt-4o-2024-08-06' });
      const b = resolveModelVersionProvenance({ model: 'gpt-4o-2024-11-20' });
      expect(candidateIdentity('openai', 'gpt-4o', a.modelVersion)).not.toBe(
        candidateIdentity('openai', 'gpt-4o', b.modelVersion)
      );
    });

    it('a mutable alias never inherits an exact version identity', () => {
      const alias = resolveModelVersionProvenance({ model: 'gpt-4o' });
      const exact = resolveModelVersionProvenance({ model: 'gpt-4o-2024-08-06' });
      expect(candidateIdentity('openai', 'gpt-4o', alias.modelVersion)).toBe(
        'openai/gpt-4o@unknown'
      );
      expect(candidateIdentity('openai', 'gpt-4o-2024-08-06', exact.modelVersion)).toBe(
        'openai/gpt-4o-2024-08-06@2024-08-06'
      );
    });
  });

  describe('classifyExistingModelVersion / summarizeVersionProvenance', () => {
    it('classifies legacy records without a source field from model + version', () => {
      expect(classifyExistingModelVersion('gpt-4o', '2024-08-06')).toBe('configured_version');
      expect(classifyExistingModelVersion('gpt-4o-2024-08-06', 'unknown')).toBe('exact_version');
      expect(classifyExistingModelVersion('gpt-4o', 'unknown')).toBe('mutable_alias');
      expect(classifyExistingModelVersion('', 'unknown')).toBe('unknown_version');
    });

    it('summarises counts and only counts exact + configured as concrete', () => {
      const c = summarizeVersionProvenance([
        { model: 'm', modelVersion: '1', modelVersionSource: 'exact_version' },
        { model: 'm', modelVersion: '1', modelVersionSource: 'configured_version' },
        { model: 'm', modelVersion: 'unknown', modelVersionSource: 'mutable_alias' },
        { model: 'm', modelVersion: 'unknown', modelVersionSource: 'unknown_version' },
        // legacy record with no source field
        { model: 'gpt-4o', modelVersion: 'unknown' },
      ]);
      expect(c.total).toBe(5);
      expect(c.exact_version).toBe(1);
      expect(c.configured_version).toBe(1);
      expect(c.mutable_alias).toBe(2);
      expect(c.unknown_version).toBe(1);
      expect(c.concreteVersionFraction).toBeCloseTo(0.4, 10);
    });

    it('handles an empty record set without inventing a fraction', () => {
      const c = summarizeVersionProvenance([]);
      expect(c.total).toBe(0);
      expect(c.concreteVersionFraction).toBe(0);
    });
  });

  describe('source validation', () => {
    it('accepts only the four known sources', () => {
      for (const s of MODEL_VERSION_SOURCES) expect(isModelVersionSource(s)).toBe(true);
      expect(isModelVersionSource('guessed')).toBe(false);
      expect(isModelVersionSource(null)).toBe(false);
      expect(isModelVersionSource(42)).toBe(false);
    });
  });

  describe('persistence and backwards compatibility', () => {
    it('stores and returns modelVersionSource on attempts and events', () => {
      const store = new InMemoryMemoryStore();
      const mem = new GatewayMemory({
        store,
        routerVersion: 'test',
        decisionPolicyVersion: 'test',
        enableProjection: false,
      });
      const sig = deriveTaskSignature({ prompt: 'hello world', streaming: false });

      const rec = mem.recordRequest({
        requestId: 'r1',
        prompt: 'hello world',
        candidateSet: ['openai/gpt-4o-2024-08-06@2024-08-06'],
        selectedCandidate: 'openai/gpt-4o-2024-08-06@2024-08-06',
        endpoint: '/v1/chat/completions',
        streaming: false,
      });
      expect(rec).not.toBeNull();

      const attemptBase = {
        requestId: 'r1',
        attemptId: 'r1:a1',
        attemptIndex: 1,
        candidateId: 'openai/gpt-4o-2024-08-06@2024-08-06',
        provider: 'openai',
        model: 'gpt-4o-2024-08-06',
        modelVersion: '2024-08-06',
        modelVersionSource: 'exact_version' as const,
        fallbackUsed: false,
        taskNiche: sig.taskNiche,
        featureSchemaVersion: sig.featureSchemaVersion,
        executionMode: 'non_stream' as const,
      };
      mem.recordAttemptStart(attemptBase);
      const attempt = mem.recordAttemptFinish({
        ...attemptBase,
        parentAttemptId: undefined,
        transportOutcome: 'success',
        responseUsability: 'usable',
      });

      expect(attempt?.modelVersionSource).toBe('exact_version');
      const stored = store.listAttempts('r1');
      expect(stored).toHaveLength(1);
      expect(stored[0].modelVersionSource).toBe('exact_version');

      const events = store.all();
      const started = events.find((e) => e.type === 'attempt_started');
      const finished = events.find((e) => e.type === 'attempt_finished');
      expect(started?.modelVersionSource).toBe('exact_version');
      expect(finished?.modelVersionSource).toBe('exact_version');
      store.close();
    });

    it('accepts legacy records with no modelVersionSource (backwards compatible)', () => {
      const store = new InMemoryMemoryStore();
      const req = {
        schemaVersion: REQUEST_RECORD_SCHEMA_VERSION,
        requestId: 'legacy-r',
        idempotencyKey: 'legacy-r:request',
        taskSignature: deriveTaskSignature({ prompt: 'hello world', streaming: false }),
        candidateSet: ['p/m@unknown'],
        selectedCandidate: 'p/m@unknown',
        decisionPolicyVersion: 'legacy-policy-v1',
        routerVersion: '1.0.0',
        timestamp: '2026-01-01T00:00:00.000Z',
      };
      expect(store.appendRequest(req as never)).toBe(true);
      const attempt = {
        schemaVersion: ATTEMPT_RECORD_SCHEMA_VERSION,
        attemptId: 'legacy-r:a1',
        requestId: 'legacy-r',
        attemptIndex: 1,
        candidateId: 'p/m@unknown',
        provider: 'p',
        model: 'm',
        modelVersion: 'unknown',
        fallbackUsed: false,
        transportOutcome: 'success',
        timestamp: '2026-01-01T00:00:00.000Z',
      };
      // no modelVersionSource field at all
      expect(validateAttemptRecord(attempt)).toEqual([]);
      expect(store.appendAttempt(attempt as never)).toBe(true);
      expect(store.listAttempts('legacy-r')[0].modelVersionSource).toBeUndefined();
      store.close();
    });

    it('rejects an invalid modelVersionSource in attempt records and events', () => {
      const badAttempt = {
        schemaVersion: ATTEMPT_RECORD_SCHEMA_VERSION,
        attemptId: 'r:a1',
        requestId: 'r',
        attemptIndex: 1,
        candidateId: 'p/m@unknown',
        provider: 'p',
        model: 'm',
        modelVersion: 'unknown',
        modelVersionSource: 'made-up',
        fallbackUsed: false,
        transportOutcome: 'success',
        timestamp: '2026-01-01T00:00:00.000Z',
      };
      expect(validateAttemptRecord(badAttempt)).toContain('modelVersionSource');

      const badEvent = {
        eventId: 'e1',
        requestId: 'r',
        type: 'attempt_finished',
        eventSchemaVersion: LEARNING_EVENT_SCHEMA_VERSION,
        attemptId: 'r:a1',
        taskNiche: { coding: 1 },
        featureSchemaVersion: 'task-signature-v1',
        provider: 'p',
        model: 'm',
        modelVersion: 'unknown',
        modelVersionSource: 'not-a-source',
        decisionPolicyVersion: 'v1',
        timestamp: '2026-01-01T00:00:00.000Z',
      };
      expect(validateLearningEvent(badEvent)).toContain('modelVersionSource');
    });

    it('validates an event with a known modelVersionSource', () => {
      const event = {
        eventId: 'e2',
        requestId: 'r',
        type: 'attempt_finished',
        eventSchemaVersion: LEARNING_EVENT_SCHEMA_VERSION,
        attemptId: 'r:a1',
        taskNiche: { coding: 1 },
        featureSchemaVersion: 'task-signature-v1',
        provider: 'p',
        model: 'm',
        modelVersion: 'unknown',
        modelVersionSource: 'mutable_alias',
        decisionPolicyVersion: 'v1',
        timestamp: '2026-01-01T00:00:00.000Z',
      };
      expect(validateLearningEvent(event)).toEqual([]);
    });

    it('keeps historical provenance when an alias later resolves to an exact version', () => {
      const store = new InMemoryMemoryStore();
      const mem = new GatewayMemory({
        store,
        routerVersion: 'test',
        decisionPolicyVersion: 'test',
        enableProjection: false,
      });
      const sig = deriveTaskSignature({ prompt: 'hello world', streaming: false });

      mem.recordRequest({
        requestId: 'old',
        prompt: 'hello world',
        candidateSet: ['openai/gpt-4o@unknown'],
        selectedCandidate: 'openai/gpt-4o@unknown',
        endpoint: '/v1/chat/completions',
        streaming: false,
      });
      mem.recordAttemptFinish({
        requestId: 'old',
        attemptId: 'old:a1',
        attemptIndex: 1,
        candidateId: 'openai/gpt-4o@unknown',
        provider: 'openai',
        model: 'gpt-4o',
        modelVersion: 'unknown',
        modelVersionSource: 'mutable_alias',
        fallbackUsed: false,
        taskNiche: sig.taskNiche,
        featureSchemaVersion: sig.featureSchemaVersion,
        executionMode: 'non_stream',
        transportOutcome: 'success',
        responseUsability: 'usable',
      });
      mem.recordRequest({
        requestId: 'new',
        prompt: 'hello world',
        candidateSet: ['openai/gpt-4o@2024-08-06'],
        selectedCandidate: 'openai/gpt-4o@2024-08-06',
        endpoint: '/v1/chat/completions',
        streaming: false,
      });
      mem.recordAttemptFinish({
        requestId: 'new',
        attemptId: 'new:a1',
        attemptIndex: 1,
        candidateId: 'openai/gpt-4o@2024-08-06',
        provider: 'openai',
        model: 'gpt-4o',
        modelVersion: '2024-08-06',
        modelVersionSource: 'configured_version',
        fallbackUsed: false,
        taskNiche: sig.taskNiche,
        featureSchemaVersion: sig.featureSchemaVersion,
        executionMode: 'non_stream',
        transportOutcome: 'success',
        responseUsability: 'usable',
      });

      const attempts = store.listAttempts();
      expect(attempts).toHaveLength(2);
      const old = attempts.find((a) => a.requestId === 'old')!;
      const neu = attempts.find((a) => a.requestId === 'new')!;
      // Historical provenance is preserved: the old record still says alias/unknown,
      // the new one says configured_version.
      expect(old.modelVersionSource).toBe('mutable_alias');
      expect(old.modelVersion).toBe('unknown');
      expect(neu.modelVersionSource).toBe('configured_version');
      expect(neu.modelVersion).toBe('2024-08-06');
      expect(old.candidateId).not.toBe(neu.candidateId);

      const counts = summarizeVersionProvenance(attempts);
      expect(counts.mutable_alias).toBe(1);
      expect(counts.configured_version).toBe(1);
      store.close();
    });
  });
});
