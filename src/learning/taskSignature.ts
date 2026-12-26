/**
 * Privacy-safe task signature (V4 Phase 2/3 seed).
 *
 * Represents WHAT kind of task a request is (multidimensional) without storing
 * the prompt itself. The fingerprint is a SHA-256 digest of the request text
 * so exact-match retrieval is possible later without retaining content.
 */

import { createHash } from 'node:crypto';
import { deriveTaskContext, estimateTokens, type RiskClass } from '../intelligence/taskContext';

export const TASK_SIGNATURE_SCHEMA_VERSION = 'task-signature-v1';

export interface TaskSignature {
  schemaVersion: typeof TASK_SIGNATURE_SCHEMA_VERSION;
  featureSchemaVersion: string;
  /** Multi-label niche weights derived locally (never the prompt). */
  taskNiche: Record<string, number>;
  complexity: number;
  reasoningDepth: number;
  riskClass: RiskClass;
  contextSizeTokens: number;
  modality: 'text';
  outputContract: string;
  toolsRequired: string[];
  executionMode: 'stream' | 'non_stream';
  /** SHA-256 of the request text; one-way, no raw content retained. */
  taskFingerprint: string;
  promptChars: number;
}

export interface TaskSignatureInput {
  prompt: string;
  streaming?: boolean;
  hasTools?: boolean;
  toolNames?: string[];
  featureSchemaVersion?: string;
}

export function fingerprintText(text: string): string {
  return createHash('sha256').update(text ?? '', 'utf8').digest('hex');
}

export function deriveTaskSignature(input: TaskSignatureInput): TaskSignature {
  const prompt = typeof input.prompt === 'string' ? input.prompt : '';
  const ctx = deriveTaskContext({
    messageText: prompt,
    streaming: input.streaming === true,
    hasTools: input.hasTools === true,
    toolNames: input.toolNames,
  });
  const toolsRequired = [...(ctx.toolRequirements ?? [])];
  for (const name of input.toolNames ?? []) {
    if (typeof name === 'string' && name.trim() && !toolsRequired.includes(name)) {
      toolsRequired.push(name);
    }
  }
  return {
    schemaVersion: TASK_SIGNATURE_SCHEMA_VERSION,
    featureSchemaVersion: input.featureSchemaVersion ?? TASK_SIGNATURE_SCHEMA_VERSION,
    taskNiche: { ...ctx.nicheWeights },
    complexity: ctx.complexity,
    reasoningDepth: ctx.reasoningDepth,
    riskClass: ctx.riskClass,
    contextSizeTokens: ctx.contextSizeTokens ?? estimateTokens(prompt),
    modality: 'text',
    outputContract: input.hasTools || toolsRequired.length > 0 ? 'tool_call_or_text' : 'text',
    toolsRequired,
    executionMode: input.streaming ? 'stream' : 'non_stream',
    taskFingerprint: fingerprintText(prompt),
    promptChars: prompt.length,
  };
}
