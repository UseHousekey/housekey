import { useState } from 'preact/hooks';
import { api, type AdminState, type Role } from '../api';
import { t } from '../i18n';
import { Notice, Section, useAction, useLoad } from '../ui';

const PERMISSION = /^[a-z0-9][a-z0-9._:-]{0,63}$/;

function PermissionPicker({ known, value, onChange }: { known: string[]; value: string[]; onChange: (next: string[]) => void }) {
  const [extra, setExtra] = useState('');
  const [invalid, setInvalid] = useState(false);
  const all = [...new Set([...known, ...value])].sort();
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
      {all.map((p) => (
        <label class="check">
          <input type="checkbox" checked={value.includes(p)} onChange={(e) => toggle(p, e.currentTarget.checked)} />
          <code>{p}</code>
        </label>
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

function RoleEditor({ role, known, onSaved }: { role: Role; known: string[]; onSaved: () => void }) {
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
        <PermissionPicker known={known} value={permissions} onChange={setPermissions} />
        <button type="submit" class="primary" disabled={action.busy}>
          {t('common.save')}
        </button>
        <Notice error={action.error} ok={action.ok} />
      </form>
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
      <Notice error={roles.error} />
      {roles.data?.roles.length === 0 ? <p class="muted">{t('roles.empty')}</p> : null}
      {roles.data?.roles.map((role) => <RoleEditor key={role.id} role={role} known={state.permissions} onSaved={() => void refresh()} />)}
      <Section title={t('roles.create')}>
        <form onSubmit={submit}>
          <label>
            {t('roles.name')}
            <input value={name} onInput={(e) => setName(e.currentTarget.value)} required maxLength={64} />
          </label>
          <PermissionPicker known={state.permissions} value={permissions} onChange={setPermissions} />
          <button type="submit" class="primary" disabled={create.busy}>
            {t('roles.create')}
          </button>
          <Notice error={create.error} />
        </form>
      </Section>
    </>
  );
}
