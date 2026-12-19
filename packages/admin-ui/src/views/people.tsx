import { useState } from 'preact/hooks';
import { api, type AdminState, type PersonSummary, type Role } from '../api';
import { t, tCount } from '../i18n';
import { Link, Notice, Section, useAction, useLoad } from '../ui';

export function PeopleView({ state, navigate }: { state: AdminState; navigate: (path: string) => void }) {
  const people = useLoad(() => Promise.all([api.get<{ people: PersonSummary[] }>('/people'), api.get<{ roles: Role[] }>('/roles')]));
  const [name, setName] = useState('');
  const add = useAction();
  const choosesApp = state.apps.length > 1;
  const appName = (p: PersonSummary) => {
    const app = state.apps.find((a) => a.id === p.effectiveAppId);
    if (!app) return t('people.noApp');
    return p.appId === app.id ? app.name : t('people.byDefault', { name: app.name });
  };
  const details = (p: PersonSummary) => [
    ...(choosesApp ? [appName(p)] : []),
    ...(p.roleIds.length > 0 ? [p.roleIds.map((id) => roles?.roles.find((r) => r.id === id)?.name ?? '?').join(', ')] : []),
    tCount('people.devices', p.activeSessions),
  ].join(' · ');

  const create = async (event: Event) => {
    event.preventDefault();
    let id = '';
    const ok = await add.run(async () => {
      id = (await api.post<{ person: { id: string } }>('/people', { name })).person.id;
    });
    if (ok) navigate(`/admin/people/${encodeURIComponent(id)}`);
  };

  const [list, roles] = people.data ?? [null, null];
  return (
    <>
      <h1>{t('people.heading')}</h1>
      <Notice error={people.error} />
      {list ? (
        list.people.length === 0 ? (
          <p class="muted">{t('people.empty')}</p>
        ) : (
          <ul class="cards">
            {list.people.map((p) => (
              <li>
                <Link href={`/admin/people/${encodeURIComponent(p.id)}`} navigate={navigate} class="card-link">
                  <strong>{p.name}</strong>
                  <span class="muted">{details(p)}</span>
                  {p.disabledAt !== null ? <span class="badge">{t('people.disabled')}</span> : null}
                </Link>
              </li>
            ))}
          </ul>
        )
      ) : (
        <p class="muted">{t('common.loading')}</p>
      )}
      <Section title={t('people.add')}>
        <form onSubmit={create} class="row">
          <label>
            {t('people.name')}
            <input value={name} onInput={(e) => setName(e.currentTarget.value)} required maxLength={100} />
          </label>
          <button type="submit" class="primary" disabled={add.busy}>
            {t('common.create')}
          </button>
        </form>
        <Notice error={add.error} />
      </Section>
    </>
  );
}
