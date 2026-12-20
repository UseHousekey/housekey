/** Parses JSONC: JSON with line and block comments and trailing commas; string contents stay as they are. */
export function parseJsonc(text: string): unknown {
  let out = '';
  // Where in `out` the last comma outside a string is, while only whitespace and comments follow it.
  let pendingComma = -1;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
      pendingComma = -1;
    } else if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end === -1) throw new SyntaxError('unterminated /* comment');
      i = end + 1;
      out += ' ';
    } else if (ch === ',') {
      pendingComma = out.length;
      out += ch;
    } else if ((ch === '}' || ch === ']') && pendingComma !== -1) {
      out = out.slice(0, pendingComma) + out.slice(pendingComma + 1) + ch;
      pendingComma = -1;
    } else {
      out += ch;
      if (!/\s/.test(ch)) pendingComma = -1;
    }
  }
  return JSON.parse(out);
}
