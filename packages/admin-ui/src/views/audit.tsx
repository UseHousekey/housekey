import { api, type AdminState, type AuditEntry, type Role } from '../api';
import { formatDate, isKey, t } from '../i18n';
import { Avatar, deviceName, Notice, PageHead, useLoad } from '../ui';

function targetText(entry: AuditEntry): string {
  if (entry.targetDevice) {
    const device = deviceName(entry.targetDevice.userAgent, entry.targetDevice.label);
    return entry.targetDevice.personName ? t('audit.device', { device, name: entry.targetDevice.personName }) : device;
  }
  if (entry.targetName) return entry.targetName;
  if (entry.targetDeleted) return t('audit.deletedPerson');
  return entry.target ? t('audit.unknownTarget') : '';
}

/** One readable sentence per audit entry; unknown actions (for example from a newer version) show their id. */
function sentence(entry: AuditEntry, roles: Map<string, string>, apps: Map<string, string>, hasDefaultApp: boolean): string {
  const detail = entry.detail;
  const text = (key: string) => (typeof detail[key] === 'string' ? (detail[key] as string) : '');
  const params = {
    actor: entry.actorName ?? t(entry.actorDeleted ? 'audit.deletedPerson' : 'audit.someone'),
    target: targetText(entry),
    action: entry.action,
    role: roles.get(text('roleId')) ?? t('audit.unknownTarget'),
    app: detail.appId ? (apps.get(text('appId')) ?? text('appId')) : t(hasDefaultApp ? 'audit.defaultApp' : 'audit.noApp'),
    permission: text('permission'),
    effect: detail.effect === 'allow' ? t('audit.allow') : t('audit.deny'),
  };
  const key = `audit.a.${entry.action}`;
  const line = isKey(key) ? t(key, params) : t('audit.other', params);
  return line.charAt(0).toUpperCase() + line.slice(1);
}

export function AuditView({ state }: { state: AdminState }) {
  const audit = useLoad(() => Promise.all([api.get<{ entries: AuditEntry[] }>('/audit'), api.get<{ roles: Role[] }>('/roles')]));
  const apps = new Map(state.apps.map((a) => [a.id, a.name]));
  const roles = new Map(audit.data?.[1].roles.map((r) => [r.id, r.name]));
  return (
    <>
      <PageHead title={t('audit.heading')} hint={t('audit.hint')} />
      <Notice error={audit.error} />
      {audit.data ? (
        <section class="panel">
          <ul class="list audit">
            {audit.data[0].entries.map((e) => (
              <li>
                <Avatar id={e.actorPersonId ?? '-'} name={e.actorName ?? '?'} admin={e.actorPersonId === state.admin.id} off={e.actorName === null} size="small" />
                <div>
                  <span>{sentence(e, roles, apps, state.defaultAppId !== null)}</span>
                  <span class="muted small audit-meta">
                    {formatDate(e.at)} · <code>{e.action}</code>
                  </span>
                </div>
              </li>
            ))}
          </ul>
        </section>
      ) : (
        <p class="muted">{t('common.loading')}</p>
      )}
    </>
  );
}
