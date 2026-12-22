import { render } from 'preact';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { api, ApiError, exitViewAsWithoutStepUp, fetchLocale, hasStepUp, onStepUpRequired, stepUp, type AdminState } from './api';
import { setLocale, t } from './i18n';
import { Icon, LogoMark, type IconName } from './icons';
import { Avatar, Link, Notice, useAction } from './ui';
import { AuditView } from './views/audit';
import { PasskeysView } from './views/passkeys';
import { PeopleView } from './views/people';
import { PersonView } from './views/person';
import { NewRoleView, RoleView, RolesView } from './views/roles';
import { SessionsView } from './views/sessions';
import { SettingsView } from './views/settings';
import './styles.css';

const BASE = '/admin/';

function usePath(): [string, (path: string) => void] {
  const [path, setPath] = useState(location.pathname);
  useEffect(() => {
    const onPop = () => setPath(location.pathname);
    addEventListener('popstate', onPop);
    return () => removeEventListener('popstate', onPop);
  }, []);
  const navigate = useCallback((to: string) => {
    if (to !== location.pathname) history.pushState(null, '', to);
    setPath(to);
    scrollTo(0, 0);
  }, []);
  return [path, navigate];
}

/**
 * A plain same-origin navigation to the person's app: an installed app in standalone mode has no
 * browser back button, so this is the way back from the admin section.
 */
function BackToApp() {
  return (
    <a class="back-to-app" href="/">
      {t('nav.backToApp')}
    </a>
  );
}

function StepUpScreen({ onDone }: { onDone: () => void }) {
  const action = useAction();
  const [blocked, setBlocked] = useState<'view_as' | 'forbidden' | null>(null);
  const confirm = () =>
    action.run(async () => {
      try {
        await stepUp();
        onDone();
      } catch (err) {
        if (err instanceof ApiError && err.code === 'view_as_read_only') setBlocked('view_as');
        else if (err instanceof ApiError && (err.code === 'forbidden' || err.code === 'unauthenticated' || err.code === 'revoked')) setBlocked('forbidden');
        else if (err instanceof ApiError) throw err;
        else throw new Error(t('stepup.failed'));
      }
    });
  return (
    <main class="stepup">
      <p class="brand">
        <LogoMark />
        Housekey
      </p>
      <section class="panel">
        <h1>{t('stepup.heading')}</h1>
        <p>{t('stepup.body')}</p>
        {blocked === 'view_as' ? (
          <>
            <p class="notice">{t('stepup.viewAs')}</p>
            <button
              type="button"
              class="secondary"
              onClick={() => action.run(async () => {
                await exitViewAsWithoutStepUp();
                setBlocked(null);
              })}
            >
              {t('stepup.exitViewAs')}
            </button>
          </>
        ) : blocked === 'forbidden' ? (
          <p class="notice error">{t('stepup.forbidden')}</p>
        ) : null}
        <button type="button" class="primary" disabled={action.busy} onClick={confirm}>
          {t('stepup.button')}
        </button>
        <Notice error={action.error} />
      </section>
      <BackToApp />
    </main>
  );
}

const NAV: readonly { href: string; key: 'nav.people' | 'nav.roles' | 'nav.sessions' | 'nav.passkeys' | 'nav.audit' | 'nav.settings'; icon: IconName }[] = [
  { href: `${BASE}`, key: 'nav.people', icon: 'people' },
  { href: `${BASE}roles`, key: 'nav.roles', icon: 'shield' },
  { href: `${BASE}sessions`, key: 'nav.sessions', icon: 'phone' },
  { href: `${BASE}passkeys`, key: 'nav.passkeys', icon: 'key' },
  { href: `${BASE}audit`, key: 'nav.audit', icon: 'list' },
  { href: `${BASE}settings`, key: 'nav.settings', icon: 'settings' },
];

function isActive(href: string, path: string): boolean {
  if (href === BASE) return path === BASE || path.startsWith(`${BASE}people`);
  return path.startsWith(href);
}

