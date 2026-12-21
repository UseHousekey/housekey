import { api, type AdminState, type Session } from '../api';
import { formatAge, t } from '../i18n';
import { deviceName, Link, Notice, useAction, useLoad, useOnVisible } from '../ui';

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
    <li class={active ? 'session' : 'session ended'}>
      <div>
        <strong>{deviceName(session.userAgent, session.label)}</strong>
        {current ? <span class="badge">{t('session.current')}</span> : null}
        {!active ? <span class="badge">{t('session.revoked')}</span> : null}
        {active && session.notifications ? <span class="badge">{t('session.notifications')}</span> : null}
        <span class="muted small">
          {t('session.created', { age: formatAge(session.createdAt) })} · {t(`session.via.${session.createdVia}`)} · {t('session.lastSeen', { age: formatAge(session.lastSeenAt) })}
        </span>
      </div>
      {active ? (
        <div class="actions">
          <button type="button" class="secondary" onClick={relabel} disabled={action.busy}>
            {t('session.label')}
          </button>
          {current ? null : (
            <button
              type="button"
              class="danger"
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
        </div>
      ) : null}
      <Notice error={action.error} />
    </li>
  );
}

export function SessionsView({ state, navigate }: { state: AdminState; navigate: (path: string) => void }) {
  const sessions = useLoad(() => api.get<{ sessions: Session[] }>('/sessions'));
  useOnVisible(sessions.reload);
  return (
    <>
      <h1>{t('sessions.heading')}</h1>
      <Notice error={sessions.error} />
      {!sessions.data ? (
        <p class="muted">{t('common.loading')}</p>
      ) : sessions.data.sessions.length === 0 ? (
        <p class="muted">{t('sessions.empty')}</p>
      ) : (
        <ul class="list">
          {sessions.data.sessions.map((s) => (
            <>
              <li class="group-label">
                <Link href={`/admin/people/${encodeURIComponent(s.personId)}`} navigate={navigate}>
                  {s.personName}
                </Link>
              </li>
              <SessionRow session={s} current={s.id === state.sessionId} onChange={() => void sessions.reload()} />
            </>
          ))}
        </ul>
      )}
    </>
  );
}
