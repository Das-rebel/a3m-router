/**
 * Isolated verifier execution (ADR-014).
 */

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SANDBOX_LIMITS,
  SandboxUnavailableError,
  createContainerSandboxBackend,
  normalizeSandboxLimits,
  resolveSandboxBackend,
  runSandboxedCommand,
} from '../../src/evaluation/verifierSandbox';
import {
  computeVerifierPolicyDigest,
  createVerifierPolicyManifest,
  lockVerifierPolicyManifest,
  validateVerifierPolicyManifest,
} from '../../src/evaluation/verifierPolicy';
import { resolveIsolationProfile } from '../../src/evaluation/codingVerifier';

describe('verifier sandbox limits', () => {
  it('defaults to no network and bounded resources', () => {
    const limits = normalizeSandboxLimits();
    expect(limits.network).toBe('none');
    expect(limits.allowedDestinations).toEqual([]);
    expect(limits.memoryMb).toBe(DEFAULT_SANDBOX_LIMITS.memoryMb);
    expect(limits.pids).toBeGreaterThan(0);
    expect(limits.wallClockMs).toBeGreaterThan(0);
  });

  it('rejects nonsensical limits rather than silently accepting them', () => {
    const limits = normalizeSandboxLimits({
      memoryMb: -1,
      cpus: 0,
      pids: Number.NaN,
      diskMb: 10,
    });
    expect(limits.memoryMb).toBe(DEFAULT_SANDBOX_LIMITS.memoryMb);
    expect(limits.cpus).toBe(DEFAULT_SANDBOX_LIMITS.cpus);
    expect(limits.pids).toBe(DEFAULT_SANDBOX_LIMITS.pids);
    expect(limits.diskMb).toBe(10);
  });

  it('keeps the allowlist only when the network policy is allowlist', () => {
    const denied = normalizeSandboxLimits({
      network: 'none',
      allowedDestinations: ['registry.npmjs.org'],
    });
    expect(denied.allowedDestinations).toEqual([]);

    const allowed = normalizeSandboxLimits({
      network: 'allowlist',
      allowedDestinations: ['registry.npmjs.org', ''],
    });
    expect(allowed.allowedDestinations).toEqual(['registry.npmjs.org']);
  });
});

describe('verifier sandbox backends', () => {
  it('fails closed when no container backend is available', () => {
    const failing = {
      id: 'none',
      image: 'x',
      imageDigest: null,
      available: () => false,
      run: () => ({ exitCode: 0, durationMs: 0, backend: 'none', image: 'x', imageDigest: null }),
    };
    expect(() =>
      runSandboxedCommand(
        { argv: ['true'], cwd: '/tmp', env: {}, timeoutMs: 1000, limits: normalizeSandboxLimits() },
        failing
      )
    ).toThrow(SandboxUnavailableError);
  });

  it('does not silently run unsandboxed when the backend is missing', () => {
    const failing = {
      id: 'none',
      image: 'x',
      imageDigest: null,
      available: () => false,
      run: () => ({ exitCode: 0, durationMs: 0, backend: 'none', image: 'x', imageDigest: null }),
    };
    let called = false;
    try {
      runSandboxedCommand(
        { argv: ['true'], cwd: '/tmp', env: {}, timeoutMs: 1000, limits: normalizeSandboxLimits() },
        failing
      );
    } catch {
      called = true;
    }
    expect(called).toBe(true);
  });

  it('exposes a container backend whose availability is reported honestly', () => {
    const backend = createContainerSandboxBackend('docker');
    expect(backend.id).toBe('docker');
    expect(typeof backend.available()).toBe('boolean');
  });

  it('resolves to null or a real backend, never a fake one', () => {
    const backend = resolveSandboxBackend();
    if (backend !== null) {
      expect(['docker', 'podman']).toContain(backend.id);
      expect(backend.available()).toBe(true);
    }
  });
});

