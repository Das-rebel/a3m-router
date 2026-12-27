/**
 * Behaviour-preserving replacement of the multimodal regex.
 *
 * The historical regex
 *   /image|video|audio|generate.*picture|generate.*image|transcribe|voice/i
 * triggered a CodeQL polynomial-regex (ReDoS) finding because of
 * `generate.*picture` on user-controlled prompts. isMultimodalPrompt() must
 * return the same boolean for every input class.
 */

import { describe, expect, it } from 'vitest';
import { isMultimodalPrompt } from '../../src/routing/advancedRouter';

const ORIGINAL =
  /image|video|audio|generate.*picture|generate.*image|transcribe|voice/i;

const SAMPLES = [
  '',
  'hello world',
  'fix this typescript bug',
  'Generate an image of a cat',
  'generate a picture',
  'GENERATE A PICTURE',
  'generateimage',
  'generatepicture',
  'picture of generate',
  'draw a picture',
  'create a photo of generate then picture',
  'generate\npicture',
  'generate something\nthen picture',
  'audio transcript',
  'transcribe this audio',
  'voice message',
  'video processing',
  'generate ' + 'generate '.repeat(200) + 'picture',
  'generate '.repeat(500) + 'no match',
  'PICTURE generate',
  'generate a PICTURE please',
];

describe('isMultimodalPrompt (CodeQL ReDoS fix, behaviour preserved)', () => {
  it('matches the historical regex for all sample inputs', () => {
    for (const s of SAMPLES) {
      expect(isMultimodalPrompt(s), `input: ${JSON.stringify(s.slice(0, 40))}`).toBe(
        ORIGINAL.test(s)
      );
    }
  });

  it('does not treat "picture" alone as multimodal (same as the historical regex)', () => {
    expect(isMultimodalPrompt('draw a picture')).toBe(false);
    expect(isMultimodalPrompt('generate a picture')).toBe(true);
  });

  it('handles adversarial repeated "generate" input quickly (linear, no backtracking)', () => {
    const adversarial = 'generate '.repeat(50_000) + 'x';
    const start = Date.now();
    expect(isMultimodalPrompt(adversarial)).toBe(false);
    expect(Date.now() - start).toBeLessThan(1000);
  });
});
