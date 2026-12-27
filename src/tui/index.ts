#!/usr/bin/env node
/**
 * A3M Router TUI — Launch wrapper
 * 
 * Usage: npx a3m-router tui
 *        a3m-tui
 */

// Dynamic import for ESM/CJS compat. The path is kept in a variable so the
// type checker does not try to resolve the build output (dist/) statically.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const dashboardPath = '../dist/tui/dashboard.js';
import(dashboardPath).catch(() => {
  // Fallback: try to require ts-node for dev mode
  try {
    require('ts-node').register({ transpileOnly: true });
    require('./tui/dashboard');
  } catch {
    console.error('TUI requires build. Run: npm run build');
    console.error('   Then try: node dist/tui/dashboard.js');
    process.exit(1);
  }
});
