const ENTITIES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
  '`': '&#96;',
};

/** Escapes text for HTML element content. */
export function escapeHtml(value: unknown): string {
  return String(value ?? '').replace(/[&<>"'`]/g, (ch) => ENTITIES[ch]!);
}

/**
 * Escapes text for a quoted, non-URL HTML attribute value. Escaping does not make a URL safe
 * (`javascript:` survives it): build URLs only from validated parts such as app ids.
 */
export function escapeAttr(value: unknown): string {
  return escapeHtml(value);
}

/** HTML that is already safe; produced by the `html` tag or `rawHtml`. */
export class SafeHtml {
  constructor(readonly value: string) {}
  toString(): string {
    return this.value;
  }
}

export function rawHtml(value: string): SafeHtml {
  return new SafeHtml(value);
}

type HtmlValue = SafeHtml | string | number | null | undefined | false | readonly HtmlValue[];

function render(value: HtmlValue): string {
  if (value === null || value === undefined || value === false) return '';
  if (value instanceof SafeHtml) return value.value;
  if (Array.isArray(value)) return value.map(render).join('');
  return escapeHtml(value);
}

/**
 * Template tag for server-rendered pages: every interpolated value goes through `escapeHtml`
 * unless it is already `SafeHtml`. Interpolations inside quoted attributes are safe for text
 * because quotes are escaped; URL attributes must only receive URLs built from validated parts.
 */
export function html(strings: TemplateStringsArray, ...values: HtmlValue[]): SafeHtml {
  let out = strings[0]!;
  for (let i = 0; i < values.length; i++) out += render(values[i]!) + strings[i + 1]!;
  return new SafeHtml(out);
}