function Admin({ state, reloadState }: { state: AdminState; reloadState: () => Promise<void> }) {
  const [path, navigate] = usePath();
  const exit = useAction();
  const rest = path.startsWith(BASE) ? path.slice(BASE.length) : '';
  const person = /^people\/([^/]+)(?:\/(devices|access|advanced))?$/.exec(rest);
  const role = /^roles\/([^/]+)$/.exec(rest);
  let view;
  if (rest === '' || rest === 'people') view = <PeopleView state={state} navigate={navigate} />;
  else if (person) view = <PersonView id={decodeURIComponent(person[1]!)} tab={person[2] ?? 'overview'} state={state} navigate={navigate} reloadState={reloadState} />;
  else if (rest === 'roles') view = <RolesView state={state} navigate={navigate} />;
  else if (rest === 'roles/new') view = <NewRoleView state={state} navigate={navigate} reloadState={reloadState} />;
  else if (role) view = <RoleView id={decodeURIComponent(role[1]!)} state={state} navigate={navigate} reloadState={reloadState} />;
  else if (rest === 'settings') view = <SettingsView state={state} />;
  else if (rest === 'sessions') view = <SessionsView state={state} navigate={navigate} />;
  else if (rest === 'passkeys') view = <PasskeysView />;
  else if (rest === 'audit') view = <AuditView state={state} />;
  else view = <p>{t('notFound')}</p>;

  // A route change is a page change for screen readers and keyboard users: move focus to the new
  // heading and update the title. On the first render the browser's own focus handling stays.
  const main = useRef<HTMLElement>(null);
  const firstRender = useRef(true);
  useEffect(() => {
    const moveFocus = !firstRender.current;
    firstRender.current = false;
    // On a phone the menu is one scrolling row; keep the current item in view.
    document.querySelector('.sidebar a[aria-current]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    const apply = (heading: HTMLHeadingElement) => {
      document.title = `${heading.textContent} · ${t('app.title')}`;
      if (!moveFocus) return;
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
    };
    const heading = main.current?.querySelector('h1');
    if (heading) {
      apply(heading);
      return;
    }
    // Views that load their data first render the heading later.
    const observer = new MutationObserver(() => {
      const later = main.current?.querySelector('h1');
      if (!later) return;
      observer.disconnect();
      apply(later);
    });
    if (main.current) observer.observe(main.current, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [path]);

  return (
    <div class="layout">
      <header class="sidebar">
        <p class="brand">
          <LogoMark />
          Housekey
          <span class="brand-tag">{t('nav.adminTag')}</span>
        </p>
        <nav aria-label={t('nav.menu')}>
          {NAV.map((item) => (
            <Link href={item.href} navigate={navigate} current={isActive(item.href, path)}>
              <Icon name={item.icon} />
              {t(item.key)}
            </Link>
          ))}
        </nav>
        <div class="sidebar-foot">
          <BackToApp />
          <p class="signed-in">
            <Avatar id={state.admin.id} name={state.admin.name} admin size="small" />
            <span>{t('nav.signedInAs', { name: state.admin.name })}</span>
          </p>
        </div>
      </header>
      <main class="content" ref={main}>
        {state.viewAs ? (
          <div class="notice viewas" role="status">
            <span>{t('viewAs.active', { name: state.viewAs.name })}</span>
            <button
              type="button"
              class="secondary"
              disabled={exit.busy}
              onClick={() => exit.run(async () => {
                await api.delete('/view-as');
                await reloadState();
              })}
            >
              {t('viewAs.exit')}
            </button>
          </div>
        ) : null}
        <Notice error={exit.error} />
        {view}
      </main>
    </div>
  );
}

function App() {
  const [ready, setReady] = useState(false);
  const [needStepUp, setNeedStepUp] = useState(!hasStepUp());
  const [state, setState] = useState<AdminState | null>(null);
  const [error, setError] = useState<unknown>(null);

  const reloadState = useCallback(async () => {
    try {
      setState(await api.get<AdminState>('/state'));
      setError(null);
    } catch (err) {
      if (!(err instanceof ApiError && err.code === 'stepup_required')) setError(err);
    }
  }, []);

  useEffect(() => onStepUpRequired(() => setNeedStepUp(true)), []);
  useEffect(() => {
    void fetchLocale().then((locale) => {
      setLocale(locale);
      setReady(true);
    });
  }, []);
  useEffect(() => {
    if (!needStepUp) void reloadState();
  }, [needStepUp, reloadState]);

  if (!ready) return null;
  if (needStepUp) return <StepUpScreen onDone={() => setNeedStepUp(false)} />;
  if (!state) {
    return error ? (
      <main class="stepup">
        <BackToApp />
        <Notice error={error} />
      </main>
    ) : (
      <p class="loading">{t('common.loading')}</p>
    );
  }
  return <Admin state={state} reloadState={reloadState} />;
}

render(<App />, document.getElementById('app')!);
