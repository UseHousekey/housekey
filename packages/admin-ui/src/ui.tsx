import type { ComponentChildren } from 'preact';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { ApiError } from './api';
import { describeDevice } from './device';
import { isKey, t } from './i18n';

/** Errors with a known `reason` get a translated sentence; others show the server's English message. */
export function errorText(err: unknown): string {
  if (err instanceof ApiError) {
    const reason = `reason.${err.reason}`;
    if (err.reason && isKey(reason)) return t(reason);
    if (err.code === 'network') return t('common.network');
    if (err.code === 'single_admin') return t('common.singleAdmin');
    if (err.code === 'not_found') return t('common.notFound');
    if (err.code === 'rate_limited') return t('common.rateLimited');
    if (err.code === 'view_as_read_only') return t('common.viewAsReadOnly');
    if (err.code === 'stepup_required') return t('common.stepupRequired');
    return t('common.error', { message: err.message });
  }
  return t('common.error', { message: err instanceof Error ? err.message : String(err) });
}

export function Notice({ error, ok }: { error?: unknown; ok?: string | null }) {
  if (error) return <p class="notice error" role="alert">{errorText(error)}</p>;
  if (ok) return <p class="notice ok" role="status">{ok}</p>;
  return null;
}

export function Section({
  title,
  children,
  hint,
  action,
  danger = false,
}: {
  title: string;
  children: ComponentChildren;
  hint?: string;
  /** A link or small button shown beside the heading. */
  action?: ComponentChildren;
  danger?: boolean;
}) {
  return (
    <section class={danger ? 'panel danger-zone' : 'panel'}>
      {action ? (
        <div class="panel-head">
          <h2>{title}</h2>
          {action}
        </div>
      ) : (
        <h2>{title}</h2>
      )}
      {hint ? <p class="muted small">{hint}</p> : null}
      {children}
    </section>
  );
}

/**
 * Loads data on mount, when `deps` change (clearing the old data first) and on `reload()`. Only the
 * newest request may update the state, so a slow answer for an earlier page never shows up.
 */
export function useLoad<T>(load: () => Promise<T>, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<unknown>(null);
  const latest = useRef(0);
  const reload = useCallback(async () => {
    const request = ++latest.current;
    try {
      const value = await load();
      if (request !== latest.current) return;
      setData(value);
      setError(null);
    } catch (err) {
      if (request === latest.current) setError(err);
    }
  }, deps);
  useEffect(() => {
    setData(null);
    setError(null);
    void reload();
  }, [reload]);
  return { data, error, reload };
}

/** Calls `callback` whenever the tab becomes visible again. */
export function useOnVisible(callback: () => void) {
  useEffect(() => {
    const onChange = () => {
      if (document.visibilityState === 'visible') callback();
    };
    document.addEventListener('visibilitychange', onChange);
    return () => document.removeEventListener('visibilitychange', onChange);
  }, [callback]);
}

/** Wraps an action: tracks busy state and the last error or success message. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [ok, setOk] = useState<string | null>(null);
  const run = useCallback(async (action: () => Promise<unknown>, success: string | null = null) => {
    setBusy(true);
    setError(null);
    setOk(null);
    try {
      await action();
      setOk(success);
      return true;
    } catch (err) {
      setError(err);
      return false;
    } finally {
      setBusy(false);
    }
  }, []);
  return { busy, error, ok, run };
}

export function Link({
  href,
  children,
  navigate,
  class: className,
  current,
}: {
  href: string;
  children: ComponentChildren;
  navigate: (path: string) => void;
  class?: string;
  current?: boolean;
}) {
  return (
    <a
      href={href}
      class={current ? [className, 'active'].filter(Boolean).join(' ') : className}
      aria-current={current ? 'page' : undefined}
      onClick={(event) => {
        if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey) return;
        event.preventDefault();
        navigate(href);
      }}
    >
      {children}
    </a>
  );
}

export function deviceName(userAgent: string | null, label: string | null = null): string {
  return label || describeDevice(userAgent) || t('session.unknownDevice');
}

const AVATAR_COLORS = ['#cde7dc', '#e3daf7', '#fad9c8', '#cfe3f7', '#f3d6e4', '#dfe8c4'];

/** A round initial; the admin gets the brand's sun colour, others a colour that stays the same per person. */
export function Avatar({ id, name, admin = false, off = false, size }: { id: string; name: string; admin?: boolean; off?: boolean; size?: 'small' | 'large' }) {
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  const color = admin ? '#ffc94a' : AVATAR_COLORS[hash % AVATAR_COLORS.length];
  const initial = [...name.trim()][0]?.toUpperCase() ?? '?';
  return (
    <span class={['avatar', size, off ? 'off' : null].filter(Boolean).join(' ')} style={off ? undefined : { '--avatar': color }} aria-hidden="true">
      {initial}
    </span>
  );
}

export function PageHead({ title, hint, children }: { title: string; hint?: ComponentChildren; children?: ComponentChildren }) {
  return (
    <div class="page-head">
      <div>
        <h1>{title}</h1>
        {hint ? <p>{hint}</p> : null}
      </div>
      {children ? <div class="actions">{children}</div> : null}
    </div>
  );
}

export function deviceIcon(userAgent: string | null): 'phone' | 'tablet' | 'laptop' {
  if (!userAgent) return 'laptop';
  if (/iPad|Tablet/.test(userAgent)) return 'tablet';
  if (/Mobile|Android|iPhone|iPod/.test(userAgent)) return 'phone';
  return 'laptop';
}
