/**
 * Task outcome contract (V4 PR 3).
 */

import { describe, expect, it } from 'vitest';
import {
  CODING_WORKLOAD_CONTRACT,
  CODING_WORKLOAD_CRITERIA,
  STRUCTURED_TOOL_WORKLOAD_CONTRACT,
  STRUCTURED_TOOL_WORKLOAD_CRITERIA,
  WORKLOAD_CONTRACT_SCHEMA_VERSION,
  WORKLOAD_PROFILE_VERSION,
  WORKLOAD_PROFILES,
  defaultContractForProfile,
  describeTaskOutcomeContract,
  evaluateWorkloadContract,
  validateTaskOutcomeContract,
  validateWorkloadVerification,
  type TaskOutcomeContract,
  type WorkloadCriterionResult,
} from '../../src/evaluation/workloadContract';

const TS = '2026-12-29T00:00:00.000Z';

function allPassed(contract: TaskOutcomeContract): WorkloadCriterionResult[] {
  return contract.criteria.map((c) => ({ criterionId: c.id, passed: true }));
}

describe('workload contract profiles', () => {
  it('declares the two profiles and a profile version', () => {
    expect(WORKLOAD_PROFILES).toEqual(['coding', 'structured_tool']);
    expect(WORKLOAD_PROFILE_VERSION).toBe('workload-profile-v1');
    expect(WORKLOAD_CONTRACT_SCHEMA_VERSION).toBe('workload-contract-v1');
  });

  it('coding profile requires build, tests, acceptance and no regression', () => {
    expect(CODING_WORKLOAD_CRITERIA.map((c) => c.id)).toEqual([
      'build_succeeds',
      'tests_pass',
      'independent_acceptance',
      'no_regression',
    ]);
    expect(CODING_WORKLOAD_CRITERIA.every((c) => c.required)).toBe(true);
    expect(CODING_WORKLOAD_CONTRACT.verifiedProperty).toBe('build_and_tests_pass');
    expect(CODING_WORKLOAD_CONTRACT.allowLlmJudge).toBe(false);
  });

  it('structured tool profile requires selection, schema, execution and postconditions', () => {
    expect(STRUCTURED_TOOL_WORKLOAD_CRITERIA.map((c) => c.id)).toEqual([
      'tool_selection',
      'arguments_schema_valid',
      'tool_execution_succeeded',
      'postconditions_met',
    ]);
    expect(STRUCTURED_TOOL_WORKLOAD_CRITERIA.every((c) => c.required)).toBe(true);
    expect(STRUCTURED_TOOL_WORKLOAD_CONTRACT.verifiedProperty).toBe(
      'tool_call_schema_and_postconditions'
    );
    expect(STRUCTURED_TOOL_WORKLOAD_CONTRACT.allowLlmJudge).toBe(false);
  });

  it('returns an independent copy from defaultContractForProfile', () => {
    const a = defaultContractForProfile('coding');
    const b = defaultContractForProfile('coding');
    expect(a).toEqual(b);
    a.criteria[0].description = 'changed';
    expect(b.criteria[0].description).not.toBe('changed');
    expect(CODING_WORKLOAD_CONTRACT.criteria[0].description).not.toBe('changed');
  });

  it('validates the built-in contracts', () => {
    expect(validateTaskOutcomeContract(CODING_WORKLOAD_CONTRACT)).toEqual([]);
    expect(validateTaskOutcomeContract(STRUCTURED_TOOL_WORKLOAD_CONTRACT)).toEqual([]);
  });

  it('rejects malformed contracts', () => {
    expect(validateTaskOutcomeContract(null)).toEqual(['<not an object>']);
    const bad = {
      ...CODING_WORKLOAD_CONTRACT,
      contractId: '',
      verifier: { ...CODING_WORKLOAD_CONTRACT.verifier, id: '' },
      criteria: [],
      allowLlmJudge: 'yes',
    };
    const errors = validateTaskOutcomeContract(bad);
    expect(errors).toContain('contractId');
    expect(errors).toContain('verifier.id');
    expect(errors).toContain('criteria');
    expect(errors).toContain('allowLlmJudge');
  });

  it('rejects a contract with duplicate criterion ids or no required criteria', () => {
    const dup = {
      ...CODING_WORKLOAD_CONTRACT,
      criteria: [
        { id: 'a', description: 'a', kind: 'build', required: true },
        { id: 'a', description: 'dup', kind: 'test', required: true },
      ],
    };
    expect(validateTaskOutcomeContract(dup).join(' ')).toContain('duplicate');

    const noRequired = {
      ...CODING_WORKLOAD_CONTRACT,
      criteria: [{ id: 'a', description: 'a', kind: 'build', required: false }],
    };
    expect(validateTaskOutcomeContract(noRequired).join(' ')).toContain('at least one required');
  });

  it('describes what is actually verified', () => {
    const text = describeTaskOutcomeContract(CODING_WORKLOAD_CONTRACT);
    expect(text).toContain(CODING_WORKLOAD_CONTRACT.verifiedProperty);
    expect(text).toContain(CODING_WORKLOAD_CONTRACT.verifier.id);
    expect(text).toContain('build_succeeds');
    expect(text).toContain('LLM judge: not allowed');
  });
});

