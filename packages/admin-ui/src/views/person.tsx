import { useCallback, useState } from 'preact/hooks';
import { api, createOwnPairCode, stepUp, type AdminState, type Invite, type PersonDetail, type Role } from '../api';
import { formatAge, formatDate, formatDay, t } from '../i18n';
import { Icon } from '../icons';
import { Avatar, deviceIcon, deviceName, Link, Notice, Section, useAction, useLoad, useOnVisible } from '../ui';
import { lastActive } from './people';
import { SessionRow } from './sessions';

type Detail = PersonDetail;

function NameSection({ detail, onSaved }: { detail: Detail; onSaved: () => void }) {
  const [name, setName] = useState(detail.person.name);
  const action = useAction();
  return (
    <Section title={t('person.rename')}>
      <form
        class="row"
        onSubmit={async (e) => {
          e.preventDefault();
          const ok = await action.run(() => api.patch(`/people/${encodeURIComponent(detail.person.id)}`, { name }), t('common.saved'));
          if (ok) onSaved();
          else setName(detail.person.name);
        }}
      >
        <label>
          <span class="sr-only">{t('people.name')}</span>
          <input value={name} onInput={(e) => setName(e.currentTarget.value)} required maxLength={100} />
        </label>
        <button type="submit" class="primary" disabled={action.busy}>
          {t('common.save')}
        </button>
      </form>
      <Notice error={action.error} ok={action.ok} />
    </Section>
  );
}

function AppSection({ detail, state, onSaved }: { detail: Detail; state: AdminState; onSaved: () => void }) {
  // An assignment to an app that is no longer in the build shows as the default; saving clears it.
  const assigned = state.apps.some((a) => a.id === detail.person.appId) ? detail.person.appId! : '';
  const [appId, setAppId] = useState(assigned);
  const action = useAction();
  const app = state.apps.find((a) => a.id === (appId || state.defaultAppId));
  const missing = app && detail.person.disabledAt === null ? app.permissions.filter((p) => !detail.permissions.includes(p)) : [];
  const fallback = state.apps.find((a) => a.id === state.defaultAppId);
  return (
    <Section title={t('person.app')}>
      <form
        class="row"
        onSubmit={async (e) => {
          e.preventDefault();
          const ok = await action.run(() => api.patch(`/people/${encodeURIComponent(detail.person.id)}`, { appId: appId || null }), t('common.saved'));
          if (ok) onSaved();
          else setAppId(assigned);
        }}
      >
        <label>
          <span class="sr-only">{t('person.app')}</span>
          <select value={appId} onChange={(e) => setAppId(e.currentTarget.value)}>
            <option value="">{fallback ? t('people.defaultApp', { name: fallback.name }) : t('people.noApp')}</option>
            {state.apps.map((a) => (
              <option value={a.id}>{a.name}</option>
            ))}
          </select>
        </label>
        <button type="submit" class="primary" disabled={action.busy}>
          {t('common.save')}
        </button>
      </form>
      {app?.description ? <p class="muted">{app.description}</p> : null}
      {missing.length > 0 ? <p class="notice">{t('person.appMissing', { app: app!.name, name: detail.person.name, permissions: missing.join(', ') })}</p> : null}
      <p class="muted small">{t('person.iphoneHint')}</p>
      <Notice error={action.error} ok={action.ok} />
    </Section>
  );
}

