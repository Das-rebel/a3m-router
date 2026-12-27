/**
 * Tests for scripts/pi_history_adapter.mjs (PWE-1 deliverable 2).
 *
 * Verifies:
 * - active-branch only conversion (abandoned branch excluded)
- workflowId groups multiple model requests from one Pi session
 * - no prompt/response/thinking/tool argument/tool result/error content leaks
 * - deterministic verification provenance uses pi-session:// and only applies
 *   to deterministic contracts (plain text stays unverified)
 * - tool errors are counted separately from turn transport success
 * - durable memory gets request + attempt + valid LearningEvents
 * - re-running the adapter is idempotent
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SqliteMemoryStore } from '../../src/learning/durableMemory';
import { validateLearningEvent } from '../../src/learning/eventLedger';
import { MEMORY_DB_FILENAME } from '../../src/learning/durableMemory';

const ADAPTER = join(process.cwd(), 'scripts', 'pi_history_adapter.mjs');
const hasDist = existsSync(join(process.cwd(), 'dist', 'learning', 'taskSignature.js'));

const SECRETS = [
  'SECRET_PROMPT_ALPHA',
  'SECRET_RESPONSE_BETA',
  'SECRET_THINKING_GAMMA',
  'SECRET_TOOL_ARGS_DELTA',
  'SECRET_TOOL_RESULT_EPSILON',
  'SECRET_ERROR_MESSAGE_ZETA',
];

function fixture(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pi-adapter-test-'));
  const rows = [
    { type: 'session', id: 's1', parentId: null, cwd: '/Users/example/project-alpha', timestamp: '2026-12-01T00:00:00.000Z' },
    {
      type: 'message', id: 'm1', parentId: 's1', timestamp: '2026-12-01T00:00:01.000Z',
      message: { role: 'user', timestamp: '2026-12-01T00:00:01.000Z', content: [{ type: 'text', text: `${SECRETS[0]} fix this typescript bug` }] },
    },
    // Active turn 1: tool call with valid JSON args + a tool error result
    {
      type: 'message', id: 'a1', parentId: 'm1', timestamp: '2026-12-01T00:00:02.000Z',
      message: {
        role: 'assistant', provider: 'alpha', model: 'model-a', stopReason: 'toolUse',
        timestamp: '2026-12-01T00:00:02.000Z',
        usage: { input: 100, output: 10, cost: { total: 0.01 } },
        content: [
          { type: 'thinking', thinking: SECRETS[2] },
          { type: 'text', text: 'Let me check the parser.' },
          { type: 'toolCall', name: 'bash', arguments: { command: SECRETS[3] } },
        ],
      },
    },
    {
      type: 'message', id: 'tr1', parentId: 'a1', timestamp: '2026-12-01T00:00:03.000Z',
      message: { role: 'toolResult', toolName: 'bash', isError: true, content: SECRETS[4] },
    },
    // Abandoned branch
    {
      type: 'message', id: 'a-abandoned', parentId: 'a1', timestamp: '2026-12-01T00:00:04.000Z',
      message: {
        role: 'assistant', provider: 'abandoned', model: 'abandoned-model', stopReason: 'stop',
        timestamp: '2026-12-01T00:00:04.000Z',
        usage: { input: 999, output: 999, cost: { total: 9.99 } },
        content: [{ type: 'text', text: SECRETS[1] }],
      },
    },
    // Active turn 2: JSON text response
    {
      type: 'message', id: 'a2', parentId: 'tr1', timestamp: '2026-12-01T00:00:05.000Z',
      message: {
        role: 'assistant', provider: 'beta', model: 'model-b', stopReason: 'stop',
        timestamp: '2026-12-01T00:00:05.000Z',
        usage: { input: 200, output: 20, cost: { total: 0.02 } },
        content: [{ type: 'text', text: '{"ok":true}' }],
      },
    },
    // Active turn 3: plain free-form text (no deterministic contract)
    {
      type: 'message', id: 'a3', parentId: 'a2', timestamp: '2026-12-01T00:00:06.000Z',
      message: {
        role: 'assistant', provider: 'beta', model: 'model-b', stopReason: 'stop',
        timestamp: '2026-12-01T00:00:06.000Z',
        usage: { input: 50, output: 5, cost: { total: 0.005 } },
        content: [{ type: 'text', text: SECRETS[1] + ' Here is a normal answer.' }],
      },
    },
    // Active turn 4: error stop reason
    {
      type: 'message', id: 'a4', parentId: 'a3', timestamp: '2026-12-01T00:00:07.000Z',
      message: {
        role: 'assistant', provider: 'gamma', model: 'model-c', stopReason: 'error',
        errorMessage: SECRETS[5],
        timestamp: '2026-12-01T00:00:07.000Z',
        usage: { input: 30, output: 0, cost: { total: 0 } },
        content: [],
      },
    },
    // Last row = active leaf (control follow-up)
    {
      type: 'message', id: 'm2', parentId: 'a4', timestamp: '2026-12-01T00:00:08.000Z',
      message: { role: 'user', timestamp: '2026-12-01T00:00:08.000Z', content: 'continue' },
    },
  ];
  writeFileSync(join(dir, 'session-1.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return dir;
}

describe('pi_history_adapter.mjs', () => {
  it('converts active-branch turns into privacy-safe observations and memory', () => {
    if (!hasDist) return;
    const dir = fixture();
    try {
      const out = join(dir, 'observations.jsonl');
      const memDir = join(dir, 'memory');
      const summaryPath = join(dir, 'summary.json');

      const stdout = execFileSync(
        process.execPath,
        [ADAPTER, '--dir', dir, '--out', out, '--memory-dir', memDir, '--backend', 'sqlite', '--summary', summaryPath],
        { encoding: 'utf8' }
      );
      const summary = JSON.parse(readFileSync(summaryPath, 'utf8'));
      const obsRaw = readFileSync(out, 'utf8');
      const observations = obsRaw.trim().split('\n').map((l) => JSON.parse(l));

      // Active branch only: 4 turns (a1, a2, a3, a4); abandoned branch excluded.
      expect(summary.sessionsScanned).toBe(1);
      expect(summary.workflows).toBe(1);
      expect(summary.turns).toBe(4);
      expect(summary.toolCallsTotal).toBe(1);
      expect(summary.toolErrorsTotal).toBe(1);
      expect(summary.workflowOutcome).toBe('unverified');
      expect(summary.candidates).toEqual({
        'alpha/model-a@unknown': 1,
        'beta/model-b@unknown': 2,
        'gamma/model-c@unknown': 1,
      });
      expect(summary.transportOutcomes).toEqual({ success: 3, provider_error: 1 });
      expect(summary.usability).toEqual({ usable: 3 });
      expect(summary.verificationOutcomes).toEqual({ success: 2 });

      expect(observations).toHaveLength(4);
      expect(new Set(observations.map((o) => o.workflowId)).size).toBe(1);
      expect(observations[0].workflowId).toMatch(/^pi-[0-9a-f]{16}$/);
      expect(observations.map((o) => o.requestId)).toEqual([
        `${observations[0].workflowId}:r1`,
        `${observations[0].workflowId}:r2`,
        `${observations[0].workflowId}:r3`,
        `${observations[0].workflowId}:r4`,
      ]);

      // Deterministic verification provenance
      expect(observations[0].verification).toMatchObject({
        outcome: 'success',
        verifierId: 'gateway-contract-verifier',
        evidenceProvenance: 'pi-session://contract/tool_call',
      });
      expect(observations[1].verification).toMatchObject({
        outcome: 'success',
        evidenceProvenance: 'pi-session://contract/json',
      });
      // Plain text is not claimed verified
      expect(observations[2].verification).toBeNull();
      // Error turn is transport failure, not verification
      expect(observations[3].transportOutcome).toBe('provider_error');
      expect(observations[3].failureClassification).toBe('pi_stop_reason_error');
      expect(observations[3].verification).toBeNull();

      expect(observations[0].toolErrors).toBe(1);
      expect(observations[0].latencyMs).toBe(1000);
      expect(observations[1].latencyMs).toBe(2000);
      expect(observations[2].latencyMs).toBe(1000);

      // Privacy: nothing sensitive appears in observations, summary or stdout.
      for (const secret of SECRETS) {
        expect(obsRaw).not.toContain(secret);
        expect(JSON.stringify(summary)).not.toContain(secret);
        expect(stdout).not.toContain(secret);
      }
      expect(obsRaw).not.toContain('Here is a normal answer.');
      expect(obsRaw).not.toContain('Let me check the parser.');

      // Durable memory: 4 requests, 4 attempts, valid events
      const store = new SqliteMemoryStore(join(memDir, MEMORY_DB_FILENAME));
      expect(store.countRequests()).toBe(4);
      expect(store.countAttempts()).toBe(4);
      const events = store.all();
      // 4 turns * (request_created + attempt_started + attempt_finished) = 12
      // + 3 response_received (usable) + 2 verification_completed = 17
      expect(events.length).toBe(17);
      expect(events.every((e) => validateLearningEvent(e).length === 0)).toBe(true);
      const ep = store.getEpisode(`${observations[0].workflowId}:r1`)!;
      expect(ep.request.workflowId).toBe(observations[0].workflowId);
      expect(ep.request.executionContext?.source).toBe('pi_session');
      expect(ep.attempts[0].verification?.evidenceProvenance).toBe('pi-session://contract/tool_call');

      // Idempotent re-run
      execFileSync(
        process.execPath,
        [ADAPTER, '--dir', dir, '--out', out, '--memory-dir', memDir, '--backend', 'sqlite'],
        { encoding: 'utf8' }
      );
      expect(store.countRequests()).toBe(4);
      expect(store.countAttempts()).toBe(4);
      expect(store.all()).toHaveLength(17);
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