describe('evaluateWorkloadContract', () => {
  it('returns success only when every required criterion passed', () => {
    const v = evaluateWorkloadContract(CODING_WORKLOAD_CONTRACT, allPassed(CODING_WORKLOAD_CONTRACT), {
      timestamp: TS,
    });
    expect(v.outcome).toBe('success');
    expect(v.verifierId).toBe(CODING_WORKLOAD_CONTRACT.verifier.id);
    expect(v.verifierVersion).toBe(CODING_WORKLOAD_CONTRACT.verifier.version);
    expect(v.verifiedProperty).toBe(CODING_WORKLOAD_CONTRACT.verifiedProperty);
  });

  it('returns failure when any required criterion failed', () => {
    const results = allPassed(CODING_WORKLOAD_CONTRACT);
    results[1].passed = false; // tests_pass
    const v = evaluateWorkloadContract(CODING_WORKLOAD_CONTRACT, results, { timestamp: TS });
    expect(v.outcome).toBe('failure');
  });

  it('returns unverified, never success or failure, when required criteria are not evaluated', () => {
    const results: WorkloadCriterionResult[] = [
      { criterionId: 'build_succeeds', passed: true },
      { criterionId: 'tests_pass', passed: null },
    ];
    const v = evaluateWorkloadContract(CODING_WORKLOAD_CONTRACT, results, { timestamp: TS });
    expect(v.outcome).toBe('unverified');
  });

  it('returns unverified when nothing was evaluated', () => {
    const v = evaluateWorkloadContract(CODING_WORKLOAD_CONTRACT, [], { timestamp: TS });
    expect(v.outcome).toBe('unverified');
    expect(v.criteria).toEqual([]);
  });

  it('does not let optional criteria decide the outcome', () => {
    const contract: TaskOutcomeContract = {
      ...CODING_WORKLOAD_CONTRACT,
      criteria: [
        { id: 'required_one', description: 'r', kind: 'build', required: true },
        { id: 'optional_one', description: 'o', kind: 'test', required: false },
      ],
    };
    const v = evaluateWorkloadContract(
      contract,
      [
        { criterionId: 'required_one', passed: true },
        { criterionId: 'optional_one', passed: false },
      ],
      { timestamp: TS }
    );
    expect(v.outcome).toBe('success');
  });

  it('rejects a criterion that the contract does not declare', () => {
    expect(() =>
      evaluateWorkloadContract(
        CODING_WORKLOAD_CONTRACT,
        [{ criterionId: 'not-a-criterion', passed: true }],
        { timestamp: TS }
      )
    ).toThrow(/Unknown criterion/);
  });

  it('rejects duplicate criterion results', () => {
    expect(() =>
      evaluateWorkloadContract(
        CODING_WORKLOAD_CONTRACT,
        [
          { criterionId: 'build_succeeds', passed: true },
          { criterionId: 'build_succeeds', passed: true },
        ],
        { timestamp: TS }
      )
    ).toThrow(/Duplicate criterion result/);
  });

  it('rejects an LLM judge unless the contract allows it', () => {
    expect(() =>
      evaluateWorkloadContract(CODING_WORKLOAD_CONTRACT, allPassed(CODING_WORKLOAD_CONTRACT), {
        timestamp: TS,
        llmJudgeUsed: true,
      })
    ).toThrow(/does not allow an LLM judge/);
  });

  it('allows an LLM judge only in a contract that opts in', () => {
    const contract: TaskOutcomeContract = { ...CODING_WORKLOAD_CONTRACT, allowLlmJudge: true };
    const v = evaluateWorkloadContract(contract, allPassed(contract), {
      timestamp: TS,
      llmJudgeUsed: true,
    });
    expect(v.llmJudgeUsed).toBe(true);
    expect(v.outcome).toBe('success');
  });

  it('rejects an invalid contract before evaluating', () => {
    expect(() =>
      evaluateWorkloadContract({ ...CODING_WORKLOAD_CONTRACT, criteria: [] }, [], { timestamp: TS })
    ).toThrow(/Invalid task outcome contract/);
  });
});

