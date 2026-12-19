// Served as /_hk/boot.js and inserted by the build before an app's first script, so it runs first.
const APP_ID = /^[a-z][a-z0-9-]{1,31}$/;

const script = document.currentScript as HTMLScriptElement | null;
const appId = script?.dataset.app;

const locale = document.querySelector('meta[name="hk-runtime"]')?.getAttribute('data-locale');
if (locale) {
  try {
    localStorage.setItem('hk.locale', locale);
  } catch {
    // Storage can be unavailable (private mode); the offline page then falls back to English.
  }
}

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch((err: unknown) => {
    console.warn('housekey: service worker registration failed', err);
  });
}

// The app's base is /apps/<id>/; client routers (Blazor's NavigationManager) need the URL inside it.
if (appId && APP_ID.test(appId) && location.pathname === '/') {
  history.replaceState(history.state, '', `/apps/${appId}/${location.search}${location.hash}`);
}
