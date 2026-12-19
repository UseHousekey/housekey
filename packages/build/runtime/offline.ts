// Served as /_hk/offline.js for /_hk/offline.html. Picks the locale boot.js stored, else English.
import { catalogs, DEFAULT_LOCALE, type MessageKey } from '@housekey/core/i18n';

let locale = DEFAULT_LOCALE;
try {
  const stored = localStorage.getItem('hk.locale');
  if (stored && Object.hasOwn(catalogs, stored)) locale = stored;
} catch {
  // Storage unavailable: keep English.
}
const t = (key: MessageKey) => catalogs[locale]?.[key] ?? catalogs[DEFAULT_LOCALE]![key]!;

document.documentElement.lang = locale;
document.title = t('offline.title');
for (const el of document.querySelectorAll<HTMLElement>('[data-i18n]')) el.textContent = t(el.dataset.i18n as MessageKey);
document.getElementById('hk-retry')?.addEventListener('click', () => location.reload());