function RolesSection({ detail, roles, isAdmin, expected, onSaved }: { detail: Detail; roles: Role[]; isAdmin: boolean; expected: { name: string; permissions: string[] } | null; onSaved: () => void }) {
  const [selected, setSelected] = useState(detail.roleIds);
  const action = useAction();
  const missing = expected ? expected.permissions.filter((p) => !detail.permissions.includes(p)) : [];
  const missingNotice = missing.length > 0 ? <p class="notice">{t('person.appMissing', { app: expected!.name, name: detail.person.name, permissions: missing.join(', ') })}</p> : null;
  if (roles.length === 0) {
    return (
      <Section title={t('person.roles')}>
        <p class="muted">{t('person.noRoles')}</p>
        {missingNotice}
      </Section>
    );
  }
  const adminOnly = (role: Role) => role.permissions.includes('admin') && !isAdmin;
  return (
    <Section title={t('person.roles')}>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          const ok = await action.run(() => api.put(`/people/${encodeURIComponent(detail.person.id)}/roles`, { roleIds: selected }), t('common.saved'));
          if (ok) onSaved();
          else setSelected(detail.roleIds);
        }}
      >
        {roles.map((role) => (
          <label class="check">
            <input
              type="checkbox"
              checked={selected.includes(role.id)}
              disabled={adminOnly(role) && !selected.includes(role.id)}
              onChange={(e) => setSelected(e.currentTarget.checked ? [...selected, role.id] : selected.filter((id) => id !== role.id))}
            />
            {role.name}
            <span class="muted small">{adminOnly(role) ? t('person.adminOnly') : role.permissions.join(', ')}</span>
          </label>
        ))}
        <button type="submit" class="primary" disabled={action.busy}>
          {t('common.save')}
        </button>
      </form>
      <p class="muted small">
        {t('person.permissions')}: {detail.permissions.length > 0 ? detail.permissions.join(', ') : t('common.none')}
      </p>
      {missingNotice}
      <Notice error={action.error} ok={action.ok} />
    </Section>
  );
}

function OverridesSection({ detail, known, onSaved }: { detail: Detail; known: string[]; onSaved: () => void }) {
  const [permission, setPermission] = useState('');
  const [effect, setEffect] = useState<'allow' | 'deny'>('allow');
  const action = useAction();
  const put = async (p: string, e: 'allow' | 'deny' | null) => {
    const ok = await action.run(() => api.put(`/people/${encodeURIComponent(detail.person.id)}/overrides`, { permission: p, effect: e }));
    if (ok) onSaved();
    return ok;
  };
  return (
    <Section title={t('person.overrides')} hint={t('person.overrideHint')}>
      <ul class="list">
        {detail.overrides.map((o) => (
          <li class="item">
            <div class="item-body">
              <code>{o.permission}</code> <span class="badge">{o.effect === 'allow' ? t('person.allow') : t('person.deny')}</span>
            </div>
            <div class="actions">
              <button type="button" class="link-danger" disabled={action.busy} onClick={() => void put(o.permission, null)}>
                {t('common.remove')}
              </button>
            </div>
          </li>
        ))}
      </ul>
      <form
        class="row"
        onSubmit={async (e) => {
          e.preventDefault();
          if (await put(permission.trim(), effect)) setPermission('');
        }}
      >
        <label>
          {t('person.overridePermission')}
          <input value={permission} list="hk-known-permissions" onInput={(e) => setPermission(e.currentTarget.value)} required />
          <datalist id="hk-known-permissions">
            {known.map((p) => (
              <option value={p} />
            ))}
          </datalist>
        </label>
        <label>
          {t('person.overrideEffect')}
          <select value={effect} onChange={(e) => setEffect(e.currentTarget.value as 'allow' | 'deny')}>
            <option value="allow">{t('person.allow')}</option>
            <option value="deny">{t('person.deny')}</option>
          </select>
        </label>
        <button type="submit" class="primary" disabled={action.busy}>
          {t('person.addOverride')}
        </button>
      </form>
      <Notice error={action.error} />
    </Section>
  );
}

function SettingsSection({ detail, onSaved }: { detail: Detail; onSaved: () => void }) {
  const [text, setText] = useState(JSON.stringify(detail.person.settings, null, 2));
  const [invalid, setInvalid] = useState(false);
  const action = useAction();
  return (
    <Section title={t('person.settings')} hint={t('person.settingsHint')}>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          let settings: unknown;
          try {
            settings = JSON.parse(text);
          } catch {
            setInvalid(true);
            return;
          }
          if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
            setInvalid(true);
            return;
          }
          setInvalid(false);
          if (await action.run(() => api.patch(`/people/${encodeURIComponent(detail.person.id)}`, { settings }), t('common.saved'))) onSaved();
        }}
      >
        <textarea rows={6} spellcheck={false} aria-label={t('person.settings')} value={text} onInput={(e) => setText(e.currentTarget.value)} />
        {invalid ? <p class="notice error">{t('person.settingsInvalid')}</p> : null}
        <button type="submit" class="primary" disabled={action.busy}>
          {t('common.save')}
        </button>
      </form>
      <Notice error={action.error} ok={action.ok} />
    </Section>
  );
}

