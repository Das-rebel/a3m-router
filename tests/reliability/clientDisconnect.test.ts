/**
 * Stage B: explicit streaming/request terminal states.
 *
 * A client disconnect must be classifiable by type, not by matching
 * human-readable message text, so the proxy can stop upstream spend
 * deterministically.
 */

import { describe, it, expect } from 'vitest';
import {
  ClientDisconnectedError,
  isClientDisconnectError,
  upstreamAbortRegistry,
  fetchWithGuards,
} from '../../src/server/router';

describe('client disconnect classification', () => {
  it('recognises the typed error', () => {
    expect(isClientDisconnectError(new ClientDisconnectedError())).toBe(true);
    expect(new ClientDisconnectedError().code).toBe('CLIENT_DISCONNECTED');
  });

  it('still recognises legacy message-only errors', () => {
    expect(isClientDisconnectError(new Error('Client disconnected midway'))).toBe(true);
  });

  it('does not classify unrelated failures', () => {
    expect(isClientDisconnectError(new Error('ECONNREFUSED'))).toBe(false);
    expect(isClientDisconnectError(new Error('upstream timeout'))).toBe(false);
    expect(isClientDisconnectError(undefined)).toBe(false);
    expect(isClientDisconnectError(null)).toBe(false);
    expect(isClientDisconnectError('Client disconnected')).toBe(false);
  });

  it('fetchWithGuards throws the typed error once the client is gone', async () => {
    const state = { disconnected: true, controllers: new Set<AbortController>() };
    await expect(
      upstreamAbortRegistry.run(state, () => fetchWithGuards('http://127.0.0.1:1/x', {}))
    ).rejects.toBeInstanceOf(ClientDisconnectedError);
  });
});
