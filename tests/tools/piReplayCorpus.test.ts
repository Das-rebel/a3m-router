/**
 * Tests for scripts/pi_replay_corpus.mjs (PWE-1 deliverable 4).
 *
 * Uses a synthetic git repository + fake home directory + synthetic Pi session
 * trees to verify:
 * - repo snapshot commit at task time is recorded
 * - acceptance command kinds are detected without storing command text
 * - reproducibility groups are assigned
 * - repo inference from bash references works when cwd is the home dir
 * - no prompt/command/output content leaks
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const CORPUS = join(process.cwd(), 'scripts', 'pi_replay_corpus.mjs');
const hasDist = existsSync(join(process.cwd(), 'dist', 'learning', 'taskSignature.js'));

const SECRET_PROMPT = 'SECRET_CORPUS_PROMPT_DO_NOT_LEAK';
const SECRET_CMD = 'SECRET_COMMAND_FLAG_DO_NOT_LEAK';
const SECRET_OUTPUT = 'SECRET_COMMAND_OUTPUT_DO_NOT_LEAK';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
      GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
      GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
    },
  }).trim();
}

function makeGitRepo(dir: string): string {
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q']);
  writeFileSync(join(dir, 'index.js'), 'console.log(1)\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-q', '-m', 'init']);
  return git(dir, ['rev-parse', 'HEAD']);
}

function sessionRow(over: Record<string, unknown>): string {
  return JSON.stringify(over);
}

describe('pi_replay_corpus.mjs', () => {
  it('links tasks to repo commits and acceptance signals, without leaking content', () => {
    if (!hasDist) return;
    const base = mkdtempSync(join(tmpdir(), 'pi-corpus-test-'));
    try {
      const fakeHome = join(base, 'home');
      const repoDir = join(fakeHome, 'my-project');
      mkdirSync(fakeHome, { recursive: true });
      const headSha = makeGitRepo(repoDir);

      const sessionsDir = join(base, 'sessions');
      mkdirSync(sessionsDir, { recursive: true });

      // Session 1: cwd is the real project repo.
      const rows1 = [
        sessionRow({ type: 'session', id: 's1', parentId: null, cwd: repoDir }),
        sessionRow({
          type: 'message',
          id: 'u1',
          parentId: 's1',
          message: { role: 'user', timestamp: Date.parse('2026-06-01T00:00:00.000Z'), content: SECRET_PROMPT },
        }),
        sessionRow({
          type: 'message',
          id: 'a1',
          parentId: 'u1',
          message: {
            role: 'assistant',
            provider: 'alpha',
            model: 'model-a',
            stopReason: 'toolUse',
            timestamp: '2026-06-01T00:00:01.000Z',
            content: [
              {
                type: 'toolCall',
                id: 'tc1',
                name: 'bash',
                arguments: { command: `npm test -- ${SECRET_CMD}` },
              },
            ],
          },
        }),
        sessionRow({
          type: 'message',
          id: 'tr1',
          parentId: 'a1',
          message: {
            role: 'toolResult',
            toolCallId: 'tc1',
            toolName: 'bash',
            isError: false,
            content: SECRET_OUTPUT,
          },
        }),
        sessionRow({
          type: 'message',
          id: 'a2',
          parentId: 'tr1',
          message: {
            role: 'assistant',
            provider: 'alpha',
            model: 'model-a',
            stopReason: 'stop',
            timestamp: '2026-06-01T00:00:02.000Z',
            content: [{ type: 'text', text: 'done' }],
          },
        }),
      ];
      writeFileSync(join(sessionsDir, 's1.jsonl'), rows1.join('\n') + '\n');

      // Session 2: cwd is the (non-git) fake home; repo referenced by bash command.
      const rows2 = [
        sessionRow({ type: 'session', id: 's2', parentId: null, cwd: fakeHome }),
        sessionRow({
          type: 'message',
          id: 'u2',
          parentId: 's2',
          message: {
            role: 'user',
            timestamp: '2026-06-02T00:00:00.000Z',
            content: 'fix failing tests and build the project',
          },
        }),
        sessionRow({
          type: 'message',
          id: 'a3',
          parentId: 'u2',
          message: {
            role: 'assistant',
            provider: 'beta',
            model: 'model-b',
            stopReason: 'toolUse',
            timestamp: '2026-06-02T00:00:01.000Z',
            content: [
              {
                type: 'toolCall',
                id: 'tc2',
                name: 'bash',
                arguments: { command: `cd ${repoDir} && npm run build` },
              },
            ],
          },
        }),
        sessionRow({
          type: 'message',
          id: 'tr2',
          parentId: 'a3',
          message: {
            role: 'toolResult',
            toolCallId: 'tc2',
            toolName: 'bash',
            isError: true,
            content: SECRET_OUTPUT,
          },
        }),
        sessionRow({
          type: 'message',
          id: 'a4',
          parentId: 'tr2',
          message: {
            role: 'assistant',
            provider: 'beta',
            model: 'model-b',
            stopReason: 'stop',
            timestamp: '2026-06-02T00:00:02.000Z',
            content: [{ type: 'text', text: 'done' }],
          },
        }),
      ];
      writeFileSync(join(sessionsDir, 's2.jsonl'), rows2.join('\n') + '\n');

      // Session 3: non-repo cwd, no acceptance command -> observational.
      const plainDir = join(base, 'plain');
      mkdirSync(plainDir, { recursive: true });
      const rows3 = [
        sessionRow({ type: 'session', id: 's3', parentId: null, cwd: plainDir }),
        sessionRow({
          type: 'message',
          id: 'u3',
          parentId: 's3',
          message: { role: 'user', timestamp: '2026-06-03T00:00:00.000Z', content: 'explain closures' },
        }),
        sessionRow({
          type: 'message',
          id: 'a5',
          parentId: 'u3',
          message: {
            role: 'assistant',
            provider: 'gamma',
            model: 'model-c',
            stopReason: 'stop',
            timestamp: '2026-06-03T00:00:01.000Z',
            content: [{ type: 'text', text: 'a closure is...' }],
          },
        }),
      ];
      writeFileSync(join(sessionsDir, 's3.jsonl'), rows3.join('\n') + '\n');

      const outPath = join(base, 'corpus.jsonl');
      const summaryPath = join(base, 'summary.json');
      const stdout = execFileSync(
        process.execPath,
        [CORPUS, '--home', fakeHome, '--dir', sessionsDir, '--out', outPath, '--summary', summaryPath],
        { encoding: 'utf8' }
      );

      const summary = JSON.parse(readFileSync(summaryPath, 'utf8'));
      const corpusRaw = readFileSync(outPath, 'utf8');
      const records = corpusRaw.trim().split('\n').map((l) => JSON.parse(l));

      expect(summary.schemaVersion).toBe('pi-replay-corpus-summary-v1');
      expect(summary.sessionsScanned).toBe(3);
      expect(summary.tasksTotal).toBe(3);
      expect(summary.groups).toEqual({
        reproducible: 2,
        partially_reproducible: 0,
        observational: 1,
      });
      expect(summary.withRepoCommit).toBe(2);
      expect(summary.withAcceptanceSignal).toBe(2);
      expect(summary.withBoth).toBe(2);
      expect(summary.acceptanceKinds).toEqual({ tests: 1, build: 1 });
      // session 1 cwd + session 2 inferred from bash
      expect(summary.repoSources).toEqual({ session_cwd: 1, inferred_from_bash: 1, none: 1 });
      expect(summary.repos['my-project']).toEqual({ tasks: 2, reproducible: 2, withCommit: 2 });

      expect(records).toHaveLength(3);
      const r1 = records.find((r) => r.project === 'my-project' && r.repoSource === 'session_cwd')!;
      expect(r1.group).toBe('reproducible');
      expect(r1.repoCommit).toBe(headSha);
      expect(r1.acceptanceKinds).toEqual(['tests']);
      expect(r1.repoRootBasename).toBe('my-project');
      // numeric epoch-ms Pi timestamp is normalised to ISO
      expect(r1.timestamp).toBe('2026-06-01T00:00:00.000Z');

      const r2 = records.find((r) => r.repoSource === 'inferred_from_bash')!;
      expect(r2.group).toBe('reproducible');
      expect(r2.repoCommit).toBe(headSha);
      expect(r2.acceptanceKinds).toEqual(['build']);
      expect(r2.bashErrors).toBe(1);
      expect(r2.repoRootBasename).toBe('my-project');

      const r3 = records.find((r) => r.group === 'observational')!;
      expect(r3.repoCommit).toBeNull();
      expect(r3.acceptanceKinds).toEqual([]);

      // Privacy: no prompt, command, or command output content anywhere.
      for (const secret of [SECRET_PROMPT, SECRET_CMD, SECRET_OUTPUT]) {
        expect(corpusRaw).not.toContain(secret);
        expect(JSON.stringify(summary)).not.toContain(secret);
        expect(stdout).not.toContain(secret);
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  }, 30000);
});
