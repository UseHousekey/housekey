import { en, type MessageKey } from './en.js';
import { nl } from './nl.js';

export type { MessageKey };

export const catalogs: Record<string, Partial<Record<MessageKey, string>>> = { en, nl };

export const DEFAULT_LOCALE = 'en';

export function resolveLocale(locale: string | undefined | null): string {
  return locale && Object.hasOwn(catalogs, locale) ? locale : DEFAULT_LOCALE;
}

export type Translate = (key: MessageKey, params?: Record<string, string>) => string;

/** Returns a translator for a locale; missing keys fall back to `en`. Output is plain text, escape it when rendering. */
export function translator(locale: string): Translate {
  const catalog = catalogs[resolveLocale(locale)]!;
  return (key, params) => {
    const template = catalog[key] ?? en[key];
    return params ? template.replace(/\{(\w+)\}/g, (m, name: string) => params[name] ?? m) : template;
  };
}
