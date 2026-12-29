#!/usr/bin/env node
/**
 * A3M Router CLI.
 *
 * This file is the real source for the package.json "bin" entries and
 * `npm start` (compiled to dist/cli.js by `npm run build`).
 *
 * Commands:
 *   a3m serve [--port N] [--host H]   Start the OpenAI-compatible proxy server
 *   a3m --help                        Show this help
 *   a3m --version                     Show version
 *
 * The serve command honors A3M_PORT / A3M_HOST (with PORT as a legacy port
 * fallback); --port / --host flags take precedence over the environment.
 * All startup logic lives in src/server/bootstrap.ts — this file only parses
 * argv and delegates.
 */
import * as fs from 'fs';
import * as path from 'path';
import { startServer } from './server/bootstrap';
import {
  createMemoryStore,
  loadMemoryConfig,
} from './learning/durableMemory';
import {
  MODEL_VERSION_SOURCES,
  summarizeVersionProvenance,
  type VersionProvenanceCounts,
} from './identity/modelVersionProvenance';

interface ServeFlags {
  port?: number;
  host?: string;
}

function readVersion(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
    return typeof pkg.version === 'string' ? pkg.version : 'unknown';
  } catch {
    return 'unknown';
  }
}

function printHelp(): void {
  console.log(`
  A3M Router — adaptive multi-model LLM routing gateway (v${readVersion()})

  Usage:
    a3m-router serve [--port N] [--host H]   Start the OpenAI-compatible proxy server
    a3m-router memory inspect [--versions] [--dir PATH] [--json]
                                              Inspect the durable memory store
    a3m-router --help                        Show this help
    a3m-router --version                     Show version

  Serve options:
    --port N      Listen port (default: A3M_PORT, then PORT, then 8787)
    --host H      Bind host (default: A3M_HOST, then 127.0.0.1)

  Memory inspect options:
    --versions     Show how much evidence is backed by exact, configured,
                    mutable-alias or unknown model versions
    --dir PATH     Memory directory (default: A3M_MEMORY_DIR, then ~/.a3m-router/memory)
    --json          Machine-readable output

  Environment:
    A3M_PORT               Listen port (canonical; PORT is honored as a fallback)
    A3M_HOST               Bind host (default 127.0.0.1)
    A3M_API_KEY            Required when binding to a non-loopback host
    A3M_DEV_MODE           Set to 1 to allow unauthenticated non-loopback binds (dev only)
`);
}

/** Parse --port / --host in both "--flag value" and "--flag=value" forms. */
function parseServeFlags(args: string[]): ServeFlags {
  const flags: ServeFlags = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    let value: string | undefined;
    let name: string | undefined;
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        name = arg.slice(2, eq);
        value = arg.slice(eq + 1);
      } else if (i + 1 < args.length && !args[i + 1].startsWith('--')) {
        name = arg.slice(2);
        value = args[++i];
      } else {
        name = arg.slice(2);
      }
    }
    if (name === 'port') {
      const port = parseInt(value || '', 10);
      if (!Number.isInteger(port) || port <= 0 || port > 65535) {
        console.error(`a3m-router: --port must be an integer between 1 and 65535, got "${value}"`);
        process.exit(1);
      }
      flags.port = port;
    } else if (name === 'host') {
      if (!value) {
        console.error('a3m-router: --host requires a value (e.g. --host 127.0.0.1)');
        process.exit(1);
      }
      flags.host = value;
    } else if (name) {
      console.error(`a3m-router: unknown flag --${name} (run with --help)`);
      process.exit(1);
    }
  }
  return flags;
}

/**
 * `a3m-router memory inspect [--versions] [--dir PATH] [--json]`
 *
 * Read-only diagnostic over the durable memory store. Reports raw counts only;
 * version coverage is reported as a fraction of the records actually present.
 */
function runMemoryInspect(args: string[]): void {
  let dir: string | undefined;
  let json = false;
  let versions = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--json') json = true;
    else if (a === '--versions') versions = true;
    else if (a === '--dir') dir = args[++i];
    else if (a.startsWith('--dir=')) dir = a.slice('--dir='.length);
    else {
      console.error(`a3m-router: unknown flag ${a} for memory inspect`);
      process.exit(1);
    }
  }
  const env: NodeJS.ProcessEnv = dir ? { ...process.env, A3M_MEMORY_DIR: dir } : process.env;
  const config = loadMemoryConfig(env);
  const store = createMemoryStore({ dir: config.dir, prefer: config.prefer });
  try {
    const attempts = store.listAttempts();
    const counts: VersionProvenanceCounts = summarizeVersionProvenance(attempts);
    const payload = {
      schemaVersion: 'memory-inspect-v1',
      dir: config.dir,
      backend: store.kind,
      requestCount: store.countRequests(),
      attemptCount: attempts.length,
      versions: versions ? counts : undefined,
    };
    if (json) {
      console.log(JSON.stringify(payload, null, 2));
      return;
    }
    console.log(`A3M memory inspect`);
    console.log(`  dir:      ${config.dir}`);
    console.log(`  backend:  ${store.kind}`);
    console.log(`  requests: ${payload.requestCount}`);
    console.log(`  attempts: ${payload.attemptCount}`);
    if (versions) {
      const pct = (n: number) =>
        counts.total > 0 ? `${((n / counts.total) * 100).toFixed(1)}%` : 'n/a';
      console.log(`  model version provenance (${counts.total} attempt record(s)):`);
      for (const source of MODEL_VERSION_SOURCES) {
        console.log(`    ${source.padEnd(20)} ${String(counts[source]).padStart(6)}  (${pct(counts[source])})`);
      }
      console.log(
        `    concrete-version fraction: ${(counts.concreteVersionFraction * 100).toFixed(1)}%`
      );
      console.log(
        `    (concrete = exact_version + configured_version; unknown and mutable alias are NOT counted)`
      );
    }
  } finally {
    store.close();
  }
}

function main(): void {
  const args = process.argv.slice(2);
  const command = args[0];

  if (command === 'memory') {
    if (args[1] === 'inspect') {
      try {
        runMemoryInspect(args.slice(2));
      } catch (err: unknown) {
        console.error(`a3m-router: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
      }
      return;
    }
    console.error('a3m-router: unknown memory subcommand');
    process.exit(1);
  }

  if (command === 'serve') {
    try {
      startServer(parseServeFlags(args.slice(1)));
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`a3m-router: ${message}`);
      process.exit(1);
    }
    return;
  }

  if (command === '--version' || command === '-v' || command === 'version') {
    console.log(readVersion());
    return;
  }

  if (command === '--help' || command === '-h' || command === 'help' || command === undefined) {
    printHelp();
    if (command === undefined) process.exit(1);
    return;
  }

  console.error(`a3m-router: unknown command "${command}"`);
  printHelp();
  process.exit(1);
}

main();
