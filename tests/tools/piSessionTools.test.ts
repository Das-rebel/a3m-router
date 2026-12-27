/**
 * Tests for the read-only Pi history tools (PWE-1 deliverables 1 + Experiment A).
 *
 * Uses a synthetic Pi session tree in a temp dir and asserts:
 * - active-branch reconstruction excludes abandoned branches;
 * - all lines / out-of-band usage are counted;
 * - no prompt/response/tool-argument content leaks into output or stdout;
 * - malformed tool/model names are sanitised;
 * - taxonomy attributes short control follow-ups to the current family;
 * - output schema is stable and deterministic apart from generatedAt.
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const INVENTORY = join(process.cwd(), 'scripts', 'pi_session_inventory.mjs');
const TAXONOMY = join(process.cwd(), 'scripts', 'pi_workload_taxonomy.mjs');

const SECRET_PROMPT = 'SECRET_PROMPT_TEXT_DO_NOT_LEAK_42';
const SECRET_TOOL_ARGS = 'SECRET_TOOL_ARGUMENTS_DO_NOT_LEAK_99';
const SECRET_RESPONSE = 'SECRET_ASSISTANT_RESPONSE_DO_NOT_LEAK_77';

function sessionFixture(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pi-history-test-'));
  const rows = [
    {
      type: 'session',
      id: 's1',
      parentId: null,
      timestamp: '2026-12-01T00:00:00.000Z',
      cwd: '/Users/example/project-alpha',
    },
    {
      type: 'message',
      id: 'm1',
      parentId: 's1',
      timestamp: '2026-12-01T00:00:01.000Z',
      message: {
        role: 'user',
        content: [{ type: 'text', text: `${SECRET_PROMPT} fix this typescript bug in the parser` }],
      },
    },
    {
      type: 'message',
      id: 'm2',
      parentId: 'm1',
      timestamp: '2026-12-01T00:00:02.000Z',
      message: {
        role: 'assistant',
        provider: 'alpha',
        model: 'model-a',
        stopReason: 'toolUse',
        usage: { input: 100, output: 10, cacheRead: 50, cacheWrite: 5, cost: { total: 0.01 } },
        content: [
          {
            type: 'toolCall',
            name: 'bash',
            arguments: { command: SECRET_TOOL_ARGS },
          },
          {
            type: 'toolCall',
            name: `malformed tool name ${SECRET_TOOL_ARGS}`,
            arguments: {},
          },
        ],
      },
    },
    // Abandoned branch child of m2 (not an ancestor of the final leaf)
    {
      type: 'message',
      id: 'm3-abandoned',
      parentId: 'm2',
      timestamp: '2026-12-01T00:00:03.000Z',
      message: {
        role: 'assistant',
        provider: 'abandoned-provider',
        model: 'abandoned-model',
        stopReason: 'stop',
        usage: { input: 999, output: 999, cost: { total: 9.99 } },
        content: [{ type: 'text', text: SECRET_RESPONSE }],
      },
    },
    {
      type: 'message',
      id: 'm4',
      parentId: 'm2',
      timestamp: '2026-12-01T00:00:04.000Z',
      message: {
        role: 'toolResult',
        isError: true,
        content: SECRET_RESPONSE,
      },
    },
    {
      type: 'message',
      id: 'm5',
      parentId: 'm4',
      timestamp: '2026-12-01T00:00:05.000Z',
      message: { role: 'user', content: 'continue' },
    },
    {
      type: 'message',
      id: 'm6',
      parentId: 'm5',
      timestamp: '2026-12-01T00:00:06.000Z',
      message: {
        role: 'assistant',
        provider: 'beta',
        model: 'model-b',
        stopReason: 'stop',
        usage: { input: 200, output: 20, cacheRead: 0, cacheWrite: 0, cost: { total: 0.02 } },
        content: [{ type: 'text', text: SECRET_RESPONSE }],
      },
    },
    {
      type: 'usage',
      id: 'u1',
      parentId: 'm6',
      timestamp: '2026-12-01T00:00:07.000Z',
      kind: 'context_prune',
      provider: 'alpha',
      model: 'model-a',
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: { total: 0.001 } },
      note: SECRET_RESPONSE,
    },
    // Active leaf is the last row.
    {
      type: 'message',
      id: 'm7',
      parentId: 'u1',
      timestamp: '2026-12-01T00:00:08.000Z',
      message: {
        role: 'user',
        content: 'Design a completely new architecture for the caching layer and compare the trade-offs',
      },
    },
  ];
  writeFileSync(join(dir, 'session-1.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return dir;
}

describe('pi_session_inventory.mjs', () => {
  it('reports active-branch and all-row totals, sanitises names and leaks no content', () => {
    const dir = sessionFixture();
    try {
      const outPath = join(dir, 'inventory.json');
      const stdout = execFileSync(process.execPath, [INVENTORY, '--dir', dir, '--out', outPath], {
        encoding: 'utf8',
      });
      const raw = readFileSync(outPath, 'utf8');
      const out = JSON.parse(raw);

      expect(out.schemaVersion).toBe('pi-session-inventory-v1');
      expect(out.sessionFiles).toBe(1);
      expect(out.malformedLines).toBe(0);
      expect(out.activeBranch.sessions).toBe(1);
      expect(out.activeBranch.messageRoles).toMatchObject({
        user: 3,
        assistant: 2,
        toolResult: 1,
      });
      // Active branch only sees alpha/model-a and beta/model-b
      expect(out.activeBranch.providersModels).toEqual({
        'alpha/model-a': 1,
        'beta/model-b': 1,
      });
      // Abandoned branch is in allPersistedRows but not in activeBranch
      expect(out.allPersistedRows.providersModels['abandoned-provider/abandoned-model']).toBe(1);
      expect(out.activeBranch.providersModels['abandoned-provider/abandoned-model']).toBeUndefined();
      expect(out.activeBranch.inputTokens).toBe(300); // 100 + 200
      expect(out.activeBranch.outputTokens).toBe(30);
      expect(out.activeBranch.reportedCost).toBeCloseTo(0.03, 10);
      expect(out.allPersistedRows.reportedCost).toBeCloseTo(10.02, 10);

      // Out-of-band usage reported separately
      expect(out.outOfBandUsage.rows).toBe(1);
      expect(out.outOfBandUsage.reportedCost).toBeCloseTo(0.001, 10);
      expect(out.outOfBandUsage.byKind).toEqual({ context_prune: 1 });

      // Tool name sanitisation: the safe 'bash' key survives, the malformed
      // command-bearing name is collapsed to '(malformed)'.
      expect(Object.keys(out.activeBranch.toolCalls).sort()).toEqual(['(malformed)', 'bash']);
      expect(out.activeBranch.toolErrors).toBe(1);
      expect(out.activeBranch.bashToolCalls).toBe(1);

      expect(out.activeBranch.projects).toEqual({ 'project-alpha': 1 });

      // Privacy: no content in JSON or stdout
      for (const secret of [SECRET_PROMPT, SECRET_TOOL_ARGS, SECRET_RESPONSE, 'SECRET_']) {
        expect(raw).not.toContain(secret);
        expect(stdout).not.toContain(secret);
      }
      expect(raw).not.toContain('project-alpha/');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);
});

describe('pi_workload_taxonomy.mjs', () => {
  it('classifies task families, carries follow-ups and leaks no content', () => {
    const dir = sessionFixture();
    try {
      const outPath = join(dir, 'taxonomy.json');
      const stdout = execFileSync(process.execPath, [TAXONOMY, '--dir', dir, '--out', outPath], {
        encoding: 'utf8',
      });
      const raw = readFileSync(outPath, 'utf8');
      const out = JSON.parse(raw);

      expect(out.schemaVersion).toBe('pi-taxonomy-v1');
      expect(out.totals.sessionFiles).toBe(1);
      expect(out.totals.activeUserMessages).toBe(2);
      // 'continue' is a control follow-up, not a new task
      expect(out.totals.activeControlMessages).toBe(1);

      const bug = out.families.find((f: any) => f.name === 'bug_diagnosis');
      expect(bug).toBeDefined();
      expect(bug.userMessages).toBe(1);
      // first assistant (toolUse) + assistant after 'continue'
      expect(bug.assistantTurns).toBe(2);
      expect(bug.reportedCost).toBeCloseTo(0.03, 10);
      expect(bug.toolCallTotal).toBe(2);
      expect(bug.toolErrors).toBe(1);
      expect(bug.models).toEqual({ 'alpha/model-a': 1, 'beta/model-b': 1 });
      expect(Object.keys(bug.toolCalls)).toEqual(['bash', '(malformed)']);

      // The final substantive user message starts a different family (architecture),
      // and the bug family must not include it.
      const arch = out.families.find((f: any) => f.name === 'architecture_design');
      expect(arch).toBeDefined();
      expect(arch.userMessages).toBe(1);
      expect(arch.assistantTurns).toBe(0);

      for (const secret of [SECRET_PROMPT, SECRET_TOOL_ARGS, SECRET_RESPONSE, 'SECRET_']) {
        expect(raw).not.toContain(secret);
        expect(stdout).not.toContain(secret);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);
});
