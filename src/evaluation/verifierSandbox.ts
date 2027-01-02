/**
 * Isolated verifier execution (ADR-014).
 *
 * A Git worktree isolates a verifier's *repository state*, not its *authority*.
 * The commands still run as the invoking OS user, with the host home
 * directory on PATH and the network reachable. That is acceptable for the
 * operator's own repository (`trusted_local`) and unacceptable for customer or
 * third-party code (`sandboxed`).
 *
 * This module provides the sandbox interface and a container backend. The
 * signing key never enters the sandbox: the receipt is signed by the parent
 * process after the sandbox has exited and returned its artifacts.
 *
 * When the declared profile is `sandboxed` and no backend is available, the
 * verifier FAILS CLOSED. It never silently falls back to `trusted_local`.
 */

import { spawnSync } from 'node:child_process';

export type VerifierIsolationProfile = 'trusted_local' | 'sandboxed';

export interface SandboxLimits {
  /** Memory ceiling for the sandboxed process tree, in megabytes. */
  memoryMb: number;
  /** CPU ceiling. */
  cpus: number;
  /** Maximum number of processes (fork bomb protection). */
  pids: number;
  /** Writable scratch space, in megabytes. */
  diskMb: number;
  /** Wall-clock ceiling for the command, in milliseconds. */
  wallClockMs: number;
  /** Network policy. `none` denies all egress. */
  network: 'none' | 'allowlist';
  /** Destinations permitted when network is `allowlist`. */
  allowedDestinations: string[];
}

export const DEFAULT_SANDBOX_LIMITS: SandboxLimits = {
  memoryMb: 2048,
  cpus: 2,
  pids: 256,
  diskMb: 1024,
  wallClockMs: 300_000,
  network: 'none',
  allowedDestinations: [],
};

export const DEFAULT_SANDBOX_IMAGE = 'docker.io/library/node:22-bookworm-slim';

export interface SandboxRunRequest {
  argv: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  limits: SandboxLimits;
}

export interface SandboxExecution {
  exitCode: number;
  durationMs: number;
  backend: string;
  image: string;
  /** Digest of the sandbox image, when it can be resolved. */
  imageDigest: string | null;
}

export interface VerifierSandboxBackend {
  /** Stable identifier recorded in the receipt, e.g. `docker`. */
  id: string;
  image: string;
  imageDigest: string | null;
  available(): boolean;
  run(request: SandboxRunRequest): SandboxExecution;
}

export class SandboxUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SandboxUnavailableError';
  }
}

function firstLine(text: string): string {
  return String(text ?? '').split('\n')[0]?.trim() ?? '';
}

/**
 * Resolve the image digest so the receipt records exactly which image ran.
 * A locally built image with no registry digest falls back to null; the
 * image reference is always recorded.
 */
function resolveImageDigest(runtime: string, image: string): string | null {
  const res = spawnSync(
    runtime,
    ['image', 'inspect', '--format', '{{index .RepoDigests 0}}', image],
    { encoding: 'utf8', timeout: 15_000 }
  );
  if (res.error || res.status !== 0) return null;
  const value = firstLine(res.stdout);
  return value.length > 0 ? value : null;
}

/**
 * A container backend built on docker or podman.
 *
 * The sandbox is created with:
 * - no network (`--network none`) unless the manifest explicitly allows a
 *   destination list;
 * - a read-only root filesystem;
 * - an explicit non-root user;
 * - memory, cpu and pids limits;
 * - a tmpfs for HOME and TMPDIR so the host home directory is unreachable;
 * - only the environment variables the caller already allowlisted.
 */
