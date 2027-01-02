# ADR-014: Isolated and reproducible verifier execution

Status: Accepted
Date: 2026-12-31
Edges: refines ADR-009, refines ADR-015, informs ADR-001

## Context

ADR-009 requires that a workload outcome be established by an independent verifier. ADR-015
requires that the verifier's measurement reliability be a real, scoped quantity rather than an
assumption.

Both rest on a premise that the current implementation does not honour: **that the verifier runs
with less authority than the thing it verifies.**

`src/evaluation/codingVerifier.ts` already implements a substantial set of controls:

- a locked verifier manifest is required;
- approved commands are executed as argument arrays, never through a shell;
- base and result commit identity are checked;
- execution happens in an isolated Git worktree;
- provider API keys and receipt secrets are excluded from the verifier command environment;
- commands have timeouts;
- test artifacts are hashed;
- the receipt is signed in the parent process, outside the command's process.

These are good controls. But a Git worktree is a *version-control* isolation mechanism, not an
*operating-system* security boundary. The command still runs as the invoking OS user. The
environment allowlist deliberately preserves `HOME`, `USER` and `PATH`, and dependency directories
may be symlinked into the worktree. A repository-controlled build or test script can therefore:

- read any file the invoking user can read;
- reach the network, and exfiltrate what it read;
- consume unbounded memory, disk or processes;
- read secrets exposed through mounted or linked directories.

For a trusted local development repository that is a nuisance. For a service that evaluates
arbitrary customer or open-source repositories it is a remote-code-execution and data-exfiltration
surface, and it would invalidate the trust boundary ADR-009 claims.

## Decision

**Verifier execution for untrusted or third-party code happens inside a disposable, resource-limited
sandbox. The signing key never enters the sandbox.**

### 1. Two execution profiles, and an explicit trust declaration

| Profile | Trust assumption | Isolation |
|---|---|---|
| `trusted_local` | The repository is the operator's own; scripts are reviewed | Git worktree, environment allowlist, timeouts (current behaviour) |
| `sandboxed` | The repository is customer-supplied or third-party | Disposable container or micro-VM |

The manifest declares which profile applies, and **the declaration is mandatory**: there is no
default. A verifier policy cannot be created, locked or executed without an explicit
`isolation.profile`, and the profile is bound into the locked policy digest, so a locked policy
cannot be silently downgraded. `a3m-router workload policy lock` refuses to lock a manifest
that does not declare one, and requires `--trust-profile trusted_local|sandboxed` when the
manifest file itself does not carry the declaration. Choosing `trusted_local` is therefore
always an explicit, logged operator action.

### 2. The sandbox boundary

A `sandboxed` verifier execution MUST provide:

- **No network access by default.** Egress is denied unless the manifest requests it explicitly,
  and any request for egress names the allowed destinations.
- **No secrets mounted.** No provider API keys, no receipt secret, no cloud credentials, no SSH
  agent, no credential helpers, no tokens from the ambient environment.
- **A restricted filesystem.** The repository is the only writable source; it is read-only where
  practical. The host home directory, the A3M installation and the receipt directory are not
  visible inside the sandbox.
- **Restricted identity.** A dedicated unprivileged user; no privilege escalation, no setuid.
- **Resource limits.** CPU, memory, disk, process count and wall-clock are all bounded, and the
  bounds are declared in the manifest.
- **Minimal artifacts out.** Only the declared artifacts are copied back, and they are hashed.

### 3. The signer stays outside the worker boundary

The HMAC signing key is loaded only in the parent process, after the sandbox has exited and
returned its artifacts. The sandbox never holds the key and never signs anything itself.

### 4. Execution is reproducible

The verifier records: the manifest digest, the repository commit, the sandbox image and its
digest, the resource limits applied, the commands executed with their exit codes and durations,
and the hashes of all returned artifacts. The same manifest and commit produce the same receipt
inputs, so a receipt can be re-verified later without re-running the code.

### 5. Isolation is enforced by a pluggable backend

The sandbox is an interface, not a hard dependency on one runtime. A container backend and a
micro-VM backend both satisfy it, and the backend used is recorded in the receipt. The selection of
a backend for a given platform is an operational choice; the *requirements* above are not
optional.

## Implementation status (2026-12-31)

The interface, the manifest declaration and the container backend are implemented. The
micro-VM backend and the resource-limit enforcement inside the container are not.

| Element | Status | Where |
|---|---|---|
| `VerifierSandboxBackend` interface | Implemented | `src/evaluation/verifierSandbox.ts` |
| Container backend (docker / podman) | Implemented | `createContainerSandboxBackend()` |
| Fail-closed `sandboxed` profile | Implemented | `runSandboxedCommand()` throws `SandboxUnavailableError` when no backend is available |
| Manifest isolation declaration (mandatory, no default), bound into the locked digest | Implemented | `src/evaluation/verifierPolicy.ts` |
| CLI refuses to lock a policy without an explicit trust profile | Implemented | `src/cli.ts` |
| Receipt records the backend, image, digest and limits | Implemented | `src/evaluation/verifierReceipt.ts`, `src/evaluation/codingVerifier.ts` |
| Operator override forcing sandboxing | Implemented | `A3M_VERIFIER_REQUIRE_SANDBOX=1` |
| Micro-VM backend | Not implemented | — |
| Container backend verified end-to-end against real Docker | Implemented (integration test, skipped when no backend) | `tests/evaluation/verifierSandbox.test.ts` |
| Container-level disk quota and read-only source mount | Not implemented | the worktree is currently mounted read-write |
| Network allowlist enforcement for `network: 'allowlist'` | Not implemented | only `network: 'none'` is enforced today |

## Consequences

- A3M can accept untrusted repositories without giving candidate-controlled code the authority of
  the invoking user.
- A receipt now proves more than it did: it proves the verifier ran inside a declared, bounded,
  recorded isolation boundary, not merely inside a Git worktree.
- The `trusted_local` profile remains available for the operator's own repository, where the
  overhead of a sandbox would cost developer time without adding a real boundary.
- Some legitimate verifiers need network access (dependency installation). The manifest can request
  it explicitly; the default stays denied.

## Non-goals

- Replacing the deterministic verifier with a learned or LLM judge.
- Guaranteeing that a passing test suite proves the task is correct. That is a measurement
  reliability question, governed by ADR-015, not a sandboxing question.
- Building a general-purpose container runtime. A3M implements the interface and one or two
  backends.
- Sandboxing the gateway itself. This record governs *verifier execution*, which is the component
  that runs third-party code.

## Evidence artifact

- `src/evaluation/codingVerifier.ts` — the current controls, and the manifest field that declares
  the execution profile.
- `src/evaluation/verifierReceipt.ts` — the receipt fields that record the sandbox image digest,
  resource limits and artifact hashes.
- `src/evaluation/workloadContract.ts` — the manifest schema carrying the trust declaration.
