/**
 * A3M Router - Request Payload Validation
 *
 * OpenAI-compatible payload validation applied at the router layer before a
 * request is dispatched to a handler. Invalid payloads are rejected with
 * HTTP 400 and an OpenAI-style error body.
 *
 * Exports validateChatRequest / validateCompletionRequest; each returns a
 * human-readable error message, or null when the payload is valid.
 */

const VALID_ROLES = ['system', 'user', 'assistant', 'tool'];

/** Inclusive numeric option ranges (OpenAI API semantics). */
const NUMERIC_RANGES: Record<string, { min: number; max: number }> = {
  temperature: { min: 0, max: 2 },
  top_p: { min: 0, max: 1 },
  frequency_penalty: { min: -2, max: 2 },
  presence_penalty: { min: -2, max: 2 },
};

function validateNumericOptions(body: Record<string, any>): string | null {
  for (const [field, range] of Object.entries(NUMERIC_RANGES)) {
    const value = body[field];
    if (value === undefined) continue;
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return `${field} must be a finite number.`;
    }
    if (value < range.min || value > range.max) {
      return `${field} must be between ${range.min} and ${range.max}.`;
    }
  }

  const maxTokens = body.max_tokens;
  if (maxTokens !== undefined) {
    if (typeof maxTokens !== 'number' || !Number.isFinite(maxTokens) || maxTokens <= 0 || !Number.isInteger(maxTokens)) {
      return 'max_tokens must be a positive integer.';
    }
  }

  if (body.stream !== undefined && typeof body.stream !== 'boolean') {
    return 'stream must be a boolean.';
  }

  return null;
}

/**
 * Validate a POST /v1/chat/completions payload. Returns an error message
 * or null when valid.
 */
export function validateChatRequest(body: unknown): string | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return 'Request body must be a JSON object.';
  }
  const req = body as Record<string, any>;

  if (!Array.isArray(req.messages) || req.messages.length === 0) {
    return 'messages must be a non-empty array.';
  }
  for (let i = 0; i < req.messages.length; i++) {
    const msg = req.messages[i];
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      return `messages[${i}] must be an object.`;
    }
    if (!VALID_ROLES.includes(msg.role)) {
      return `messages[${i}].role must be one of: system, user, assistant, tool.`;
    }
    if (typeof msg.content !== 'string') {
      return `messages[${i}].content must be a string.`;
    }
  }

  return validateNumericOptions(req);
}

/**
 * Validate a POST /v1/completions payload. Returns an error message
 * or null when valid.
 */
export function validateCompletionRequest(body: unknown): string | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return 'Request body must be a JSON object.';
  }
  const req = body as Record<string, any>;

  const prompt = req.prompt;
  if (typeof prompt !== 'string' || prompt.length === 0) {
    const isStringArray =
      Array.isArray(prompt) && prompt.length > 0 && prompt.every((p: any) => typeof p === 'string');
    if (!isStringArray) {
      return 'prompt must be a non-empty string or a non-empty array of strings.';
    }
  }

  return validateNumericOptions(req);
}