describe('container sandbox (integration)', () => {
  const backend = createContainerSandboxBackend('docker');
  const available = backend.available();

  it.skipIf(!available)('runs a command inside the sandbox and returns its exit code', () => {
    const result = backend.run({
      argv: ['sh', '-c', 'echo sandbox-ok; exit 7'],
      cwd: process.cwd(),
      env: { A3M_TEST: '1' },
      timeoutMs: 180_000,
      limits: normalizeSandboxLimits(),
    });
    expect(result.exitCode).toBe(7);
    expect(result.backend).toBe('docker');
    expect(result.image).toBeTruthy();
  });

  it.skipIf(!available)('resolves the sandbox image digest', () => {
    expect(backend.imageDigest).toBeTruthy();
  });
});

describe('isolation profile declaration', () => {
  const baseInput = {
    policyId: 'p1',
    createdAt: '2026-12-31T00:00:00.000Z',
    verifier: { id: 'workload-coding-verifier', version: '1' },
    commands: {
      build: ['npm', 'run', 'build'],
      test: ['npm', 'test'],
      acceptance: ['npm', 'run', 'acceptance'],
      regression: ['npm', 'run', 'regression'],
    },
    acceptanceSuite: null,
    regressionSuite: null,
    requiredArtifacts: [],
    environment: {},
    dependencyLinks: [],
    isolation: { profile: 'trusted_local' as const },
  };

  it('requires an isolation profile in the manifest', () => {
    const manifest = createVerifierPolicyManifest(baseInput);
    const errors = validateVerifierPolicyManifest(manifest);
    expect(errors).not.toContain('isolation');
    expect(manifest.isolation.profile).toBe('trusted_local');
  });

  it('has no implicit default: a manifest without a trust profile is invalid', () => {
    // The trust declaration is mandatory, so an omitted profile cannot be
    // silently treated as trusted_local.
    const withoutProfile = { ...baseInput } as Omit<
      typeof baseInput,
      'isolation'
    >;
    const manifest = {
      ...createVerifierPolicyManifest({
        ...baseInput,
        isolation: { profile: 'trusted_local' },
      }),
      isolation: undefined as unknown as { profile: string },
    };
    expect(validateVerifierPolicyManifest(manifest)).toContain('isolation');
    expect(withoutProfile).toBeTruthy();
  });

  it('rejects an unknown isolation profile at creation time', () => {
    expect(() =>
      createVerifierPolicyManifest({
        ...baseInput,
        isolation: { profile: 'whatever' as never },
      })
    ).toThrow(/Unknown verifier isolation profile/);
  });

  it('rejects a manifest with no isolation profile at creation time', () => {
    expect(() =>
      createVerifierPolicyManifest({
        ...baseInput,
        isolation: undefined as never,
      })
    ).toThrow(/must declare its isolation profile/);
  });

  it('rejects invalid sandbox limits', () => {
    const manifest = createVerifierPolicyManifest({
      ...baseInput,
      isolation: { profile: 'sandboxed', limits: { memoryMb: -5 } },
    });
    expect(validateVerifierPolicyManifest(manifest)).toContain(
      'isolation.limits.memoryMb'
    );
  });

  it('binds the isolation profile into the locked digest', () => {
    const locked = lockVerifierPolicyManifest(
      createVerifierPolicyManifest({
        ...baseInput,
        isolation: { profile: 'sandboxed', image: 'node:22' },
      })
    );
    expect(locked.isolation.profile).toBe('sandboxed');
    expect(locked.digest).toMatch(/^[0-9a-f]{64}$/);
    // Changing the profile changes the digest, so a locked policy cannot
    // silently downgrade its isolation.
    const downgraded = {
      ...locked,
      isolation: { profile: 'trusted_local' as const },
    };
    expect(computeVerifierPolicyDigest(downgraded)).not.toBe(locked.digest);
  });

  it('honours the operator sandbox override', () => {
    const previous = process.env.A3M_VERIFIER_REQUIRE_SANDBOX;
    process.env.A3M_VERIFIER_REQUIRE_SANDBOX = '1';
    try {
      expect(resolveIsolationProfile({ isolation: { profile: 'trusted_local' } })).toBe(
        'sandboxed'
      );
    } finally {
      if (previous === undefined) delete process.env.A3M_VERIFIER_REQUIRE_SANDBOX;
      else process.env.A3M_VERIFIER_REQUIRE_SANDBOX = previous;
    }
  });
});
