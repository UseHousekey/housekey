/** Chrome and Edge's `beforeinstallprompt` event, which TypeScript's DOM types don't include. */
export interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<unknown>;
  readonly userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform?: string }>;
}

export interface InstallStore {
  /** The browser's install offer, kept until `install.prompt()` uses it; it works only once. */
  event: BeforeInstallPromptEvent | null;
  /** `appinstalled` fired on this page. */
  installed: boolean;
}

/**
 * Shared by `/_hk/boot.js` and every copy of the toolkit on the page (a bundled one and
 * `/_hk/client.js`): the browser offers installing once, early, often before an app's own code
 * has loaded, so the boot script keeps the offer here for the toolkit.
 */
export function installStore(): InstallStore {
  const scope = globalThis as typeof globalThis & { __housekeyInstall?: InstallStore };
  return (scope.__housekeyInstall ??= { event: null, installed: false });
}

/**
 * Whether the app offers installing itself (`"install": "own"` in its manifest's `"housekey"`
 * member, written by the build onto the boot script tag). Only then is the browser's own install
 * banner held back: an app without its own button keeps the browser's hint.
 */
export function ownInstall(): boolean {
  return typeof document !== 'undefined' && document.querySelector?.('script[data-install="own"]') != null;
}
