/**
 * Deterministic gateway response verification (V4 Phase 2c).
 *
 * Turns a completed gateway response into explicit verification evidence using
 * ONLY deterministic, checkable contracts:
 * 1. finish_reason === 'length'  -> truncated response -> failure
 * 2. tool_calls present          -> every tool name must be a requested tool and
 *                                     every arguments payload must be valid JSON
 * 3. response_format JSON / JSON-looking content -> must parse as JSON
 *
 * A plain natural-language answer with finish_reason === 'stop' has no
 * deterministic correctness check, so `verifyGatewayResponse` returns `null`
 * (no verification evidence) rather than pretending it was verified. That keeps
 * HTTP success, usability and verified correctness distinct.
 *
 * The verifier never stores response content: provenance is only a contract id.
 */

import type { AttemptVerification } from '../learning/episodeStore';
import type { Verifier, VerifierResult } from './verifierRegistry';

export const GATEWAY_CONTRACT_VERIFIER_ID = 'gateway-contract-verifier';
export const GATEWAY_CONTRACT_VERIFIER_VERSION = '1';
export const GATEWAY_CONTRACT_VERIFIER_RELIABILITY = 0.9;

/**
 * Maximum number of characters assembled from a stream for deterministic
 * verification. Beyond this the stream keeps flowing to the client untouched,
 * but verification is skipped and recorded as explicitly `unverified` (never a
 * false success and never a failure of the provider response).
 */
export const MAX_GATEWAY_VERIFICATION_CHARS = 1_000_000;

/**
 * Explicit "unverified because…" verification result. Used when a stream exceeds
 * the verification buffer limit: the provider response is still delivered,
 * but no correctness claim is made.
 */
export function unverifiedGatewayVerification(reason: string): AttemptVerification {
  return {
    outcome: 'unverified',
    verifierId: GATEWAY_CONTRACT_VERIFIER_ID,
    verifierVersion: GATEWAY_CONTRACT_VERIFIER_VERSION,
    verifierKind: 'schema',
    evidenceType: 'schema',
    verifierReliability: GATEWAY_CONTRACT_VERIFIER_RELIABILITY,
    evidenceStatus: 'observed',
    evidenceProvenance: `gateway://contract/skipped:${reason}`,
    evidenceReferences: [`skipped:${reason}`],
  };
}

export type GatewayContractName = 'tool_call' | 'finish_reason' | 'json';

export interface GatewayVerificationInput {
  content: string;
  toolCalls?: any[];
  finishReason?: string;
  /** tool/function names offered in the request */
  requestedToolNames?: string[];
  /** OpenAI-style response_format if the caller requested one */
  responseFormat?: { type?: string; [k: string]: unknown } | null;
  /**
   * Scheme used in evidenceProvenance (default 'gateway'). The Pi history
   * adapter uses 'pi-session' so provenance never mislabels its origin.
   */
  provenancePrefix?: string;
}

export interface GatewayVerificationOutcome {
  verified: boolean;
  score: number;
  contract: GatewayContractName;
  failureReason?: string;
}

function toolNameOf(tc: any): string {
  return String(tc?.function?.name ?? tc?.name ?? '').trim();
}

function toolArgsOf(tc: any): unknown {
  const args = tc?.function?.arguments ?? tc?.arguments;
  return args;
}

/**
 * Evaluate the deterministic contracts. Returns null when no deterministic
 * contract applies (i.e. plain text with a normal finish).
 */
