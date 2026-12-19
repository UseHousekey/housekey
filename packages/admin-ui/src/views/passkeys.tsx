import { useState } from 'preact/hooks';
import { addPasskey, api, type Passkey } from '../api';
import { formatDate, t } from '../i18n';
import { Notice, Section, useAction, useLoad } from '../ui';

export function PasskeysView() {
  const passkeys = useLoad(() => api.get<{ passkeys: Passkey[] }>('/passkeys'));
  const action = useAction();
  const [name, setName] = useState('');
  const list = passkeys.data?.passkeys ?? [];

  const add = async (event: Event) => {
    event.preventDefault();
    if (await action.run(() => addPasskey(name))) {
      setName('');
      await passkeys.reload();
    }
  };

  return (
    <>
      <h1>{t('passkeys.heading')}</h1>
      <p class="muted">{t('passkeys.hint')}</p>
      <Notice error={passkeys.error ?? action.error} />
      <ul class="list">
        {list.map((p) => (
          <li class="session">
            <div>
              <strong>{p.name}</strong>
              <span class="muted small">
                {t('passkeys.added', { date: formatDate(p.createdAt) })}
                {p.lastUsedAt ? ` · ${t('passkeys.lastUsed', { date: formatDate(p.lastUsedAt) })}` : ''}
              </span>
            </div>
            <div class="actions">
              <button
                type="button"
                class="danger"
                disabled={action.busy || list.length <= 1}
                title={list.length <= 1 ? t('passkeys.last') : undefined}
                onClick={() => {
                  if (!confirm(t('passkeys.removeConfirm', { name: p.name }))) return;
                  void action.run(async () => {
                    await api.delete(`/passkeys/${encodeURIComponent(p.id)}`);
                    await passkeys.reload();
                  });
                }}
              >
                {t('common.remove')}
              </button>
            </div>
          </li>
        ))}
      </ul>
      <Section title={t('passkeys.add')}>
        <form onSubmit={add} class="row">
          <label>
            {t('passkeys.name')}
            <input value={name} onInput={(e) => setName(e.currentTarget.value)} maxLength={64} required />
          </label>
          <button type="submit" class="primary" disabled={action.busy}>
            {t('passkeys.add')}
          </button>
        </form>
      </Section>
    </>
  );
}