describe('validateWorkloadVerification', () => {
  const contract = CODING_WORKLOAD_CONTRACT;
  const valid = evaluateWorkloadContract(contract, allPassed(contract), { timestamp: TS });

  it('accepts a correctly derived verification', () => {
    expect(validateWorkloadVerification(contract, valid)).toEqual([]);
  });

  it('rejects a verification for a different contract or property', () => {
    const bad = { ...valid, contractId: 'other/contract', verifiedProperty: 'other_property' };
    const errors = validateWorkloadVerification(contract, bad);
    expect(errors).toContain('contractId (mismatch)');
    expect(errors).toContain('verifiedProperty (mismatch)');
  });

  it('rejects a verification by a different verifier version', () => {
    const bad = { ...valid, verifierId: 'someone-else', verifierVersion: '2' };
    const errors = validateWorkloadVerification(contract, bad);
    expect(errors).toContain('verifierId (mismatch)');
    expect(errors).toContain('verifierVersion (mismatch)');
  });

  it('rejects a recorded outcome that the criteria do not prove', () => {
    const bad = {
      ...valid,
      criteria: valid.criteria.map((c) =>
        c.criterionId === 'tests_pass' ? { ...c, passed: false } : c
      ),
      // still says success
    };
    const errors = validateWorkloadVerification(contract, bad);
    expect(errors.join(' ')).toContain("recorded 'success'");
    expect(errors.join(' ')).toContain("criteria give 'failure'");
  });

  it('rejects an undeclared criterion and duplicate criteria', () => {
    const bad = {
      ...valid,
      criteria: [
        ...valid.criteria,
        { criterionId: 'not-declared', passed: true },
        { criterionId: 'build_succeeds', passed: true },
      ],
    };
    const errors = validateWorkloadVerification(contract, bad);
    expect(errors.join(' ')).toContain('not declared by the contract');
    expect(errors.join(' ')).toContain('duplicate');
  });

  it('rejects a bad timestamp and a forbidden LLM judge', () => {
    const bad = { ...valid, timestamp: 'yesterday', llmJudgeUsed: true };
    const errors = validateWorkloadVerification(contract, bad);
    expect(errors).toContain('timestamp');
    expect(errors).toContain('llmJudgeUsed (contract forbids an LLM judge)');
  });

  it('rejects a non-object verification', () => {
    expect(validateWorkloadVerification(contract, null)).toEqual(['<not an object>']);
  });
});
