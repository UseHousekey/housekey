import { describe, expect, it } from 'vitest';
import { parseJsonc } from '../src/jsonc';

describe('parseJsonc', () => {
  it('drops comments and trailing commas, also with a comment after the comma', () => {
    expect(parseJsonc('{\n  // line\n  "a": [1, 2, /* block */],\n  "b": { "c": true, // last\n  },\n}')).toEqual({ a: [1, 2], b: { c: true } });
  });

  it('leaves strings alone, including commas, slashes and escaped quotes', () => {
    expect(parseJsonc('{ "pattern": "a, }", "url": "https://x/*y*/", "q": "say \\"hi\\", ]" }')).toEqual({ pattern: 'a, }', url: 'https://x/*y*/', q: 'say "hi", ]' });
  });

  it('stops on an unterminated block comment and on a comma that is not trailing', () => {
    expect(() => parseJsonc('{ "a": 1 /* open')).toThrow('unterminated /* comment');
    expect(() => parseJsonc('{ "a": 1,, }')).toThrow(SyntaxError);
  });
});
