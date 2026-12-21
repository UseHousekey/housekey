import { useRef, useState } from 'preact/hooks';
import { api, type AdminState, type ModuleSummary, type Role } from '../api';
import { t } from '../i18n';
import { Notice, Section, useAction, useLoad } from '../ui';

const PERMISSION = /^[a-z0-9][a-z0-9._:-]{0,63}$/;

interface PermissionGroup {
  id: string;
  name: string;
  hint?: string;
  permissions: { id: string; label: string | null; description: string | null; unknown: boolean }[];
}

/**
 * Framework permissions first, then one group per installed module that declares permissions, then
 * everything else that is in use: permissions apps expect, those of other roles, and those this role
 * had or has (left over from a removed module, or typed by hand). Only those that no module declares
 * and no app expects are tagged as undeclared.
 */
function permissionGroups(state: AdminState, seen: Iterable<string>): PermissionGroup[] {
  const modules = state.modules;
  const declared = new Set(['admin', ...modules.flatMap((m) => m.permissions.map((p) => p.id))]);
  const groups: PermissionGroup[] = [
    { id: 'hk', name: t('roles.core'), permissions: [{ id: 'admin', label: null, description: t('roles.coreAdmin'), unknown: false }] },
    ...modules.filter((m) => m.permissions.length > 0).map((m) => ({
      id: m.id,
      name: m.name,
      permissions: m.permissions.map((p) => ({ id: p.id, label: p.label === p.id ? null : p.label, description: p.description, unknown: false })),
    })),
  ];
  const fromApps = new Set(state.apps.flatMap((a) => a.permissions));
  const other = [...new Set([...state.permissions, ...seen])].filter((p) => !declared.has(p)).sort();
  if (other.length > 0) {
    groups.push({
      id: 'other',
      name: t('roles.other'),
      hint: t('roles.otherHint'),
      permissions: other.map((id) => ({ id, label: null, description: null, unknown: !fromApps.has(id) })),
    });
  }
  return groups;
}

function PermissionPicker({ state, value, onChange }: { state: AdminState; value: string[]; onChange: (next: string[]) => void }) {
  // Every permission this editor has shown stays listed until the page reloads, also once unticked.
  const seen = useRef(new Set<string>());
  for (const p of value) seen.current.add(p);
  const [extra, setExtra] = useState('');
  const [invalid, setInvalid] = useState(false);
  const toggle = (p: string, on: boolean) => onChange(on ? [...value, p].sort() : value.filter((v) => v !== p));
  const addExtra = () => {
    const p = extra.trim();
    // Checked here rather than with a pattern attribute, which would block saving the whole role.
    setInvalid(p !== '' && !PERMISSION.test(p));
    if (!PERMISSION.test(p)) return;
    if (!value.includes(p)) onChange([...value, p].sort());
    setExtra('');
  };
  return (
    <fieldset class="permissions">
      <legend>{t('roles.permissions')}</legend>
      {permissionGroups(state, seen.current).map((group) => (
        <div class="permission-group" data-group={group.id}>
          <h3>{group.name}</h3>
          {group.hint ? <p class="muted small">{group.hint}</p> : null}
          {group.permissions.map((p) => (
            <label class="check permission">
              <input type="checkbox" checked={value.includes(p.id)} onChange={(e) => toggle(p.id, e.currentTarget.checked)} />
              <span>
                {p.label ? <strong>{p.label} </strong> : null}
                <code>{p.id}</code>
                {p.unknown ? <span class="tag warn">{t('roles.unknown')}</span> : null}
                {p.description ? <span class="muted small description">{p.description}</span> : null}
              </span>
            </label>
          ))}
        </div>
      ))}
      <div class="row">
        <label>
          {t('roles.addPermission')}
          <input
            value={extra}
            aria-invalid={invalid}
            onInput={(e) => setExtra(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                addExtra();
              }
            }}
          />
        </label>
        <button type="button" class="secondary" onClick={addExtra}>
          {t('roles.add')}
        </button>
      </div>
      {invalid ? <p class="notice error">{t('roles.invalidPermission')}</p> : null}
    </fieldset>
  );
}

