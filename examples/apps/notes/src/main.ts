// EXAMPLE app: lists, creates, edits and deletes the signed-in person's notes through the notes
// example module. One app serves the whole household and adapts to the person from me(), see
// https://github.com/UseHousekey/housekey/blob/main/docs/app-contract.md#one-app-for-everyone
// All person and module data is rendered with textContent, never as HTML.
import { api, can, HousekeyError, install, live, me, onAppChange, pairing, signOut, type Me } from '@housekey/client';
import { formatDate, setLocale, t, type Key } from './i18n';
import './style.css';

interface Note {
  id: string;
  body: string;
  createdAt: number;
  updatedAt: number;
}

const MAX_NOTE_LENGTH = 4096;
const KNOWN_ERRORS = new Set(['network', 'view_as_read_only', 'payload_too_large', 'forbidden', 'not_found']);
const main = document.getElementById('main')!;
const footer = document.getElementById('footer')!;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: { class?: string; text?: string } = {}, ...children: Node[]) {
  const node = document.createElement(tag);
  if (props.class) node.className = props.class;
  if (props.text !== undefined) node.textContent = props.text;
  node.append(...children);
  return node;
}

function button(text: string, onClick: () => void, className = 'secondary'): HTMLButtonElement {
  const b = el('button', { class: className, text });
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

function errorText(err: unknown): string {
  if (!(err instanceof HousekeyError)) return t('error.other', { code: 'error' });
  if (err.code === 'rate_limited') return t('error.rate_limited', { minutes: Math.max(1, Math.ceil((err.retryAfter ?? 60) / 60)) });
  return KNOWN_ERRORS.has(err.code) ? t(`error.${err.code}` as Key) : t('error.other', { code: err.code });
}

/** A place for one error message, cleared by the next action. */
function errorSlot() {
  const slot = el('p', { class: 'error' });
  slot.setAttribute('role', 'alert');
  slot.hidden = true;
  return {
    node: slot,
    show(err: unknown) {
      slot.textContent = errorText(err);
      slot.hidden = false;
    },
    clear() {
      slot.hidden = true;
    },
  };
}

async function run(target: HTMLButtonElement, errors: ReturnType<typeof errorSlot>, action: () => Promise<void>) {
  errors.clear();
  target.disabled = true;
  try {
    await action();
  } catch (err) {
    errors.show(err);
  } finally {
    target.disabled = false;
  }
}

/** Client-side storage is keyed by person id, so a device that changes hands never shows the previous person's draft. */
function draftStore(personId: string) {
  const key = `notes.draft.${personId}`;
  return {
    get: () => {
      try {
        return localStorage.getItem(key) ?? '';
      } catch {
        return '';
      }
    },
    set: (value: string) => {
      try {
        if (value) localStorage.setItem(key, value);
        else localStorage.removeItem(key);
      } catch {
        // Storage unavailable: the draft just isn't kept.
      }
    },
  };
}

function noteEditor(initial: string, label: string, id: string): HTMLTextAreaElement {
  const area = el('textarea');
  area.id = id;
  area.name = 'body';
  area.rows = 3;
  area.maxLength = MAX_NOTE_LENGTH;
  area.required = true;
  area.value = initial;
  area.setAttribute('aria-label', label);
  return area;
}

interface View {
  canWrite: boolean;
  simple: boolean;
  /** Called when an open editor is cancelled. */
  idle(): void;
}

function renderNotes(list: HTMLUListElement, notes: Note[], view: View, reload: () => Promise<void>) {
  if (notes.length === 0) {
    list.replaceChildren(el('li', { class: 'muted empty', text: t('empty') }));
    return;
  }
  list.replaceChildren(
    ...notes.map((note) => {
      const item = el('li', { class: 'note' });
      item.dataset.noteId = note.id;
      const show = () => {
        item.replaceChildren(el('p', { class: 'body', text: note.body }));
        if (!view.simple) item.append(el('p', { class: 'muted small', text: t('updated', { date: formatDate(note.updatedAt) }) }));
        if (!view.canWrite) return;
        const errors = errorSlot();
        const remove = button(t('delete'), () => {
          if (!confirm(t('deleteConfirm'))) return;
          void run(remove, errors, async () => {
            await api('notes', `/${encodeURIComponent(note.id)}`, { method: 'DELETE' });
            await reload();
          });
        });
        const actions = view.simple ? [button(t('edit'), edit)] : [button(t('edit'), edit), remove];
        item.append(el('div', { class: 'actions' }, ...actions), errors.node);
      };
      const edit = () => {
        const errors = errorSlot();
        const area = noteEditor(note.body, t('editLabel'), `edit-${note.id}`);
        const form = el('form', { class: 'editor' }, area);
        const save = el('button', { class: 'primary', text: t('save') });
        save.type = 'submit';
        form.append(
          el('div', { class: 'actions' }, save, button(t('cancel'), () => {
            show();
            view.idle();
          })),
          errors.node,
        );
        form.addEventListener('submit', (event) => {
          event.preventDefault();
          void run(save, errors, async () => {
            await api('notes', `/${encodeURIComponent(note.id)}`, { method: 'PUT', json: { body: area.value } });
            await reload();
          });
        });
        item.replaceChildren(form);
        area.focus();
      };
      show();
      return item;
    }),
  );
}

function composer(who: Me, reload: () => Promise<void>): HTMLElement {
  const draft = draftStore(who.person.id);
  const errors = errorSlot();
  const area = noteEditor(draft.get(), t('newNote'), 'new-note-body');
  area.addEventListener('input', () => draft.set(area.value));
  const add = el('button', { class: 'primary', text: t('add') });
  add.type = 'submit';
  const label = el('label', { text: t('newNote') });
  label.htmlFor = area.id;
  const form = el('form', { class: 'composer' }, label, area, el('div', { class: 'actions' }, add), errors.node);
  form.id = 'new-note';
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void run(add, errors, async () => {
      await api('notes', '', { json: { body: area.value } });
      area.value = '';
      draft.set('');
      await reload();
    });
  });
  return form;
}

