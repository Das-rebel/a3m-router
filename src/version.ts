/**
 * A3M Router - single runtime source of truth for the product version.
 *
 * package.json is the authority. The version is read from disk at runtime
 * (never imported at compile time: tsconfig has rootDir=src, so a compile-time
 * import of ../package.json would break the build and drift from the file).
 * Falls back to 'unknown' when package.json is not reachable (e.g. bundled
 * deployments) — never throws.
 */
import * as fs from 'fs';
import * as path from 'path';

function readVersion(): string {
  try {
    // dist/version.js -> repo root; src/version.ts under vitest -> repo root.
    const pkgPath = path.resolve(__dirname, '..', 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
    return typeof pkg.version === 'string' ? pkg.version : 'unknown';
  } catch {
    return 'unknown';
  }
}

export const VERSION: string = readVersion();
export default VERSION;