function RoleEditor({ role, state, onSaved }: { role: Role; state: AdminState; onSaved: () => void }) {
  const [name, setName] = useState(role.name);
  const [permissions, setPermissions] = useState(role.permissions);
  const action = useAction();
  const save = (event: Event) => {
    event.preventDefault();
    void action.run(async () => {
      await api.patch(`/roles/${encodeURIComponent(role.id)}`, { name, permissions });
      onSaved();
    }, t('common.saved'));
  };
  return (
    <Section title={role.name}>
      <form onSubmit={save}>
        <label>
          {t('roles.name')}
          <input value={name} onInput={(e) => setName(e.currentTarget.value)} required maxLength={64} />
        </label>
        <PermissionPicker state={state} value={permissions} onChange={setPermissions} />
        <button type="submit" class="primary" disabled={action.busy}>
          {t('common.save')}
        </button>
        <Notice error={action.error} ok={action.ok} />
      </form>
    </Section>
  );
}

function secretState(s: ModuleSummary['secrets'][number]): string {
  if (s.set) return t('roles.secretSet');
  if (s.tooShort) return t('roles.secretTooShort');
  return s.optional ? t('roles.secretOptional') : t('roles.secretNotSet');
}

/** The instance time zone and where it comes from. */
function TimeZone({ state }: { state: AdminState }) {
  const tz = state.timeZone;
  const { zone, source } = tz;
  const text =
    tz.source === 'invalid'
      ? t('roles.timeZoneInvalid', { value: tz.rejected, zone })
      : t(source === 'variable' ? 'roles.timeZoneVariable' : source === 'setup' ? 'roles.timeZoneSetup' : 'roles.timeZoneDefault', { zone });
  return (
    <Section title={t('roles.timeZone')} hint={t('roles.timeZoneHint')}>
      <p data-time-zone={zone} data-source={source}>
        {text}
      </p>
    </Section>
  );
}

/** Whether each module secret is set; the server never sends the values. Hidden when no module declares one. */
function ModuleSecrets({ state }: { state: AdminState }) {
  const modules = state.modules.filter((m) => m.secrets.length > 0);
  if (modules.length === 0) return null;
  return (
    <Section title={t('roles.secrets')} hint={t('roles.secretsHint')}>
      {modules.map((m) => (
        <div class="permission-group" data-module={m.id}>
          <h3>{m.name}</h3>
          <ul class="secrets">
            {m.secrets.map((s) => (
              <li data-secret={s.id}>
                <code>{s.id}</code>
                <span class={s.set || (s.optional && !s.tooShort) ? 'tag' : 'tag warn'}>{secretState(s)}</span>
                <span class="muted small description">{s.description}</span>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </Section>
  );
}

export function RolesView({ state, reloadState }: { state: AdminState; reloadState: () => Promise<void> }) {
  const roles = useLoad(() => api.get<{ roles: Role[] }>('/roles'));
  const [name, setName] = useState('');
  const [permissions, setPermissions] = useState<string[]>([]);
  const create = useAction();
  const refresh = async () => {
    await roles.reload();
    await reloadState();
  };
  const submit = async (event: Event) => {
    event.preventDefault();
    if (await create.run(() => api.post('/roles', { name, permissions }))) {
      setName('');
      setPermissions([]);
      await refresh();
    }
  };
  return (
    <>
      <h1>{t('roles.heading')}</h1>
      <p class="muted">{t('roles.hint')}</p>
      <ModuleSecrets state={state} />
      <TimeZone state={state} />
      <Notice error={roles.error} />
      {roles.data?.roles.length === 0 ? <p class="muted">{t('roles.empty')}</p> : null}
      {roles.data?.roles.map((role) => <RoleEditor key={role.id} role={role} state={state} onSaved={() => void refresh()} />)}
      <Section title={t('roles.create')}>
        <form onSubmit={submit}>
          <label>
            {t('roles.name')}
            <input value={name} onInput={(e) => setName(e.currentTarget.value)} required maxLength={64} />
          </label>
          <PermissionPicker state={state} value={permissions} onChange={setPermissions} />
          <button type="submit" class="primary" disabled={create.busy}>
            {t('roles.create')}
          </button>
          <Notice error={create.error} />
        </form>
      </Section>
    </>
  );
}
