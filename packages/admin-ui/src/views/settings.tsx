import { type AdminState, type ModuleSummary } from '../api';
import { t } from '../i18n';
import { PageHead, Section } from '../ui';

function secretState(s: ModuleSummary['secrets'][number]): string {
  if (s.set) return t('settings.secretSet');
  if (s.tooShort) return t('settings.secretTooShort');
  return s.optional ? t('settings.secretOptional') : t('settings.secretNotSet');
}

/** The instance time zone and where it comes from. */
function TimeZone({ state }: { state: AdminState }) {
  const tz = state.timeZone;
  const { zone, source } = tz;
  const text =
    tz.source === 'invalid'
      ? t('settings.timeZoneInvalid', { value: tz.rejected, zone })
      : t(source === 'variable' ? 'settings.timeZoneVariable' : source === 'setup' ? 'settings.timeZoneSetup' : 'settings.timeZoneDefault', { zone });
  return (
    <Section title={t('settings.timeZone')} hint={t('settings.timeZoneHint')}>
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
    <Section title={t('settings.secrets')} hint={t('settings.secretsHint')}>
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

export function SettingsView({ state }: { state: AdminState }) {
  return (
    <>
      <PageHead title={t('settings.heading')} hint={t('settings.hint')} />
      <TimeZone state={state} />
      <ModuleSecrets state={state} />
    </>
  );
}