function inviteText(invite: Invite): string {
  const date =
    invite.status === 'used' ? invite.usedAt! : invite.status === 'revoked' ? invite.revokedAt! : invite.expiresAt;
  return t(`person.inviteStatus.${invite.status}`, { date: formatDate(date) });
}

function InviteSection({ detail, onSaved }: { detail: Detail; onSaved: () => void }) {
  const [days, setDays] = useState(7);
  const [url, setUrl] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const action = useAction();
  const disabled = detail.person.disabledAt !== null;
  const canShare = typeof navigator.share === 'function';
  return (
    <Section title={t('person.invite')} hint={t('person.inviteHint', { name: detail.person.name })}>
      {!disabled ? (
        <form
          class="row"
          onSubmit={(e) => {
            e.preventDefault();
            setCopied(false);
            void action.run(async () => {
              const created = await api.post<{ url: string }>(`/people/${encodeURIComponent(detail.person.id)}/invites`, { days });
              setUrl(created.url);
              onSaved();
            });
          }}
        >
          <label>
            {t('person.inviteDays')}
            <input type="number" min={1} max={30} value={days} onInput={(e) => setDays(Number(e.currentTarget.value))} />
          </label>
          <button type="submit" class="primary" disabled={action.busy}>
            {t('person.createInvite')}
          </button>
        </form>
      ) : null}
      {url ? (
        <div class="invite-url">
          <p class="notice">{t('person.inviteCreated')}</p>
          <input readOnly value={url} aria-label={t('person.invite')} data-testid="invite-url" onFocus={(e) => e.currentTarget.select()} />
          <div class="actions">
            <button
              type="button"
              class="secondary"
              onClick={() => void navigator.clipboard?.writeText(url).then(() => setCopied(true), () => setCopied(false))}
            >
              {copied ? t('person.copied') : t('person.copy')}
            </button>
            {canShare ? (
              <button type="button" class="secondary" onClick={() => void navigator.share({ url }).catch(() => {})}>
                {t('person.share')}
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
      <Notice error={action.error} />
      {detail.invites.length > 0 ? (
        <>
          <h3>{t('person.invites')}</h3>
          <ul class="list">
            {detail.invites.slice(0, 10).map((invite) => (
              <li class="item">
                <div class="item-body">
                  <span>{inviteText(invite)}</span>
                  {invite.sessionId ? (
                    <span class="item-meta">{t('person.inviteDevice', { device: deviceName(invite.sessionUserAgent, invite.sessionLabel) })}</span>
                  ) : null}
                </div>
                {invite.status === 'live' ? (
                  <div class="actions">
                    <button
                      type="button"
                      class="link-danger"
                      disabled={action.busy}
                      onClick={() => void action.run(async () => {
                        await api.post(`/invites/${encodeURIComponent(invite.id)}/revoke`);
                        setUrl(null);
                        onSaved();
                      })}
                    >
                      {t('common.revoke')}
                    </button>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </Section>
  );
}

function DevicesSection({ detail, state, onSaved }: { detail: Detail; state: AdminState; onSaved: () => void }) {
  const action = useAction();
  const own = detail.person.id === state.admin.id;
  const active = detail.sessions.filter((s) => s.active);
  const ended = detail.sessions.filter((s) => !s.active).slice(0, 5);
  const revocable = active.filter((s) => s.id !== state.sessionId);
  return (
    <Section title={t('person.devices')}>
      {active.length === 0 ? <p class="muted">{t('person.noDevices')}</p> : null}
      <ul class="list">
        {[...active, ...ended].map((s) => (
          <SessionRow session={s} current={s.id === state.sessionId} onChange={onSaved} />
        ))}
      </ul>
      {revocable.length > 0 ? (
        <button
          type="button"
          class="danger"
          disabled={action.busy}
          onClick={() => {
            if (!confirm(own ? t('person.revokeOthersConfirm') : t('person.revokeAllConfirm', { name: detail.person.name }))) return;
            void action.run(async () => {
              await api.post(`/people/${encodeURIComponent(detail.person.id)}/sessions/revoke`);
              onSaved();
            });
          }}
        >
          {own ? t('person.revokeOthers') : t('person.revokeAll')}
        </button>
      ) : null}
      <Notice error={action.error} />
    </Section>
  );
}

function PairSection() {
  const action = useAction();
  const [code, setCode] = useState<{ code: string; expiresAt: number } | null>(null);
  return (
    <Section title={t('person.pair')}>
      <button type="button" class="secondary" disabled={action.busy} onClick={() => void action.run(async () => setCode(await createOwnPairCode()))}>
        {t('person.pair')}
      </button>
      {code ? (
        <>
          <p class="pair-code" data-testid="pair-code">
            {code.code.slice(0, 4)} {code.code.slice(4)}
          </p>
          <p class="muted">{t('person.pairHint', { time: new Intl.DateTimeFormat(undefined, { timeStyle: 'short' }).format(code.expiresAt) })}</p>
        </>
      ) : null}
      <Notice error={action.error} />
    </Section>
  );
}

function DisableSection({ detail, onSaved }: { detail: Detail; onSaved: () => void }) {
  const action = useAction();
  const name = detail.person.name;
  return (
    <Section title={t('person.disable', { name })} hint={t('person.disableHint')} danger>
      <button
        type="button"
        class="danger"
        disabled={action.busy}
        onClick={() => {
          if (!confirm(t('person.disableConfirm', { name }))) return;
          void action.run(async () => {
            await api.post(`/people/${encodeURIComponent(detail.person.id)}/disable`);
            onSaved();
          });
        }}
      >
        {t('person.disable', { name })}
      </button>
      <Notice error={action.error} />
    </Section>
  );
}

function EnableSection({ detail, onSaved }: { detail: Detail; onSaved: () => void }) {
  const action = useAction();
  const name = detail.person.name;
  return (
    <Section title={t('person.enable', { name })} hint={t('person.enableHint', { name })}>
      <button
        type="button"
        class="primary"
        disabled={action.busy}
        onClick={() =>
          void action.run(async () => {
            await api.post(`/people/${encodeURIComponent(detail.person.id)}/enable`);
            onSaved();
          })
        }
      >
        {t('person.enable', { name })}
      </button>
      <Notice error={action.error} />
    </Section>
  );
}

function DeleteSection({ detail, navigate }: { detail: Detail; navigate: (path: string) => void }) {
  const action = useAction();
  const name = detail.person.name;
  return (
    <Section title={t('person.delete', { name })} hint={t('person.deleteHint', { name })} danger>
      <button
        type="button"
        class="danger"
        disabled={action.busy}
        onClick={() =>
          void action.run(async () => {
            await stepUp();
            if (!confirm(t('person.deleteConfirm', { name }))) return;
            await api.delete(`/people/${encodeURIComponent(detail.person.id)}`);
            navigate('/admin/');
          })
        }
      >
        {t('person.delete', { name })}
      </button>
      <Notice error={action.error} />
    </Section>
  );
}

const TABS = [
  ['overview', 'person.tabOverview', ''],
  ['devices', 'person.tabDevices', '/devices'],
  ['access', 'person.tabAccess', '/access'],
  ['advanced', 'person.tabAdvanced', '/advanced'],
] as const;

function lastSeen(detail: Detail): number | null {
  const seen = detail.sessions.filter((s) => s.active).map((s) => s.lastSeenAt);
  return seen.length > 0 ? Math.max(...seen) : null;
}

function PersonHead({ detail, roles, state, reloadState, base, navigate }: { detail: Detail; roles: Role[]; state: AdminState; reloadState: () => Promise<void>; base: string; navigate: (path: string) => void }) {
  const action = useAction();
  const name = detail.person.name;
  const disabled = detail.person.disabledAt !== null;
  const own = detail.person.id === state.admin.id;
  const seen = lastSeen(detail);
  const app = state.apps.find((a) => a.id === detail.effectiveAppId);
  const viewing = state.viewAs?.personId === detail.person.id;
  return (
    <section class="panel person-head">
      <Avatar id={detail.person.id} name={name} admin={own} off={disabled} size="large" />
      <div>
        <h1>{name}</h1>
        <div class="chips">
          {disabled ? (
            <span class="chip danger">{t('person.statusDisabled')}</span>
          ) : seen === null ? (
            <span class="chip">{t('person.statusNoDevices')}</span>
          ) : (
            <span class="chip ok">{t('person.statusActive', { age: lastActive(seen) })}</span>
          )}
          {detail.roleIds.map((id) => {
            const role = roles.find((r) => r.id === id);
            return <span class={role?.permissions.includes('admin') ? 'chip strong' : 'chip'}>{role?.name ?? '?'}</span>;
          })}
          <span class="chip">{app ? t('person.usesApp', { app: app.name }) : t('person.noApp')}</span>
          <span class="chip">{t('person.added', { date: formatDay(detail.person.createdAt) })}</span>
        </div>
      </div>
      <div class="actions">
        {!disabled && !own ? (
          viewing ? (
            <>
              {/* A real link: browsers block tabs opened from script after an await, and noopener keeps the step-up token here. */}
              <a class="button" href="/" target="_blank" rel="noopener noreferrer">
                <Icon name="eye" />
                {t('viewAs.link', { name })}
              </a>
              <button
                type="button"
                disabled={action.busy}
                onClick={() => void action.run(async () => {
                  await api.delete('/view-as');
                  await reloadState();
                })}
              >
                {t('viewAs.exit')}
              </button>
            </>
          ) : (
            <button
              type="button"
              disabled={action.busy || detail.effectiveAppId === null}
              title={detail.effectiveAppId === null ? t('viewAs.noApp') : t('viewAs.hint', { name })}
              onClick={() => void action.run(async () => {
                await api.post('/view-as', { personId: detail.person.id });
                await reloadState();
              })}
            >
              <Icon name="eye" />
              {t('viewAs.start', { name })}
            </button>
          )
        ) : null}
        {!disabled ? (
          <Link href={`${base}/devices`} navigate={navigate} class="button primary">
            {own ? t('person.pair') : t('person.inviteAction')}
          </Link>
        ) : null}
      </div>
      <Notice error={action.error} />
    </section>
  );
}

function DevicesSummary({ detail, base, navigate }: { detail: Detail; base: string; navigate: (path: string) => void }) {
  const active = detail.sessions.filter((s) => s.active);
  const waiting = detail.invites.find((i) => i.status === 'live');
  return (
    <Section
      title={t('person.devices')}
      action={
        <Link href={`${base}/devices`} navigate={navigate} class="link-action">
          {t('person.manage')}
        </Link>
      }
    >
      {active.length === 0 ? <p class="muted">{t('person.noDevices')}</p> : null}
      <ul class="list">
        {active.map((s) => (
          <li class="item">
            <span class="item-icon">
              <Icon name={deviceIcon(s.userAgent)} />
            </span>
            <span class="item-body">
              <span class="item-title">
                {deviceName(s.userAgent, s.label)}
                {s.notifications ? <span class="chip accent">{t('session.notifications')}</span> : null}
              </span>
              <span class="item-meta">{t('session.lastSeen', { age: formatAge(s.lastSeenAt) })}</span>
            </span>
          </li>
        ))}
      </ul>
      {waiting ? (
        <p class="invite-box">
          <Icon name="link" />
          <span>{t('person.inviteWaiting', { date: formatDate(waiting.expiresAt) })}</span>
        </p>
      ) : null}
    </Section>
  );
}

function AccessSummary({ detail, roles, state, base, navigate }: { detail: Detail; roles: Role[]; state: AdminState; base: string; navigate: (path: string) => void }) {
  const app = state.apps.find((a) => a.id === detail.effectiveAppId);
  const overrides = new Map(detail.overrides.map((o) => [o.permission, o.effect]));
  const labels = new Map(state.modules.flatMap((m) => m.permissions.map((p) => [p.id, p.label] as const)));
  return (
    <Section
      title={t('person.tabAccess')}
      action={
        <Link href={`${base}/access`} navigate={navigate} class="link-action">
          {t('person.manage')}
        </Link>
      }
    >
      <dl class="facts">
        <dt>{t('person.app')}</dt>
        <dd>{app ? app.name : t('person.noApp')}</dd>
        <dt>{t('person.roles')}</dt>
        <dd>{detail.roleIds.length > 0 ? detail.roleIds.map((id) => roles.find((r) => r.id === id)?.name ?? '?').join(', ') : t('common.none')}</dd>
      </dl>
      <div class="summary-box">
        <span>{t('person.canDo', { name: detail.person.name })}</span>
        {detail.permissions.length > 0 ? (
          <span class="chips">
            {detail.permissions.map((p) =>
              overrides.get(p) === 'allow' ? (
                <span class="chip warn">
                  {labels.get(p) ?? p} · {t('person.override')}
                </span>
              ) : (
                <span class="chip outline">{labels.get(p) ?? p}</span>
              ),
            )}
          </span>
        ) : (
          <span class="muted small">{t('person.canNothing')}</span>
        )}
      </div>
    </Section>
  );
}

export function PersonView({
  id,
  tab,
  state,
  navigate,
  reloadState,
}: {
  id: string;
  tab: string;
  state: AdminState;
  navigate: (path: string) => void;
  reloadState: () => Promise<void>;
}) {
  const loaded = useLoad(
    () => Promise.all([api.get<PersonDetail>(`/people/${encodeURIComponent(id)}`), api.get<{ roles: Role[] }>('/roles')]),
    [id],
  );
  const reload = () => void loaded.reload();
  useOnVisible(
    useCallback(() => {
      void loaded.reload();
      void reloadState();
    }, [loaded.reload, reloadState]),
  );
  const crumb = (
    <nav class="breadcrumb" aria-label={t('nav.people')}>
      <Link href="/admin/" navigate={navigate}>
        {t('nav.people')}
      </Link>
      {loaded.data ? <span aria-hidden="true"> / {loaded.data[0].person.name}</span> : null}
    </nav>
  );
  if (!loaded.data) {
    return (
      <>
        {crumb}
        <Notice error={loaded.error} />
        {loaded.error ? null : <p class="muted">{t('common.loading')}</p>}
      </>
    );
  }
  const [detail, { roles }] = loaded.data;
  const disabled = detail.person.disabledAt !== null;
  const own = detail.person.id === state.admin.id;
  // With one app there is nothing to choose: the picker stays hidden and the roles section warns
  // about permissions the app expects instead.
  const choosesApp = state.apps.length > 1;
  const expected = choosesApp || disabled ? null : (state.apps.find((a) => a.id === detail.effectiveAppId) ?? null);
  const base = `/admin/people/${encodeURIComponent(detail.person.id)}`;
  const devices = detail.sessions.filter((s) => s.active).length;
  return (
    <>
      {crumb}
      <PersonHead detail={detail} roles={roles} state={state} reloadState={reloadState} base={base} navigate={navigate} />
      {disabled ? <p class="notice">{t('person.disabledNotice', { name: detail.person.name })}</p> : null}
      <Notice error={loaded.error} />
      <nav class="tabs" aria-label={t('person.tabsLabel', { name: detail.person.name })}>
        {TABS.map(([key, label, suffix]) => (
          <Link href={`${base}${suffix}`} navigate={navigate} current={tab === key}>
            {t(label)}
            {key === 'devices' && devices > 0 ? <span class="count">{devices}</span> : null}
          </Link>
        ))}
      </nav>
      <div key={`${detail.person.id}/${tab}`} class="stack">
        {tab === 'overview' ? (
          <div class="columns">
            <div class="column">
              <DevicesSummary detail={detail} base={base} navigate={navigate} />
            </div>
            <div class="column narrow">
              <AccessSummary detail={detail} roles={roles} state={state} base={base} navigate={navigate} />
              {!disabled && !own ? <DisableSection detail={detail} onSaved={reload} /> : null}
              {disabled ? <EnableSection detail={detail} onSaved={reload} /> : null}
              {disabled && !own ? <DeleteSection detail={detail} navigate={navigate} /> : null}
            </div>
          </div>
        ) : tab === 'devices' ? (
          <div class="columns">
            <div class="column">
              <DevicesSection detail={detail} state={state} onSaved={reload} />
            </div>
            <div class="column narrow">
              {own ? <PairSection /> : null}
              <InviteSection detail={detail} onSaved={reload} />
            </div>
          </div>
        ) : tab === 'access' ? (
          <div class="columns">
            {choosesApp ? (
              <div class="column narrow">
                <AppSection detail={detail} state={state} onSaved={reload} />
              </div>
            ) : null}
            <div class="column">
              <RolesSection detail={detail} roles={roles} isAdmin={own} expected={expected} onSaved={reload} />
            </div>
          </div>
        ) : (
          <div class="columns">
            <div class="column">
              <OverridesSection detail={detail} known={state.permissions} onSaved={reload} />
            </div>
            <div class="column narrow">
              <NameSection detail={detail} onSaved={reload} />
              <SettingsSection detail={detail} onSaved={reload} />
            </div>
          </div>
        )}
      </div>
    </>
  );
}
