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

/** Coarse intent label derived locally from the request text. */
export type TaskIntent =
  | 'code'
  | 'debug'
  | 'explain'
  | 'summarize'
  | 'translate'
  | 'creative'
  | 'extract'
  | 'classify'
  | 'reason'
  | 'conversation'
  | 'unknown';

export const TASK_INTENTS: readonly TaskIntent[] = [
  'code',
  'debug',
  'explain',
  'summarize',
  'translate',
  'creative',
  'extract',
  'classify',
  'reason',
  'conversation',
  'unknown',
];

/** Dominant script/language bucket. A hint only, never proof. */
export type TaskLanguage = 'en' | 'hi' | 'zh' | 'ja' | 'ko' | 'ar' | 'mixed' | 'unknown';

export const TASK_LANGUAGES: readonly TaskLanguage[] = [
  'en',
  'hi',
  'zh',
  'ja',
  'ko',
  'ar',
  'mixed',
  'unknown',
];

export interface TaskSignature {
  schemaVersion: typeof TASK_SIGNATURE_SCHEMA_VERSION;
  featureSchemaVersion: string;
  /** Coarse intent (code/debug/explain/...); optional for pre-Phase-3 records. */
  intent?: TaskIntent;
  /** Dominant language/script bucket; optional for pre-Phase-3 records. */
  language?: TaskLanguage;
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

const INTENT_RULES: Array<[TaskIntent, RegExp]> = [
  ['debug', /\b(debug|fix|error|exception|traceback|stack trace|failing|fails|bug|broken|regression)\b/i],
  ['code', /\b(code|function|class|implement|refactor|typescript|javascript|python|sql|regex|compile|unit test|snippet|api)\b/i],
  ['summarize', /\b(summarize|summary|tl;?dr|condense|key points|brief)\b/i],
  ['translate', /\b(translate|translation|in french|in spanish|in hindi|in german|to english)\b/i],
  ['extract', /\b(extract|parse|pull out|list all|find all|convert to json|to csv|schema)\b/i],
  ['classify', /\b(classify|categorize|categorise|label|sentiment|is this (a|an)|detect)\b/i],
  ['creative', /\b(write a (poem|story|tweet|email|essay|song)|draft|brainstorm|slogan|tagline|creative|imagine)\b/i],
  ['reason', /\b(prove|derive|why|compare|trade-?offs?|analy[sz]e|reason|calculate|solve|math|step by step)\b/i],
  ['explain', /\b(explain|what is|how does|difference between|walk me through|describe|meaning of)\b/i],
  ['conversation', /\b(hi|hello|hey|thanks|thank you|good morning|good evening)\b/i],
];

/** Deterministic, ordered intent classification. Unknown when nothing matches. */
export function detectTaskIntent(prompt: string): TaskIntent {
  const text = typeof prompt === 'string' ? prompt : '';
  if (!text.trim()) return 'unknown';
  for (const [intent, re] of INTENT_RULES) {
    if (re.test(text)) return intent;
  }
  return 'unknown';
}

/** Deterministic script-based language bucket (not a full language detector). */
export function detectTaskLanguage(prompt: string): TaskLanguage {
  const text = typeof prompt === 'string' ? prompt : '';
  if (!text.trim()) return 'unknown';
  const hasLatin = /[A-Za-z]/.test(text);
  const hasDevanagari = /[\u0900-\u097F]/.test(text);
  const hasCjk = /[\u4E00-\u9FFF]/.test(text);
  const hasKana = /[\u3040-\u30FF]/.test(text);
  const hasHangul = /[\uAC00-\uD7AF]/.test(text);
  const hasArabic = /[\u0600-\u06FF]/.test(text);
  if (hasKana) return 'ja';
  if (hasHangul) return 'ko';
  if (hasCjk) return 'zh';
  if (hasArabic) return 'ar';
  if (hasDevanagari) return hasLatin ? 'mixed' : 'hi';
  if (hasLatin) return 'en';
  return 'unknown';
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
    intent: detectTaskIntent(prompt),
    language: detectTaskLanguage(prompt),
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
