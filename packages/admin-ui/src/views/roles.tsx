import { useRef, useState } from 'preact/hooks';
import { api, type AdminState, type PersonSummary, type Role } from '../api';
import { t, tCount } from '../i18n';
import { Icon } from '../icons';
import { Avatar, Link, Notice, PageHead, Section, useAction, useLoad } from '../ui';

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

function RoleForm({
  state,
  initial,
  submitLabel,
  onSubmit,
}: {
  state: AdminState;
  initial: { name: string; permissions: string[] };
  submitLabel: string;
  onSubmit: (value: { name: string; permissions: string[] }) => Promise<unknown>;
}) {
  const [name, setName] = useState(initial.name);
  const [permissions, setPermissions] = useState(initial.permissions);
  const action = useAction();
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void action.run(() => onSubmit({ name, permissions }), t('common.saved'));
      }}
    >
      <label>
        {t('roles.name')}
        <input value={name} onInput={(e) => setName(e.currentTarget.value)} required maxLength={64} />
      </label>
      <PermissionPicker state={state} value={permissions} onChange={setPermissions} />
      <div class="form-actions">
        <button type="submit" class="primary" disabled={action.busy}>
          {submitLabel}
        </button>
        <Notice error={action.error} ok={action.ok} />
      </div>
    </form>
  );
}

function loadRolesAndPeople() {
  return Promise.all([api.get<{ roles: Role[] }>('/roles'), api.get<{ people: PersonSummary[] }>('/people')]);
}

export function RolesView({ state, navigate }: { state: AdminState; navigate: (path: string) => void }) {
  const loaded = useLoad(loadRolesAndPeople);
  const labels = new Map(state.modules.flatMap((m) => m.permissions.map((p) => [p.id, p.label] as const)));
  const [roles, people] = loaded.data ?? [null, null];
  return (
    <>
      <PageHead title={t('roles.heading')} hint={t('roles.hint')}>
        <Link href="/admin/roles/new" navigate={navigate} class="button primary">
          <Icon name="plus" />
          {t('roles.new')}
        </Link>
      </PageHead>
      <Notice error={loaded.error} />
      {!roles ? (
        <p class="muted">{t('common.loading')}</p>
      ) : roles.roles.length === 0 ? (
        <p class="muted">{t('roles.empty')}</p>
      ) : (
        <div class="table" style={{ '--cols': 'minmax(10rem, 1fr) 2fr minmax(8rem, 1fr) 1rem' }}>
          <ul>
            <li class="table-head" aria-hidden="true">
              <span>{t('roles.colRole')}</span>
              <span>{t('roles.colPermissions')}</span>
              <span>{t('roles.colPeople')}</span>
              <span />
            </li>
            {roles.roles.map((role) => {
              const holders = people!.people.filter((p) => p.roleIds.includes(role.id));
              return (
                <li>
                  <Link href={`/admin/roles/${encodeURIComponent(role.id)}`} navigate={navigate} class="table-row">
                    <strong>{role.name}</strong>
                    <span class="chips">
                      {role.permissions.length === 0 ? <span class="muted">{t('common.none')}</span> : null}
                      {role.permissions.map((p) => (
                        <span class={p === 'admin' ? 'chip strong' : 'chip'}>{labels.get(p) ?? p}</span>
                      ))}
                    </span>
                    <span class="muted">{holders.length > 0 ? holders.map((p) => p.name).join(', ') : t('roles.nobody')}</span>
                    <span class="chevron">
                      <Icon name="chevron" />
                    </span>
                  </Link>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </>
  );
}

export function NewRoleView({ state, navigate, reloadState }: { state: AdminState; navigate: (path: string) => void; reloadState: () => Promise<void> }) {
  return (
    <>
      <nav class="breadcrumb" aria-label={t('nav.roles')}>
        <Link href="/admin/roles" navigate={navigate}>
          {t('nav.roles')}
        </Link>
      </nav>
      <PageHead title={t('roles.new')} />
      <section class="panel">
        <RoleForm
          state={state}
          initial={{ name: '', permissions: [] }}
          submitLabel={t('roles.create')}
          onSubmit={async (value) => {
            const { role } = await api.post<{ role: Role }>('/roles', value);
            await reloadState();
            navigate(`/admin/roles/${encodeURIComponent(role.id)}`);
          }}
        />
      </section>
    </>
  );
}

export function RoleView({ id, state, navigate, reloadState }: { id: string; state: AdminState; navigate: (path: string) => void; reloadState: () => Promise<void> }) {
  const loaded = useLoad(loadRolesAndPeople, [id]);
  const [roles, people] = loaded.data ?? [null, null];
  const role = roles?.roles.find((r) => r.id === id);
  const holders = role ? people!.people.filter((p) => p.roleIds.includes(role.id)) : [];
  return (
    <>
      <nav class="breadcrumb" aria-label={t('nav.roles')}>
        <Link href="/admin/roles" navigate={navigate}>
          {t('nav.roles')}
        </Link>
      </nav>
      <Notice error={loaded.error} />
      {!roles ? (
        <p class="muted">{t('common.loading')}</p>
      ) : !role ? (
        <p class="notice error">{t('common.notFound')}</p>
      ) : (
        <>
          <PageHead title={role.name} hint={tCount('roles.permissionCount', role.permissions.length)} />
          <div class="columns" key={role.id}>
            <div class="column">
              <section class="panel">
                <RoleForm
                  state={state}
                  initial={role}
                  submitLabel={t('common.save')}
                  onSubmit={async (value) => {
                    await api.patch(`/roles/${encodeURIComponent(role.id)}`, value);
                    await Promise.all([loaded.reload(), reloadState()]);
                  }}
                />
              </section>
            </div>
            <div class="column narrow">
              <Section title={t('roles.heldBy')}>
                {holders.length === 0 ? <p class="muted">{t('roles.nobody')}</p> : null}
                <ul class="list">
                  {holders.map((p) => (
                    <li class="item">
                      <Avatar id={p.id} name={p.name} admin={p.id === state.admin.id} off={p.disabledAt !== null} size="small" />
                      <Link href={`/admin/people/${encodeURIComponent(p.id)}/access`} navigate={navigate}>
                        {p.name}
                      </Link>
                    </li>
                  ))}
                </ul>
              </Section>
            </div>
          </div>
        </>
      )}
    </>
  );
}
