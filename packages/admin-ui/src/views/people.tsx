import { useState } from 'preact/hooks';
import { api, type AdminState, type PersonSummary, type Role } from '../api';
import { formatAge, t, tCount } from '../i18n';
import { Icon } from '../icons';
import { Avatar, Link, Notice, PageHead, Section, useAction, useLoad } from '../ui';

type Filter = 'all' | 'active' | 'disabled';

/** Someone seen in the last five minutes counts as here now. */
const NOW_MS = 5 * 60_000;

export function lastActive(at: number | null): string {
  if (at === null) return '—';
  return Date.now() - at < NOW_MS ? t('people.now') : formatAge(at);
}

export function PeopleView({ state, navigate }: { state: AdminState; navigate: (path: string) => void }) {
  const people = useLoad(() => Promise.all([api.get<{ people: PersonSummary[] }>('/people'), api.get<{ roles: Role[] }>('/roles')]));
  const [name, setName] = useState('');
  const [adding, setAdding] = useState(false);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const add = useAction();

  const showApp = state.apps.length > 1;
  const appName = (p: PersonSummary) => {
    const app = state.apps.find((a) => a.id === p.effectiveAppId);
    if (!app) return t('people.noApp');
    return p.appId === app.id ? app.name : t('people.byDefault', { name: app.name });
  };

  const create = async (event: Event) => {
    event.preventDefault();
    let id = '';
    const ok = await add.run(async () => {
      id = (await api.post<{ person: { id: string } }>('/people', { name })).person.id;
    });
    if (ok) navigate(`/admin/people/${encodeURIComponent(id)}`);
  };

  const [list, roles] = people.data ?? [null, null];
  const all = list?.people ?? [];
  const active = all.filter((p) => p.disabledAt === null);
  const needle = query.trim().toLocaleLowerCase();
  const shown = all.filter(
    (p) =>
      (filter === 'all' || (filter === 'active') === (p.disabledAt === null)) &&
      (needle === '' || p.name.toLocaleLowerCase().includes(needle)),
  );
  const devices = all.reduce((sum, p) => sum + p.activeSessions, 0);
  const invites = all.reduce((sum, p) => sum + p.liveInvites, 0);
  const summary = list
    ? [tCount('people.count', all.length), tCount('people.signedIn', devices), ...(invites > 0 ? [tCount('people.waiting', invites)] : [])].join(' · ')
    : undefined;
  const filters: [Filter, string, number][] = [
    ['all', t('people.filterAll'), all.length],
    ['active', t('people.filterActive'), active.length],
    ['disabled', t('people.filterDisabled'), all.length - active.length],
  ];

  return (
    <>
      <PageHead title={t('people.heading')} hint={summary}>
        <button type="button" class="primary" aria-expanded={adding} onClick={() => setAdding(!adding)}>
          <Icon name="plus" />
          {t('people.addButton')}
        </button>
      </PageHead>
      {adding ? (
        <Section title={t('people.add')}>
          <form onSubmit={create} class="row">
            <label>
              {t('people.name')}
              <input value={name} onInput={(e) => setName(e.currentTarget.value)} required maxLength={100} autoFocus />
            </label>
            <button type="submit" class="primary" disabled={add.busy}>
              {t('common.create')}
            </button>
          </form>
          <Notice error={add.error} />
        </Section>
      ) : null}
      <Notice error={people.error} />
      {!list ? (
        <p class="muted">{t('common.loading')}</p>
      ) : all.length === 0 ? (
        <p class="muted">{t('people.empty')}</p>
      ) : (
        <>
          <div class="toolbar">
            <label class="search">
              <Icon name="search" />
              <span class="sr-only">{t('people.search')}</span>
              <input type="search" placeholder={t('people.search')} value={query} onInput={(e) => setQuery(e.currentTarget.value)} />
            </label>
            {filters.map(([id, label, count]) => (
              <button type="button" class="filter" aria-pressed={filter === id} onClick={() => setFilter(id)}>
                {label} {count}
              </button>
            ))}
          </div>
          <div class="table" style={{ '--cols': showApp ? 'minmax(14rem, 2.2fr) 1.2fr 0.9fr 1fr 1rem' : 'minmax(14rem, 2.2fr) 0.9fr 1fr 1rem' }}>
            <ul>
              <li class="table-head" aria-hidden="true">
                <span>{t('people.colPerson')}</span>
                {showApp && <span>{t('people.colApp')}</span>}
                <span>{t('people.colDevices')}</span>
                <span>{t('people.colLastActive')}</span>
                <span />
              </li>
              {shown.map((p) => {
                const disabled = p.disabledAt !== null;
                const isAdmin = p.id === state.admin.id;
                const seen = lastActive(p.lastSeenAt);
                return (
                  <li>
                    <Link href={`/admin/people/${encodeURIComponent(p.id)}`} navigate={navigate} class={disabled ? 'table-row off' : 'table-row'}>
                      <span class="person-cell">
                        <Avatar id={p.id} name={p.name} admin={isAdmin} off={disabled} />
                        <span>
                          <strong>
                            {p.name} {isAdmin ? <span class="muted">{t('people.you')}</span> : null}
                          </strong>
                          <span class="chips">
                            {p.roleIds.map((id) => {
                              const role = roles?.roles.find((r) => r.id === id);
                              return <span class={role?.permissions.includes('admin') ? 'chip strong' : 'chip'}>{role?.name ?? '?'}</span>;
                            })}
                            {p.liveInvites > 0 ? <span class="chip warn">{t('people.inviteWaiting')}</span> : null}
                            {disabled ? <span class="chip danger">{t('people.disabledSince', { age: formatAge(p.disabledAt!) })}</span> : null}
                          </span>
                        </span>
                      </span>
                      {showApp && <span>{appName(p)}</span>}
                      <span>{p.activeSessions === 0 ? t('common.none') : tCount('people.devices', p.activeSessions)}</span>
                      <span class="seen">
                        {seen === t('people.now') ? <span class="dot" aria-hidden="true" /> : null}
                        {seen}
                      </span>
                      <span class="chevron">
                        <Icon name="chevron" />
                      </span>
                    </Link>
                  </li>
                );
              })}
              {shown.length === 0 ? <li class="empty">{t('people.noMatch')}</li> : null}
            </ul>
          </div>
        </>
      )}
    </>
  );
}
