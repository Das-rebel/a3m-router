/**
 * Tests for scripts/pi_feedback_import.mjs (PWE-1 deliverable 7):
 * incremental, watermark-based Pi -> A3M durable memory import.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SqliteMemoryStore, MEMORY_DB_FILENAME } from '../../src/learning/durableMemory';
import { validateLearningEvent } from '../../src/learning/eventLedger';

const IMPORTER = join(process.cwd(), 'scripts', 'pi_feedback_import.mjs');
const hasDist = existsSync(join(process.cwd(), 'dist', 'learning', 'durableMemory.js'));
const hasDist2 = existsSync(join(process.cwd(), 'dist', 'learning', 'taskSignature.js'));

const SECRETS = [
  'SECRET_FEEDBACK_PROMPT_1',
  'SECRET_FEEDBACK_PROMPT_2',
  'SECRET_FEEDBACK_RESPONSE_1',
  'SECRET_FEEDBACK_TOOL_ARGS_1',
];

function sessionLines(opts: {
  id: string;
  cwd: string;
  prompt: string;
  provider: string;
  model: string;
  extraAssistant?: boolean;
}): string[] {
  const ts = (sec: number) => `2026-12-01T00:00:0${sec}.000Z`;
  const rows = [
    { type: 'session', id: `${opts.id}-s`, parentId: null, cwd: opts.cwd },
    {
      type: 'message',
      id: `${opts.id}-u1`,
      parentId: `${opts.id}-s`,
      message: { role: 'user', timestamp: ts(1), content: opts.prompt },
    },
    {
      type: 'message',
      id: `${opts.id}-a1`,
      parentId: `${opts.id}-u1`,
      message: {
        role: 'assistant',
        provider: opts.provider,
        model: opts.model,
        stopReason: 'toolUse',
        timestamp: ts(2),
        usage: { input: 100, output: 10, cost: { total: 0.01 } },
        content: [
          { type: 'thinking', thinking: 'SECRET_THINKING_NEVER_STORED' },
          {
            type: 'toolCall',
            id: `${opts.id}-tc1`,
            name: 'bash',
            arguments: { command: `npm test -- ${SECRETS[3]}` },
          },
        ],
      },
    },
    {
      type: 'message',
      id: `${opts.id}-tr1`,
      parentId: `${opts.id}-a1`,
      message: {
        role: 'toolResult',
        toolCallId: `${opts.id}-tc1`,
        toolName: 'bash',
        isError: false,
        content: SECRETS[2],
      },
    },
    {
      type: 'message',
      id: `${opts.id}-a2`,
      parentId: `${opts.id}-tr1`,
      message: {
        role: 'assistant',
        provider: opts.provider,
        model: opts.model,
        stopReason: 'stop',
        timestamp: ts(3),
        usage: { input: 120, output: 12, cost: { total: 0.02 } },
        content: [{ type: 'text', text: SECRETS[2] }],
      },
    },
  ];
  return rows.map((r) => JSON.stringify(r));
}

describe('pi_feedback_import.mjs', () => {
  it('requires an explicit memory directory', () => {
    const r = spawnSync(process.execPath, [IMPORTER], { encoding: 'utf8', env: { ...process.env, A3M_MEMORY_DIR: '' } });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/Refusing to run without an explicit memory directory/);
  });

  it('imports incrementally with a watermark, is idempotent and leaks no content', () => {
    if (!hasDist || !hasDist2) return;
    const base = mkdtempSync(join(tmpdir(), 'pi-feedback-test-'));
    try {
      const sessionsDir = join(base, 'sessions');
      const memoryDir = join(base, 'memory');
      const summaryPath = join(base, 'summary.json');
      const { mkdirSync } = require('node:fs') as typeof import('node:fs');
      mkdirSync(sessionsDir, { recursive: true });

      const file1 = join(sessionsDir, 'session-1.jsonl');
      const file2 = join(sessionsDir, 'session-2.jsonl');
      writeFileSync(
        file1,
        sessionLines({
          id: 's1',
          cwd: '/Users/example/proj1',
          prompt: `${SECRETS[0]} fix this typescript bug`,
          provider: 'alpha',
          model: 'model-a',
        }).join('\n') + '\n'
      );
      writeFileSync(
        file2,
        sessionLines({
          id: 's2',
          cwd: '/Users/example/proj2',
          prompt: `${SECRETS[1]} explain how closures work`,
          provider: 'beta',
          model: 'model-b',
        }).join('\n') + '\n'
      );

      const run = () => {
        const stdout = execFileSync(
          process.execPath,
          [
            IMPORTER,
            '--dir',
            sessionsDir,
            '--memory-dir',
            memoryDir,
            '--backend',
            'sqlite',
            '--summary',
            summaryPath,
          ],
          { encoding: 'utf8' }
        );
        return { stdout, result: JSON.parse(readFileSync(summaryPath, 'utf8')) };
      };

      // ---- first import ----
      const first = run();
      expect(first.result.schemaVersion).toBe('pi-feedback-import-v1');
      expect(first.result.adapter.sessionsProcessed).toBe(2);
      expect(first.result.adapter.sessionsSkippedUnchanged).toBe(0);
      // 2 sessions x 2 assistant turns
      expect(first.result.adapter.turnsImported).toBe(4);
      expect(first.result.durableMemory.requests).toBe(4);
      expect(first.result.durableMemory.attempts).toBe(4);
      expect(first.result.durableMemory.storeKind).toBe('sqlite');
      expect(first.result.adapter.workflowOutcome).toBe('unverified');

      const watermarkPath = join(memoryDir, 'pi-feedback-watermark.json');
      expect(existsSync(watermarkPath)).toBe(true);
      const watermarkRaw = readFileSync(watermarkPath, 'utf8');
      const watermark = JSON.parse(watermarkRaw);
      expect(watermark.schemaVersion).toBe('pi-feedback-watermark-v1');
      expect(Object.keys(watermark.sessions)).toHaveLength(2);
      expect(typeof watermark.lastRunAt).toBe('string');

      // ---- second import: nothing changed -> skipped ----
      const second = run();
      expect(second.result.adapter.sessionsProcessed).toBe(0);
      expect(second.result.adapter.sessionsSkippedUnchanged).toBe(2);
      expect(second.result.adapter.turnsImported).toBe(0);
      expect(second.result.durableMemory.requests).toBe(4);
      expect(second.result.durableMemory.attempts).toBe(4);

      // ---- append a new turn to session-1 -> only that file is re-processed ----
      const newTurn = {
        type: 'message',
        id: 's1-a3',
        parentId: 's1-a2',
        message: {
          role: 'assistant',
          provider: 'alpha',
          model: 'model-a',
          stopReason: 'stop',
          timestamp: '2026-12-01T00:00:04.000Z',
          usage: { input: 50, output: 5, cost: { total: 0.005 } },
          content: [{ type: 'text', text: SECRETS[2] }],
        },
      };
      appendFileSync(file1, JSON.stringify(newTurn) + '\n');
      const future = new Date(Date.now() + 5000);
      utimesSync(file1, future, future);

      const third = run();
      expect(third.result.adapter.sessionsProcessed).toBe(1);
      expect(third.result.adapter.sessionsSkippedUnchanged).toBe(1);
      expect(third.result.adapter.turnsImported).toBe(3); // re-processed file has 3 turns (2 old idempotent + 1 new)
      expect(third.result.durableMemory.requests).toBe(5);
      expect(third.result.durableMemory.attempts).toBe(5);

      // ---- --force re-processes an unchanged session but stays idempotent ----
      const forced = execFileSync(
        process.execPath,
        [
          IMPORTER,
          '--dir',
          sessionsDir,
          '--memory-dir',
          memoryDir,
          '--backend',
          'sqlite',
          '--force',
          '--limit-sessions',
          '1',
          '--summary',
          summaryPath,
        ],
        { encoding: 'utf8' }
      );
      const forcedResult = JSON.parse(readFileSync(summaryPath, 'utf8'));
      expect(forcedResult.adapter.sessionsProcessed).toBe(1);
      expect(forcedResult.durableMemory.requests).toBe(5);
      expect(forcedResult.durableMemory.attempts).toBe(5);
      expect(forced).not.toContain(SECRETS[0]);

      // ---- verify durable memory content: valid events, no duplicates, no secrets ----
      const store = new SqliteMemoryStore(join(memoryDir, MEMORY_DB_FILENAME));
      expect(store.countRequests()).toBe(5);
      expect(store.countAttempts()).toBe(5);
      expect(store.listRequests().every((r) => !!r.workflowId)).toBe(true);
      const events = store.all();
      expect(events.every((e) => validateLearningEvent(e).length === 0)).toBe(true);
      expect(new Set(events.map((e) => e.eventId)).size).toBe(events.length);

      const dbContent = JSON.stringify(store.episodes()) + JSON.stringify(events);
      for (const secret of [...SECRETS, 'SECRET_THINKING_NEVER_STORED']) {
        expect(dbContent).not.toContain(secret);
        expect(first.stdout).not.toContain(secret);
        expect(JSON.stringify(first.result)).not.toContain(secret);
        expect(watermarkRaw).not.toContain(secret);
      }
      store.close();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  }, 30000);
});
