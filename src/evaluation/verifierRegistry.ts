/**
 * Verifier registry with explicit contracts.
 *
 * Every verifier declares its identity, version, kind and reliability. A model
 * evaluator is a LOW-CONFIDENCE source and must not be the sole verifier for a
 * candidate produced by the same model.
 */

export type VerifierKind =
  | 'deterministic' // unit tests / code execution
  | 'schema' // schema validation
  | 'exact' // exact or tolerance check
  | 'tool' // external tool observation
  | 'validator' // task-specific validator
  | 'human'
  | 'model';

export interface VerifierResult {
  verified: boolean;
  score?: number;
  confidence: number;
  evidence?: string;
  error?: string;
}

export interface Verifier<I = unknown> {
  id: string;
  version: string;
  kind: VerifierKind;
  /** Prior reliability in [0,1], used until observations exist. */
  reliabilityPrior: number;
  verify(input: I): VerifierResult | Promise<VerifierResult>;
}

/** Higher runs first. Model evaluators go last and are never sufficient alone. */
const KIND_PRIORITY: Record<VerifierKind, number> = {
  deterministic: 0,
  schema: 1,
  exact: 2,
  tool: 3,
  validator: 4,
  human: 5,
  model: 6,
};

interface ReliabilityState {
  alpha: number;
  beta: number;
}

export class VerifierRegistry {
  private verifiers = new Map<string, Verifier<unknown>>();
  private reliability = new Map<string, ReliabilityState>();

  register<I>(v: Verifier<I>): void {
    this.verifiers.set(`${v.id}@${v.version}`, v as Verifier<unknown>);
    if (!this.reliability.has(v.id)) this.reliability.set(v.id, { alpha: v.reliabilityPrior * 2, beta: (1 - v.reliabilityPrior) * 2 });
  }

  list(): Array<{ id: string; version: string; kind: VerifierKind }> {
    return [...this.verifiers.values()].map((v) => ({ id: v.id, version: v.version, kind: v.kind }));
  }

  /** Estimated reliability: prior smoothed by agreement observations. */
  reliabilityOf(id: string): number {
    const s = this.reliability.get(id);
    if (!s) return 0.5;
    return s.alpha / (s.alpha + s.beta);
  }

  /** Record whether this verifier agreed with independent ground truth. */
  observeAgreement(id: string, agreed: boolean): void {
    const s = this.reliability.get(id) ?? { alpha: 1, beta: 1 };
    if (agreed) s.alpha += 1;
    else s.beta += 1;
    this.reliability.set(id, s);
  }

  async run<I>(id: string, input: I): Promise<VerifierResult> {
    const v = this.verifiers.get(`${id}@${this.findVersion(id)}`);
    if (!v) return { verified: false, confidence: 0, error: `unknown verifier ${id}` };
    try {
      return await v.verify(input);
    } catch (e) {
      return { verified: false, confidence: 0, error: e instanceof Error ? e.message : String(e) };
    }
  }

  private findVersion(id: string): string {
    for (const key of this.verifiers.keys()) if (key.startsWith(`${id}@`)) return key.slice(id.length + 1);
    return '';
  }

  /**
   * Run the most trustworthy verifier first; stop at the first verified result.
   * Model verifiers are only used when no stronger source exists.
   */
  async runBest<I>(input: I, opts: { allowModelVerifier?: boolean } = {}): Promise<VerifierResult & { verifierId?: string }> {
    const ordered = [...this.verifiers.values()]
      .filter((v) => v.kind !== 'model' || opts.allowModelVerifier === true)
      .sort((a, b) => KIND_PRIORITY[a.kind] - KIND_PRIORITY[b.kind] || (a.id < b.id ? -1 : 1));
    for (const v of ordered) {
      const r = await this.run(v.id, input);
      if (r.verified) return { ...r, verifierId: v.id };
    }
    return { verified: false, confidence: 0, error: 'no verifier could confirm', verifierId: ordered[0]?.id };
  }

  /**
   * Guard: a model-based verifier may not be the sole judge of its own output.
   * Returns false when the verifier is a model and its id matches the candidate.
   */
  isIndependent(verifierId: string, candidateModelId: string): boolean {
    const v = this.verifiers.get(`${verifierId}@${this.findVersion(verifierId)}`);
    if (!v) return true;
    if (v.kind !== 'model') return true;
    return v.id !== candidateModelId;
  }
}

/**
 * Adapt the registry to the harness's injected verify contract.
 *
 * Kept in this module so the harness does not have to know about verifier
 * identity or reliability. The returned function is pure with respect to the
 * registry except that it reads reliability.
 */
export function harnessVerifier<I>(
  registry: VerifierRegistry,
  opts: { extract: (input: I) => unknown; allowModelVerifier?: boolean }
): (input: I) => Promise<{ verified: boolean; score?: number; verifierId: string; confidence: number }> {
  return async (input: I) => {
    const r = await registry.runBest(opts.extract(input), { allowModelVerifier: opts.allowModelVerifier });
    return {
      verified: r.verified,
      score: r.score,
      verifierId: r.verifierId ?? 'none',
      confidence: (r.confidence ?? 0) * (r.verifierId ? registry.reliabilityOf(r.verifierId) : 0),
    };
  };
}