/** A shortcut only people with the admin permission see. The server still checks it on every admin call. */
function householdTile(): HTMLElement {
  const link = el('a', { class: 'tile', text: t('householdTile') });
  link.href = '/admin/';
  const nav = el('nav', { class: 'tiles' }, link);
  nav.setAttribute('aria-label', t('shortcuts'));
  return nav;
}

function pairingSection(): HTMLElement {
  const errors = errorSlot();
  const show = button(t('pairButton'), () => void run(show, errors, async () => void (await pairing.show())), 'primary');
  return el('section', { class: 'pairing' }, el('h2', { text: t('pairHeading') }), el('p', { text: t('pairBody') }), show, errors.node);
}

async function start() {
  onAppChange();
  let who: Me;
  try {
    who = await me();
  } catch (err) {
    main.replaceChildren(el('p', { class: 'error', text: errorText(err) }));
    return;
  }
  setLocale(who.locale);
  document.title = t('title');
  document.getElementById('title')!.textContent = t('title');
  document.getElementById('who')!.textContent = t('who', { name: who.person.name });

  const readOnly = who.viewAs !== null;
  // Settings are free-form JSON the admin edits per person; read them defensively.
  const simple = who.settings.simpleMode === true;
  document.body.classList.toggle('simple', simple);
  const view: View = { canWrite: can('notes.write') && !readOnly, simple, idle: () => {} };
  const sections: Node[] = [];
  if (readOnly) sections.push(el('p', { class: 'notice', text: t('viewAs', { admin: who.viewAs!.adminName, name: who.person.name }) }));
  if (can('admin') && !readOnly) sections.push(householdTile());
  if (!can('notes.read')) {
    main.replaceChildren(...sections, el('p', { class: 'notice', text: t('noAccess') }));
  } else {
    const list = el('ul', { class: 'notes' }, el('li', { class: 'muted', text: t('loading') }));
    const loadErrors = errorSlot();
    const load = async () => {
      const { notes } = await api<{ notes: Note[] }>('notes');
      renderNotes(list, notes, view, reload);
    };
    // One load at a time, and one more after it for all changes that came in meanwhile, so an older
    // answer never replaces a newer one.
    let loading: Promise<void> | null = null;
    let queued: Promise<void> | null = null;
    const reload = (): Promise<void> => {
      if (!loading) {
        loading = load().finally(() => {
          loading = null;
        });
        return loading;
      }
      queued ??= loading
        .catch(() => {})
        .then(() => {
          queued = null;
          return reload();
        });
      return queued;
    };
    if (view.canWrite) sections.push(composer(who, reload));
    else if (!readOnly) sections.push(el('p', { class: 'muted hint', text: t('readOnly') }));
    sections.push(loadErrors.node, list);
    main.replaceChildren(...sections);
    // A change on another device of this person: load the list again, but not over an open editor;
    // then once that editor is cancelled (saving reloads anyway).
    let loaded = false;
    let missed = false;
    const refresh = () => {
      if (list.querySelector('form.editor')) {
        missed = true;
        return;
      }
      missed = false;
      loaded = true;
      reload().then(loadErrors.clear, loadErrors.show);
    };
    view.idle = () => missed && refresh();
    // The first load waits for the topic's reset, so no change slips in between loading and
    // subscribing; without live updates it loads as soon as that is clear.
    live.subscribe('notes.changes', {
      reset: refresh,
      message: refresh,
      status: (status) => {
        if (!loaded && (status === 'offline' || status === 'forbidden')) refresh();
      },
    });
  }

  // Pairing codes sign in the installed app on iPhone, which doesn't share Safari's cookies. The
  // admin pairs from the admin section, and nobody can create one while the admin views as them.
  if (!readOnly && !can('admin') && install.platform() === 'ios-safari') main.append(pairingSection());
  // Simple mode leaves out sign-out, so a shared tablet or a less confident person can't lose the session by accident.
  if (!readOnly && !simple) {
    const errors = errorSlot();
    const out = button(t('signOut'), () => void run(out, errors, signOut), 'link');
    footer.replaceChildren(out, errors.node);
  }
  document.body.dataset.ready = 'true';
}

void start();
