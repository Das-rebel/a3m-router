#!/usr/bin/env node
"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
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
const fs = __importStar(require("fs"));
const path = __importStar(require("path"));
const bootstrap_1 = require("./server/bootstrap");
function readVersion() {
    try {
        const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
        return typeof pkg.version === 'string' ? pkg.version : 'unknown';
    }
    catch {
        return 'unknown';
    }
}
function printHelp() {
    console.log(`
  A3M Router — adaptive multi-model LLM routing gateway (v${readVersion()})

  Usage:
    a3m-router serve [--port N] [--host H]   Start the OpenAI-compatible proxy server
    a3m-router --help                        Show this help
    a3m-router --version                     Show version

  Serve options:
    --port N      Listen port (default: A3M_PORT, then PORT, then 8787)
    --host H      Bind host (default: A3M_HOST, then 127.0.0.1)

  Environment:
    A3M_PORT               Listen port (canonical; PORT is honored as a fallback)
    A3M_HOST               Bind host (default 127.0.0.1)
    A3M_API_KEY            Required when binding to a non-loopback host
    A3M_DEV_MODE           Set to 1 to allow unauthenticated non-loopback binds (dev only)
`);
}
/** Parse --port / --host in both "--flag value" and "--flag=value" forms. */
function parseServeFlags(args) {
    const flags = {};
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        let value;
        let name;
        if (arg.startsWith('--')) {
            const eq = arg.indexOf('=');
            if (eq !== -1) {
                name = arg.slice(2, eq);
                value = arg.slice(eq + 1);
            }
            else if (i + 1 < args.length && !args[i + 1].startsWith('--')) {
                name = arg.slice(2);
                value = args[++i];
            }
            else {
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
        }
        else if (name === 'host') {
            if (!value) {
                console.error('a3m-router: --host requires a value (e.g. --host 127.0.0.1)');
                process.exit(1);
            }
            flags.host = value;
        }
        else if (name) {
            console.error(`a3m-router: unknown flag --${name} (run with --help)`);
            process.exit(1);
        }
    }
    return flags;
}
function main() {
    const args = process.argv.slice(2);
    const command = args[0];
    if (command === 'serve') {
        try {
            (0, bootstrap_1.startServer)(parseServeFlags(args.slice(1)));
        }
        catch (err) {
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
        if (command === undefined)
            process.exit(1);
        return;
    }
    console.error(`a3m-router: unknown command "${command}"`);
    printHelp();
    process.exit(1);
}
main();
//# sourceMappingURL=cli.js.map