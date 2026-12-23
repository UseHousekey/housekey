// EXAMPLE app strings. The instance locale comes from me().locale; English is the fallback.
const en = {
  title: 'Notes',
  who: 'Signed in as {name}',
  viewAs: 'Read-only: {admin} is viewing these notes as {name}.',
  newNote: 'New note',
  add: 'Add note',
  edit: 'Edit',
  save: 'Save',
  cancel: 'Cancel',
  delete: 'Delete',
  deleteConfirm: 'Delete this note?',
  editLabel: 'Note',
  empty: 'No notes yet.',
  loading: 'Loading…',
  updated: 'Changed {date}',
  noAccess: 'You have no access to notes. Ask the admin for the notes permission.',
  readOnly: 'You can read your notes here; ask the admin if you want to write notes too.',
  pairHeading: 'Using this on your iPhone?',
  pairBody: 'Does Notes on your Home Screen ask for a pairing code? Show one here and type it in there.',
  pairButton: 'Show a pairing code',
  signOut: 'Sign out',
  shortcuts: 'Shortcuts',
  householdTile: 'Manage the household',
  'error.network': 'Cannot reach the server. Check your connection and try again.',
  'error.view_as_read_only': 'Not possible while the admin views the app as you.',
  'error.payload_too_large': 'This note is too long (at most 4 KB).',
  'error.forbidden': 'You are not allowed to do that.',
  'error.not_found': 'This note no longer exists.',
  'error.rate_limited': 'Too many attempts. Try again in {minutes} minutes.',
  'error.other': 'Something went wrong ({code}).',
} as const;

export type Key = keyof typeof en;

const nl: Record<Key, string> = {
  title: 'Notities',
  who: 'Aangemeld als {name}',
  viewAs: 'Alleen lezen: {admin} bekijkt deze notities als {name}.',
  newNote: 'Nieuwe notitie',
  add: 'Notitie toevoegen',
  edit: 'Wijzigen',
  save: 'Opslaan',
  cancel: 'Annuleren',
  delete: 'Verwijderen',
  deleteConfirm: 'Deze notitie verwijderen?',
  editLabel: 'Notitie',
  empty: 'Nog geen notities.',
  loading: 'Laden…',
  updated: 'Gewijzigd {date}',
  noAccess: 'Je hebt geen toegang tot notities. Vraag de beheerder om het recht voor notities.',
  readOnly: 'Je kunt hier je notities lezen; vraag de beheerder als je ook notities wilt schrijven.',
  pairHeading: 'Gebruik je dit op je iPhone?',
  pairBody: 'Vraagt Notities op je beginscherm om een koppelcode? Laat er hier een zien en typ hem daar in.',
  pairButton: 'Koppelcode tonen',
  signOut: 'Afmelden',
  shortcuts: 'Snelkoppelingen',
  householdTile: 'Huishouden beheren',
  'error.network': 'De server is niet bereikbaar. Controleer je verbinding en probeer het opnieuw.',
  'error.view_as_read_only': 'Niet mogelijk terwijl de beheerder de app als jou bekijkt.',
  'error.payload_too_large': 'Deze notitie is te lang (hoogstens 4 KB).',
  'error.forbidden': 'Dat mag je niet doen.',
  'error.not_found': 'Deze notitie bestaat niet meer.',
  'error.rate_limited': 'Te veel pogingen. Probeer het over {minutes} minuten opnieuw.',
  'error.other': 'Er ging iets mis ({code}).',
};

const catalogs: Record<string, Record<Key, string>> = { en, nl };
let current: Record<Key, string> = en;
let currentLocale = 'en';

export function setLocale(locale: string): void {
  currentLocale = Object.hasOwn(catalogs, locale) ? locale : 'en';
  current = catalogs[currentLocale]!;
  document.documentElement.lang = currentLocale;
}

export function t(key: Key, params: Record<string, string | number> = {}): string {
  return current[key].replace(/\{(\w+)\}/g, (m, name: string) => (name in params ? String(params[name]) : m));
}

export function formatDate(ms: number): string {
  return new Intl.DateTimeFormat(currentLocale, { dateStyle: 'medium', timeStyle: 'short' }).format(ms);
}
