/**
 * Tests for eval/run_llmrouterbench_eval.js.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { TaskSignature } from '../../src/learning/taskSignature';

const CLI = join(process.cwd(), 'eval', 'run_llmrouterbench_eval.js');
const hasDist = existsSync(join(process.cwd(), 'dist', 'benchmark', 'llmRouterBenchAdapter.js'));

function mkSig(family: number, variant: number): TaskSignature {
  return {
    schemaVersion: 'task-signature-v1',
    featureSchemaVersion: 'task-signature-v1',
    intent: family === 0 ? 'code' : 'explain',
    language: family === 0 ? 'en' : 'hi',
    taskNiche: { [family === 0 ? 'coding' : 'reasoning']: 1 },
    complexity: family === 0 ? 0.2 : 0.85,
    reasoningDepth: 0.3,
    riskClass: family === 0 ? 'low' : 'high',
    contextSizeTokens:
      family === 0 ? 300 + variant * 100 : 40000 + variant * 100,
    modality: 'text',
    outputContract: family === 0 ? 'text' : 'tool_call_or_text',
    toolsRequired: [`${family === 0 ? 'code' : 'reason'}-tool-${variant}`],
    executionMode: family === 0 ? 'non_stream' : 'stream',
    taskFingerprint: `${family}`.repeat(31) + `${variant}`.padStart(2, '0'),
    promptChars: 100,
  };
}

function makeFixture(dir: string): { outcomes: string; tasks: string } {
  const rows: string[] = [];
  const tasks: string[] = [];
  for (let i = 0; i < 12; i++) {
    const family = i < 6 ? 0 : 1;
    const variant = i % 3;
    tasks.push(
      JSON.stringify({
        schemaVersion: 'llmrouterbench-task-v1',
        dataset: 'aime',
        split: 'hybrid',
        taskIndex: i,
        taskSignature: mkSig(family, variant),
      })
    );
    for (const model of ['model-a', 'model-b']) {
      const score = model === 'model-a' ? (family === 0 ? 1 : 0) : family === 1 ? 1 : 0;
      rows.push(
        JSON.stringify({
          schemaVersion: 'llmrouterbench-outcome-v1',
          dataset: 'aime',
          split: 'hybrid',
          model,
          taskIndex: i,
          score,
          costUsd: model === 'model-a' ? 0.01 : 0.02,
          hasPrediction: true,
        })
      );
    }
  }
  const outcomes = join(dir, 'outcomes.jsonl');
  const tasksPath = join(dir, 'tasks.jsonl');
  writeFileSync(outcomes, rows.join('\n') + '\n');
  writeFileSync(tasksPath, tasks.join('\n') + '\n');
  return { outcomes, tasks: tasksPath };
}

describe('eval:llmrouterbench CLI', () => {
  it('runs the slice summary and tournament and writes JSON output', () => {
    if (!hasDist) return;
    const dir = mkdtempSync(join(tmpdir(), 'llmrb-cli-'));
    try {
      const { outcomes, tasks } = makeFixture(dir);
      const outPath = join(dir, 'result.json');
      const stdout = execFileSync(
        process.execPath,
        [
          CLI,
          '--outcomes',
          outcomes,
          '--tasks',
          tasks,
          '--dataset',
          'aime',
          '--split',
          'hybrid',
          '--repeats',
          '1',
          '--out',
          outPath,
        ],
        { encoding: 'utf8' }
      );
      expect(stdout).toMatch(/LLMRouterBench slice aime\/hybrid/);
      expect(stdout).toMatch(/A3M model tournament/);
      expect(stdout).toMatch(/activation allowed: false/);

      const result = JSON.parse(readFileSync(outPath, 'utf8'));
      expect(result.schemaVersion).toBe('llmrouterbench-eval-result-v1');
      expect(result.dataset).toBe('aime');
      expect(result.split).toBe('hybrid');
      expect(result.summary.taskCount).toBe(12);
      expect(result.summary.completeModels).toEqual(['model-a', 'model-b']);
      expect(result.tournament.observations.totalRuns).toBe(12 * 2 * 1);
      expect(result.tournament.gates.activationAllowed).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);

  it('exits 2 on missing arguments or unknown slice', () => {
    if (!hasDist) return;
    const missing = spawnSync(process.execPath, [CLI], { encoding: 'utf8' });
    expect(missing.status).toBe(2);
    expect(missing.stderr).toMatch(/Missing required --outcomes/);

    const dir = mkdtempSync(join(tmpdir(), 'llmrb-cli-'));
    try {
      const { outcomes, tasks } = makeFixture(dir);
      const empty = spawnSync(
        process.execPath,
        [CLI, '--outcomes', outcomes, '--tasks', tasks, '--dataset', 'nope', '--split', 'hybrid'],
        { encoding: 'utf8' }
      );
      expect(empty.status).toBe(2);
      expect(empty.stderr).toMatch(/No data for slice nope\/hybrid/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);
});