export function evaluateGatewayContracts(input: GatewayVerificationInput): GatewayVerificationOutcome | null {
  const finish = String(input.finishReason ?? '').trim().toLowerCase();

  // 1. Truncation is a deterministic contract failure.
  if (finish === 'length' || finish === 'max_tokens') {
    return { verified: false, score: 0.2, contract: 'finish_reason', failureReason: `finish_reason=${finish}` };
  }

  // 2. Tool calls: names must be offered, arguments must be valid JSON.
  const toolCalls = Array.isArray(input.toolCalls) ? input.toolCalls : [];
  if (toolCalls.length > 0) {
    const offered = new Set((input.requestedToolNames ?? []).map((n) => String(n).trim()));
    for (const tc of toolCalls) {
      const name = toolNameOf(tc);
      if (!name) {
        return { verified: false, score: 0.1, contract: 'tool_call', failureReason: 'tool_call missing name' };
      }
      if (offered.size > 0 && !offered.has(name)) {
        return { verified: false, score: 0.1, contract: 'tool_call', failureReason: `unknown tool ${name}` };
      }
      const args = toolArgsOf(tc);
      if (typeof args === 'string') {
        try {
          JSON.parse(args);
        } catch {
          return {
            verified: false,
            score: 0.1,
            contract: 'tool_call',
            failureReason: `tool ${name} arguments not valid JSON`,
          };
        }
      } else if (args != null && typeof args !== 'object') {
        return {
          verified: false,
          score: 0.1,
          contract: 'tool_call',
          failureReason: `tool ${name} arguments not an object`,
        };
      }
    }
    return { verified: true, score: 1, contract: 'tool_call' };
  }

  // 3. JSON contract: requested response_format or JSON-looking content.
  const formatType = String(input.responseFormat?.type ?? '').toLowerCase();
  const content = typeof input.content === 'string' ? input.content.trim() : '';
  const wantsJson = formatType === 'json_object' || formatType === 'json_schema';
  const looksJson = content.startsWith('{') || content.startsWith('[');
  if (wantsJson || looksJson) {
    try {
      JSON.parse(content);
      return { verified: true, score: 1, contract: 'json' };
    } catch {
      return { verified: false, score: 0.1, contract: 'json', failureReason: 'response is not valid JSON' };
    }
  }

  // No deterministic contract applies to plain free-form text.
  return null;
}

/**
 * Gateway contract verifier as a VerifierRegistry-compatible object.
 */
export const gatewayContractVerifier: Verifier<GatewayVerificationInput> = {
  id: GATEWAY_CONTRACT_VERIFIER_ID,
  version: GATEWAY_CONTRACT_VERIFIER_VERSION,
  kind: 'schema',
  reliabilityPrior: GATEWAY_CONTRACT_VERIFIER_RELIABILITY,
  verify(input: GatewayVerificationInput): VerifierResult {
    const outcome = evaluateGatewayContracts(input);
    if (!outcome) {
      return { verified: false, confidence: 0, error: 'no deterministic contract applies' };
    }
    return {
      verified: outcome.verified,
      score: outcome.score,
      confidence: GATEWAY_CONTRACT_VERIFIER_RELIABILITY,
      evidence: outcome.failureReason ? `${outcome.contract}: ${outcome.failureReason}` : outcome.contract,
    };
  },
};

/**
 * Produce an AttemptVerification for the memory record / ledger, or null when
 * no deterministic contract applies.
 */
export function verifyGatewayResponse(input: GatewayVerificationInput): AttemptVerification | null {
  const outcome = evaluateGatewayContracts(input);
  if (!outcome) return null;
  return {
    outcome: outcome.verified ? 'success' : 'failure',
    verifierId: GATEWAY_CONTRACT_VERIFIER_ID,
    verifierVersion: GATEWAY_CONTRACT_VERIFIER_VERSION,
    verifierKind: 'schema',
    evidenceType: 'schema',
    verifierScore: outcome.score,
    verifierReliability: GATEWAY_CONTRACT_VERIFIER_RELIABILITY,
    evidenceStatus: 'validated',
    evidenceProvenance: `${input.provenancePrefix ?? 'gateway'}://contract/${outcome.contract}`,
    evidenceReferences: [
      `contract:${outcome.contract}`,
      ...(outcome.failureReason ? [`failure:${outcome.failureReason}`] : []),
    ],
  };
}

/** Extract tool/function names from OpenAI-style `tools` definitions. */
export function extractRequestedToolNames(tools: any[] | undefined): string[] {
  if (!Array.isArray(tools)) return [];
  const names: string[] = [];
  for (const t of tools) {
    const name = t?.function?.name ?? t?.name;
    if (typeof name === 'string' && name.trim()) names.push(name.trim());
  }
  return names;
}
