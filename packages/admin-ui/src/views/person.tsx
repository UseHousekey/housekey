import { useCallback, useState } from 'preact/hooks';
import { api, createOwnPairCode, stepUp, type AdminState, type Invite, type PersonDetail, type Role } from '../api';
import { formatDate, t } from '../i18n';
import { deviceName, Link, Notice, Section, useAction, useLoad, useOnVisible } from '../ui';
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
          <li class="session">
            <div>
              <code>{o.permission}</code> <span class="badge">{o.effect === 'allow' ? t('person.allow') : t('person.deny')}</span>
            </div>
            <div class="actions">
              <button type="button" class="secondary" disabled={action.busy} onClick={() => void put(o.permission, null)}>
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
              <li class="session">
                <div>
                  <span>{inviteText(invite)}</span>
                  {invite.sessionId ? (
                    <span class="muted small">{t('person.inviteDevice', { device: deviceName(invite.sessionUserAgent, invite.sessionLabel) })}</span>
                  ) : null}
                </div>
                {invite.status === 'live' ? (
                  <div class="actions">
                    <button
                      type="button"
                      class="secondary"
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

function ViewAsSection({ detail, state, reloadState }: { detail: Detail; state: AdminState; reloadState: () => Promise<void> }) {
  const action = useAction();
  const name = detail.person.name;
  const active = state.viewAs?.personId === detail.person.id;
  const noApp = detail.effectiveAppId === null;
  return (
    <Section title={t('viewAs.start', { name })} hint={t('viewAs.hint', { name })}>
      {active ? (
        <div class="actions">
          {/* A real link: browsers block tabs opened from script after an await, and noopener keeps the step-up token here. */}
          <a class="button-link" href="/" target="_blank" rel="noopener noreferrer">
            {t('viewAs.link', { name })}
          </a>
          <button
            type="button"
            class="secondary"
            disabled={action.busy}
            onClick={() => void action.run(async () => {
              await api.delete('/view-as');
              await reloadState();
            })}
          >
            {t('viewAs.exit')}
          </button>
        </div>
      ) : (
        <>
          <button
            type="button"
            class="secondary"
            disabled={action.busy || noApp}
            onClick={() => void action.run(async () => {
              await api.post('/view-as', { personId: detail.person.id });
              await reloadState();
            })}
          >
            {t('viewAs.start', { name })}
          </button>
          {noApp ? <p class="muted small">{t('viewAs.noApp')}</p> : null}
        </>
      )}
      <Notice error={action.error} />
    </Section>
  );
}

function DisableSection({ detail, onSaved }: { detail: Detail; onSaved: () => void }) {
  const action = useAction();
  const name = detail.person.name;
  return (
    <Section title={t('person.disable', { name })} hint={t('person.disableHint')}>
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
    <Section title={t('person.delete', { name })} hint={t('person.deleteHint', { name })}>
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

export function PersonView({
  id,
  state,
  navigate,
  reloadState,
}: {
  id: string;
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
  if (!loaded.data) {
    return (
      <>
        <Link href="/admin/" navigate={navigate}>
          {t('common.back')}
        </Link>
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
  return (
    <>
      <Link href="/admin/" navigate={navigate} class="back">
        {t('common.back')}
      </Link>
      <h1>{detail.person.name}</h1>
      {disabled ? <p class="notice">{t('person.disabledNotice', { name: detail.person.name })}</p> : null}
      <Notice error={loaded.error} />
      <div class="grid" key={detail.person.id}>
        <NameSection detail={detail} onSaved={reload} />
        {choosesApp ? <AppSection detail={detail} state={state} onSaved={reload} /> : null}
        <InviteSection detail={detail} onSaved={reload} />
        <DevicesSection detail={detail} state={state} onSaved={reload} />
        {own ? <PairSection /> : null}
        <RolesSection detail={detail} roles={roles} isAdmin={own} expected={expected} onSaved={reload} />
        {!disabled && !own ? <ViewAsSection detail={detail} state={state} reloadState={reloadState} /> : null}
        {!disabled && !own ? <DisableSection detail={detail} onSaved={reload} /> : null}
        {disabled ? <EnableSection detail={detail} onSaved={reload} /> : null}
        {disabled && !own ? <DeleteSection detail={detail} navigate={navigate} /> : null}
      </div>
      <details class="advanced">
        <summary>{t('person.advanced')}</summary>
        <div class="grid">
          <OverridesSection detail={detail} known={state.permissions} onSaved={reload} />
          <SettingsSection detail={detail} onSaved={reload} />
        </div>
      </details>
    </>
  );
}
