import { api, type AdminState, type Session } from '../api';
import { formatAge, t } from '../i18n';
import { Icon } from '../icons';
import { Avatar, deviceIcon, deviceName, Link, Notice, PageHead, useAction, useLoad, useOnVisible } from '../ui';

export function SessionRow({ session, current, onChange }: { session: Session; current: boolean; onChange: () => void }) {
  const action = useAction();
  const active = session.active ?? session.revokedAt === null;
  const relabel = () => {
    const label = prompt(t('session.label'), session.label ?? '');
    if (label === null) return;
    void action.run(async () => {
      await api.patch(`/sessions/${encodeURIComponent(session.id)}`, { label: label.trim() || null });
      onChange();
    });
  };
  return (
    <li class={active ? 'item' : 'item ended'}>
      <span class="item-icon">
        <Icon name={deviceIcon(session.userAgent)} />
      </span>
      <span class="item-body">
        <span class="item-title">
          {deviceName(session.userAgent, session.label)}
          {current ? <span class="chip accent">{t('session.current')}</span> : null}
          {!active ? <span class="chip">{t('session.revoked')}</span> : null}
          {active && session.notifications ? <span class="chip accent">{t('session.notifications')}</span> : null}
        </span>
        <span class="item-meta">
          {t('session.created', { age: formatAge(session.createdAt) })} · {t(`session.via.${session.createdVia}`)} · {t('session.lastSeen', { age: formatAge(session.lastSeenAt) })}
        </span>
      </span>
      {active ? (
        <span class="actions">
          <button type="button" class="link" onClick={relabel} disabled={action.busy}>
            {t('session.label')}
          </button>
          {current ? null : (
            <button
              type="button"
              class="link-danger"
              disabled={action.busy}
              onClick={() => {
                if (!confirm(t('session.revokeConfirm', { device: deviceName(session.userAgent, session.label) }))) return;
                void action.run(async () => {
                  await api.post(`/sessions/${encodeURIComponent(session.id)}/revoke`);
                  onChange();
                });
              }}
            >
              {t('common.revoke')}
            </button>
          )}
        </span>
      ) : null}
      <Notice error={action.error} />
    </li>
  );
}

export function SessionsView({ state, navigate }: { state: AdminState; navigate: (path: string) => void }) {
  const sessions = useLoad(() => api.get<{ sessions: Session[] }>('/sessions'));
  useOnVisible(sessions.reload);
  const groups = new Map<string, Session[]>();
  for (const s of sessions.data?.sessions ?? []) groups.set(s.personId, [...(groups.get(s.personId) ?? []), s]);
  return (
    <>
      <PageHead title={t('sessions.heading')} hint={t('sessions.hint')} />
      <Notice error={sessions.error} />
      {!sessions.data ? (
        <p class="muted">{t('common.loading')}</p>
      ) : groups.size === 0 ? (
        <p class="muted">{t('sessions.empty')}</p>
      ) : (
        [...groups].map(([personId, list]) => (
          <section class="panel">
            <h2 class="group-title">
              <Avatar id={personId} name={list[0]!.personName ?? '?'} admin={personId === state.admin.id} size="small" />
              <Link href={`/admin/people/${encodeURIComponent(personId)}/devices`} navigate={navigate}>
                {list[0]!.personName}
              </Link>
            </h2>
            <ul class="list">
              {list.map((s) => (
                <SessionRow session={s} current={s.id === state.sessionId} onChange={() => void sessions.reload()} />
              ))}
            </ul>
          </section>
        ))
      )}
    </>
  );
}
