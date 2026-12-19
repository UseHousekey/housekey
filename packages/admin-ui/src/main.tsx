import { render } from 'preact';
import { useCallback, useEffect, useState } from 'preact/hooks';
import { api, ApiError, exitViewAsWithoutStepUp, fetchLocale, hasStepUp, onStepUpRequired, stepUp, type AdminState } from './api';
import { setLocale, t } from './i18n';
import { Link, Notice, useAction } from './ui';
import { AuditView } from './views/audit';
import { PasskeysView } from './views/passkeys';
import { PeopleView } from './views/people';
import { PersonView } from './views/person';
import { RolesView } from './views/roles';
import { SessionsView } from './views/sessions';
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
    </main>
  );
}

const NAV = [
  { href: `${BASE}`, key: 'nav.people' },
  { href: `${BASE}roles`, key: 'nav.roles' },
  { href: `${BASE}sessions`, key: 'nav.sessions' },
  { href: `${BASE}passkeys`, key: 'nav.passkeys' },
  { href: `${BASE}audit`, key: 'nav.audit' },
] as const;

function isActive(href: string, path: string): boolean {
  if (href === BASE) return path === BASE || path.startsWith(`${BASE}people`);
  return path.startsWith(href);
}

function Admin({ state, reloadState }: { state: AdminState; reloadState: () => Promise<void> }) {
  const [path, navigate] = usePath();
  const exit = useAction();
  const rest = path.startsWith(BASE) ? path.slice(BASE.length) : '';
  const person = /^people\/([^/]+)$/.exec(rest);
  let view;
  if (rest === '' || rest === 'people') view = <PeopleView state={state} navigate={navigate} />;
  else if (person) view = <PersonView id={decodeURIComponent(person[1]!)} state={state} navigate={navigate} reloadState={reloadState} />;
  else if (rest === 'roles') view = <RolesView state={state} reloadState={reloadState} />;
  else if (rest === 'sessions') view = <SessionsView state={state} navigate={navigate} />;
  else if (rest === 'passkeys') view = <PasskeysView />;
  else if (rest === 'audit') view = <AuditView />;
  else view = <p>{t('notFound')}</p>;

  return (
    <div class="layout">
      <header class="sidebar">
        <p class="brand">{t('app.title')}</p>
        <nav>
          {NAV.map((item) => (
            <Link href={item.href} navigate={navigate} class={isActive(item.href, path) ? 'active' : undefined}>
              {t(item.key)}
            </Link>
          ))}
        </nav>
        <p class="muted small">{t('nav.signedInAs', { name: state.admin.name })}</p>
      </header>
      <main class="content">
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
  if (!state) return error ? <main class="stepup"><Notice error={error} /></main> : <p class="loading">{t('common.loading')}</p>;
  return <Admin state={state} reloadState={reloadState} />;
}

render(<App />, document.getElementById('app')!);