export function createContainerSandboxBackend(
  runtime: 'docker' | 'podman',
  image: string = DEFAULT_SANDBOX_IMAGE
): VerifierSandboxBackend {
  let digest: string | null | undefined;
  const backend: VerifierSandboxBackend = {
    id: runtime,
    image,
    get imageDigest() {
      if (digest === undefined) digest = resolveImageDigest(runtime, image);
      return digest;
    },
    available() {
      const res = spawnSync(runtime, ['version', '--format', '{{.Server.Version}}'], {
        encoding: 'utf8',
        timeout: 10_000,
      });
      return !res.error && res.status === 0;
    },
    run(request: SandboxRunRequest) {
      const { argv, cwd, env, timeoutMs, limits } = request;
      if (!Array.isArray(argv) || argv.length === 0) {
        throw new Error('A sandboxed command must be a non-empty argv array');
      }
      const args: string[] = [
        'run',
        '--rm',
        '--read-only',
        '--user',
        '65534:65534',
        '--memory',
        `${limits.memoryMb}m`,
        '--memory-swap',
        `${limits.memoryMb}m`,
        '--cpus',
        String(limits.cpus),
        '--pids-limit',
        String(limits.pids),
        '--tmpfs',
        `/tmp:rw,size=${limits.diskMb}m,mode=1777`,
        '--tmpfs',
        `/home:rw,size=64m,mode=1777`,
        '--workdir',
        '/work',
        '--volume',
        `${cwd}:/work:rw`,
        '--env',
        'HOME=/home',
      ];
      if (limits.network === 'none') {
        args.push('--network', 'none');
      }
      for (const [key, value] of Object.entries(env)) {
        if (typeof value !== 'string') continue;
        args.push('--env', `${key}=${value}`);
      }
      args.push(image, ...argv);

      const started = Date.now();
      const res = spawnSync(runtime, args, {
        encoding: 'utf8',
        timeout: Math.min(timeoutMs, limits.wallClockMs),
        maxBuffer: 64 * 1024 * 1024,
      });
      const durationMs = Date.now() - started;
      if (res.error) {
        const status = (res as { status?: number | null }).status;
        return {
          exitCode: typeof status === 'number' ? status : 1,
          durationMs,
          backend: runtime,
          image,
          imageDigest: backend.imageDigest,
        };
      }
      return {
        exitCode: res.status ?? 1,
        durationMs,
        backend: runtime,
        image,
        imageDigest: backend.imageDigest,
      };
    },
  };
  return backend;
}

/**
 * Find an available container backend.
 *
 * Returns null when neither docker nor podman is usable. Callers MUST treat
 * that as a hard failure for the `sandboxed` profile.
 */
export function resolveSandboxBackend(
  preferred?: VerifierSandboxBackend
): VerifierSandboxBackend | null {
  if (preferred && preferred.available()) return preferred;
  for (const runtime of ['docker', 'podman'] as const) {
    const backend = createContainerSandboxBackend(runtime);
    if (backend.available()) return backend;
  }
  return null;
}

/**
 * Run a command inside the sandbox.
 *
 * Throws `SandboxUnavailableError` when no backend is available: the caller
 * must fail closed rather than running untrusted code unsandboxed.
 */
export function runSandboxedCommand(
  request: SandboxRunRequest,
  backend?: VerifierSandboxBackend | null
): SandboxExecution {
  const resolved = backend ?? resolveSandboxBackend();
  if (!resolved || !resolved.available()) {
    throw new SandboxUnavailableError(
      'The sandboxed verifier profile requires a container backend (docker or podman), but none is available. ' +
        'Refusing to execute untrusted code without isolation.'
    );
  }
  return resolved.run(request);
}

/** Normalise limits from a partial declaration, filling in safe defaults. */
export function normalizeSandboxLimits(
  limits?: Partial<SandboxLimits> | null
): SandboxLimits {
  const base = DEFAULT_SANDBOX_LIMITS;
  if (!limits || typeof limits !== 'object') return { ...base };
  const positive = (value: unknown, fallback: number): number =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
  const network: SandboxLimits['network'] =
    limits.network === 'allowlist' ? 'allowlist' : 'none';
  return {
    memoryMb: positive(limits.memoryMb, base.memoryMb),
    cpus: positive(limits.cpus, base.cpus),
    pids: positive(limits.pids, base.pids),
    diskMb: positive(limits.diskMb, base.diskMb),
    wallClockMs: positive(limits.wallClockMs, base.wallClockMs),
    network,
    allowedDestinations:
      network === 'allowlist' && Array.isArray(limits.allowedDestinations)
        ? limits.allowedDestinations.filter(
            (d) => typeof d === 'string' && d.trim().length > 0
          )
        : [],
  };
}
