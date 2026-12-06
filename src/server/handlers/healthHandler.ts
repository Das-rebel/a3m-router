/**
 * A3M Router - Health Handler
 *
 * Handles GET /health
 */

import * as http from 'http';
import { RouteContext } from '../router';
import { getAvailableProviders } from '../../providers/providerConfig';
import { costTracker } from '../state';

/**
 * Read the package version at runtime instead of hardcoding it.
 * Falls back to 'unknown' when package.json is not reachable (e.g. bundled
 * deployments) — never throws into the health handler.
 */
function readVersion(): string {
  try {
    const fs = require('fs');
    const path = require('path');
    const pkgPath = path.resolve(__dirname, '..', '..', '..', 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
    return typeof pkg.version === 'string' ? pkg.version : 'unknown';
  } catch {
    return 'unknown';
  }
}

function jsonResponse(res: http.ServerResponse, statusCode: number, body: object): void {
  res.writeHead(statusCode, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
  res.end(JSON.stringify(body));
}

export async function handleHealth(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  _ctx: RouteContext
): Promise<void> {
  const available = getAvailableProviders();
  const providerStatus: Record<string, object> = {};
  let healthyCount = 0;

  for (const [id, provider] of Object.entries(available)) {
    const hasKey = !!provider.apiKey;
    const isAvailable = provider.type !== 'api' || hasKey;
    providerStatus[id] = {
      name: provider.name || id,
      type: provider.type,
      models: provider.models?.length || 0,
      available: isAvailable,
    };
    if (isAvailable) healthyCount++;
  }

  const costSummary = costTracker.getSummary();

  jsonResponse(res, 200, {
    status: 'ok',
    version: readVersion(),
    providers: {
      total: Object.keys(available).length,
      healthy: healthyCount,
      details: providerStatus,
    },
    cost: {
      total: costSummary.total_cost,
      requests: costSummary.request_count,
    },
    uptime: process.uptime(),
  });
}

export default handleHealth;
