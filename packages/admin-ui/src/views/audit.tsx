import { api, type AuditEntry } from '../api';
import { formatDate, t } from '../i18n';
import { Notice, useLoad } from '../ui';

export function AuditView() {
  const audit = useLoad(() => api.get<{ entries: AuditEntry[] }>('/audit'));
  return (
    <>
      <h1>{t('audit.heading')}</h1>
      <p class="muted">{t('audit.hint')}</p>
      <Notice error={audit.error} />
      {audit.data ? (
        <ul class="list audit">
          {audit.data.entries.map((e) => (
            <li>
              <div>
                <strong>{e.action}</strong>
                <span class="muted small">
                  {formatDate(e.at)} · {e.actorName ?? e.actorPersonId ?? '-'}
                  {e.target ? ` → ${e.targetName ?? e.target}` : ''}
                </span>
                {Object.keys(e.detail).length > 0 ? <code class="detail">{JSON.stringify(e.detail)}</code> : null}
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <p class="muted">{t('common.loading')}</p>
      )}
    </>
  );
}
