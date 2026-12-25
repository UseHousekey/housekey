# App contract

An app is a folder of static files with an `index.html` and a standard web app manifest. It can be written in anything that produces static files: plain HTML and JavaScript, a Vite build, Blazor WebAssembly, and so on. The [starter](https://github.com/UseHousekey/housekey-starter) comes with one example app, Full house (`apps/full-house`: TypeScript, Vite and Three.js, with its `house` module), which uses live updates, notifications and a daily job. A smaller example is the notes app in this repository, `examples/apps/notes` (TypeScript, Vite, plain DOM), which talks to the example notes module; the examples below come from it.

**Build one app.** It shows or hides pages per person based on their permissions, and adapts its look with their settings. An instance normally has one app that everyone in the household uses, and every signed-in person gets it without the admin assigning anything (see [One app for everyone](#one-app-for-everyone)). Serving [several apps](#several-apps-advanced), with the admin assigning who gets which, is an optional, advanced setup.

## One app for everyone

`/api/me` ([below](#who-is-signed-in-get-apime)) carries everything an app needs to look and behave differently per person, so one app can serve the whole household:

- **Name** (`person.name`): greet the person, label their things.
- **Permissions** (`permissions`, or `can()` in the toolkit): show a page, tile or button only to people who may use it. The admin grants permissions through roles.
- **Settings** (`settings`): a free-form JSON object the admin edits per person (person page → **Advanced** → **Settings (JSON)**, at most 8 KB). Your app decides which keys it reads. Treat every value as untrusted input: check its type, fall back to a default, and render strings as text.

A pattern that works well:

- **Build the menu from the permissions.** Give each page the permission it needs (a shopping page needs `shopping.read`, a chores page `chores.read`) and show only the pages whose permission is in `/api/me`.
- **Separate "may see" from "may change".** Show a page with its `.read` permission and its edit controls with `.write`, so the admin can give someone a page to look at without letting them change it.
- **Rebuild the menu when rights may have changed.** On a `403 forbidden`, and when the app comes back to the foreground (`visibilitychange`), fetch `/api/me` again (`me({ refresh: true })`) and rebuild the menu.
- **Use settings for presentation, never for rights.** Settings suit things like a simple mode or the start page; what someone may see or do comes only from their permissions.
- **Hiding a page is tidiness, not security.** App files are public, and the module behind every API checks the permission on the server anyway.
- **Start from a cached menu.** Keep the last response's person id and permissions (not names, settings-driven content or module data) in `localStorage`, and draw only the menu from them straight away; when the fresh `/api/me` arrives, rebuild the menu and drop the cache if the person id differs. On a shared device the next person may briefly see the previous person's menu, which is harmless because hiding a page is not security. The app starts fast and still shows its menu offline.

The starter's Full house does this on a small scale. Everyone sees the same house, with a window for each person; the invite button and **Make it yours** appear only with the `admin` permission, **Ask today’s question** only with `house.ask` or `admin`, and the person's settings switch on a simple mode (larger text, one large Answer button, no menu):

![Full house on two phones in the evening, with a lit window for each of Alice, Bob and Grandma. Alice is the admin; she has answered today's question and reads her answer and Bob's, with a menu button at the top. Grandma has no role and simple mode: larger text, an answer field and one large Answer button, no menu; the other answers wait until she gives hers.](images/hero.webp)

The notes example in this repository does the same in a few lines: it greets the person by name, shows the editor only with `notes.write`, shows a **Manage the household** tile only with the `admin` permission, and switches to a simple mode (larger text, no dates, no delete or sign-out buttons) when the person's settings contain `"simpleMode": true`:

```ts
const who = await me();
const simple = who.settings.simpleMode === true;
document.body.classList.toggle('simple', simple);
if (can('admin')) showHouseholdTile();
if (can('notes.write')) showEditor();
```

Document the settings keys your app understands, so the admin knows what to type.

## Folder layout

```
my-app/
  index.html             entry page (required)
  manifest.webmanifest   web app manifest with a "housekey" member (required; any name when index.html links it)
  icon-512.png           the icons the manifest lists
  join.html              optional template for the join page (see Join page)
  welcome.html           optional template for the welcome page (see Welcome page)
  ...                    any other static files
```

List the folder in your instance's `housekey.apps.json` (paths are relative to that file):

```json
{ "apps": ["apps/full-house/dist"] }
```

Use forward slashes and paths relative to the file; the build rejects absolute paths and backslashes, because the deploy build runs on Linux.

The build copies everything except `index.html`, `join.html` and `welcome.html` to `/apps/<id>/`; the framework serves those three itself. Files ending in `.br` or `.gz` are skipped when the uncompressed file is also there (Cloudflare compresses files itself). A file over 25 MiB, or more than 20 000 files in total, fails the build.

**App folders are public.** Anyone can download the files under `/apps/<id>/`. Never put secrets or personal data in an app.

## The web app manifest

Each app has a standard [web app manifest](https://developer.mozilla.org/docs/Web/Manifest), with Housekey's own fields in a `"housekey"` member. Browsers ignore members they don't know, so the file stays a valid manifest.

```json
{
  "name": "Notes",
  "short_name": "Notes",
  "icons": [
    { "src": "icon-512.png", "sizes": "512x512", "type": "image/png" },
    { "src": "maskable-512.png", "sizes": "512x512", "type": "image/png", "purpose": "maskable" }
  ],
  "theme_color": "#2554d9",
  "background_color": "#ffffff",
  "housekey": {
    "id": "notes",
    "permissions": ["notes.read"]
  }
}
```

Link it from `index.html` as usual:

```html
<link rel="manifest" href="manifest.webmanifest">
```

The build reads the file the first `<link rel="manifest">` points to, relative to the app folder (a root-absolute `/manifest.webmanifest`, as Vite writes with its default base, counts from the app folder too). Without a link it reads `manifest.webmanifest`, else `manifest.json`, from the folder root. Without either the build stops. It prints which file it read for each app, for example `notes: manifest manifest.webmanifest (linked from index.html)`. The link itself is removed from the served page, because the framework links its own manifest (see [What the framework serves](#what-the-framework-serves)).

### Standard members

| Member | Required | Rule |
|---|---|---|
| `name` | yes | Name shown when installed, at most 200 characters. When missing, `short_name` is used |
| `short_name` | no | Name on the home screen; 12 characters or fewer recommended (the build warns) |
| `description` | no | Shown when installing, where the browser shows a description; also shown to the admin when the `"housekey"` member has none. A value that is not text or is over 200 characters is ignored with a warning |
| `icons` | yes | See [Icons](#icons) |
| `theme_color` | yes | `#rrggbb` or `#rgb`; other CSS colour forms (names, `rgb()`) are a build error |
| `background_color` | yes | `#rrggbb` or `#rgb`; also the background of the framework's join page (and of the welcome page, see [Welcome page](#welcome-page)) |

Every other member, such as `id`, `start_url`, `scope`, `display`, `orientation`, `lang`, `screenshots` or `shortcuts`, is ignored without a warning: the framework serves its own manifest, and keeps `id`, `start_url`, `scope` and `display` the same for every app. In particular the manifest's own `id` (Blazor's template has `"id": "./"`) is not the Housekey app id.

### Housekey's fields

The `"housekey"` member is strict: unknown keys in it are a build error.

| Field | Required | Rule |
|---|---|---|
| `id` | yes | `^[a-z][a-z0-9-]{1,31}$`, unique across the instance; the app lives at `/apps/<id>/` |
| `permissions` | no | The minimum permissions someone needs for the app to be useful (see below) |
| `join` | no | Greeting text and image of the join page, and whether it names the app; see [Join page](#join-page) |
| `welcome` | no | The welcome page's look, when this is the default app; see [Welcome page](#welcome-page) |
| `previewName` | no | `true` shows the invited person's name in link previews; see [Link previews](#link-previews) |
| `install` | no | `"own"` when the app offers installing itself: the browser's own install banner is then held back; see [Adding the app to the home screen](#adding-the-app-to-the-home-screen) |
| `description` | no | Shown only to the admin (person page, for example when choosing between [several apps](#several-apps-advanced)); never served to browsers. When missing, the standard `description` is used |

List in `permissions` only the **minimum** a person needs for the app to be useful at all, not the permission of every page. The admin section warns on the page of each person who lacks one of them, so listing every page's permission would put a warning on almost everyone's page. The notes example lists `notes.read` and hides its write controls for people without `notes.write`.

### Icons

- Entries in `icons` with purpose `any` (or no `purpose`) are candidates for the app icon, entries with `maskable` (also `"any maskable"`) for the maskable icon. Entries that are only `monochrome` are ignored.
- An icon must be a square PNG of at least 512 × 512 px. The build reads the size from the PNG itself, so a wrong `sizes` value (or `any`) does no harm. When several qualify, the largest is used. Smaller PNG icons, such as the usual 192 px one, and entries that are not PNG (a file whose name doesn't end in `.png`, such as an SVG or `favicon.ico`: iPhones need PNG) are skipped silently when a usable icon exists; non-square PNGs are skipped with a warning. Entries without a text `src` are skipped with a warning.
- Without a usable app icon the build stops. Without a usable maskable icon the served manifest has none (the build warns when the manifest listed one that can't be used).
- `src` is relative to the manifest file, as in a browser (a root-absolute `src` counts from the app folder). It must stay inside the folder, has no `?` or `#`, and must match a file exactly, including upper and lower case. A listed file that doesn't exist stops the build.
- **Apple touch icon.** iPhones take the home screen icon from `<link rel="apple-touch-icon">` in the page, not from the manifest. The build reads those links in `index.html` and uses the smallest square PNG of at least 180 px (iOS shows 180 × 180). Give it an opaque background: iOS fills transparent areas with black. Without a usable link it uses the app icon.

### What the framework serves

The framework links its own, cookie-free manifest at `/manifest/<id>.webmanifest`, generated from these fields: `name`, `short_name`, the standard `description` (never the `"housekey"` one), `theme_color`, `background_color` and the two icons, always with `id: "/"`, `start_url: "/"`, `scope: "/"` and `display: "standalone"`. The shared id and start URL keep a person's installed app working when the admin gives them a different app. The app's own manifest file is published with the other files, but no page links it.

### Moving from app.json

Earlier versions read an `app.json` file. The build now stops with an error when an app folder has `app.json` but no manifest. To move an app:

1. Create `manifest.webmanifest` next to `index.html` (in `public/` for Vite, `wwwroot/` for Blazor): `name` stays `name`, `shortName` becomes `short_name`, `themeColor` becomes `theme_color`, `backgroundColor` becomes `background_color`, `icon` becomes `{ "src": "…" }` in `icons` and `maskableIcon` becomes `{ "src": "…", "purpose": "maskable" }` there.
2. Put `id`, `permissions` and `description` in its `"housekey"` member.
3. Link it from `index.html`: `<link rel="manifest" href="manifest.webmanifest">`.
4. If you had an `appleTouchIcon`, link it: `<link rel="apple-touch-icon" href="apple-touch-icon.png">`.
5. Delete `app.json` (the build warns while it is still there).

## Join page

The join page (`/join/<token>`) holds the invite token, so the framework renders it and no app code ever runs on it. An app can dress it in two ways: declaratively through the `"housekey"` member, or with a `join.html` template. Either way the framework keeps the Join form, the notice for in-app browsers ("This link is open inside another app…") and the notice that the device is signed in as someone else.

Without any options the page shows the built-in "Hi {name}" greeting, with the app's icon, name and colours.

### Greeting and image

```json
"housekey": {
  "id": "family",
  "join": {
    "text": { "en": "Welcome to the Smith family app, {name}!", "nl": "Welkom in de app van de familie Smith, {name}!" },
    "image": "join-logo.png"
  }
}
```

- `text` replaces the "Hi {name}" greeting at the top of the page. It is one text, or an object with a text per language; `en` is required and used for every language without its own text. The page language is the instance language (`LOCALE`), not the visitor's browser language. At most 200 characters per text. `{name}` is the only placeholder and becomes the invited person's name. Braces are allowed only as `{name}`, written exactly like that; any other brace is a build error, which catches typos such as `{naam}`, `{ name }` or `{{name}}` (that form is for `join.html`). The text is plain text: everything, the name included, is escaped.
- `image` is an optional picture or logo shown under the app's icon and name: a PNG in the app folder (the path is relative to the manifest, like icons, and matches upper and lower case exactly), 64 to 4096 px wide and high. It does not need to be square.
- `showName` set to `false` leaves the app's name out of the page and out of [link previews](#link-previews), for example when your greeting already says enough. The app's icon stays. Without it, or with `true`, the name is shown.

The starter's Full house sets both: "Your window is ready, {name}. Join, and your light comes on." and a picture of the house.

<img src="images/join-phone.webp" width="240" alt="The join page of Full house on a phone: the app's icon and name, a picture of the house, &quot;Your window is ready, Grandma. Join, and your light comes on.&quot;, a short explanation and a Join button in the app's colour">

### join.html

For a page of your own design, put a `join.html` next to `index.html` in the built app folder (with Vite, in `public/`, which Vite copies unchanged; with Blazor, in `wwwroot/`):

```html
<!doctype html>
<html lang="en">
<head>
<link rel="stylesheet" href="join.css">
</head>
<body>
<main class="card">
  <img src="logo.png" alt="">
  <h1>Hi {{name}}</h1>
  <p>This is the Smith family app. Tap Join below to start.</p>
  {{join}}
</main>
</body>
</html>
```

- `{{name}}` becomes the invited person's name, escaped. It may stand anywhere in text, but not in attributes.
- `{{join}}` becomes the framework's block: the notices and the Join button. It must appear exactly once, directly inside a block element such as `<div>`, `<main>`, `<section>` or `<li>`, and not inside `<p>`, a heading, a link, `<details>`, `<table>` or a `hidden` element.
- The build parses the template with an HTML parser and serves what it checked, re-serialised. Allowed are text, headings, paragraphs, lists, tables, `<div>`, `<section>` and similar elements, links, `<img>`, `<picture>`, `<link rel="stylesheet">` and `<style>`. Rejected, with an error naming the file: `<script>`, `<noscript>`, `<template>`, event handler attributes (`onclick=` and the like), `style=""` attributes, `javascript:` and other links that are not `http`, `https`, `mailto` or `tel` (also when written with entities, mixed case or spaces), `<form>`, `<input>`, `<button>`, `<iframe>`, `<object>`, `<embed>`, `<base>`, `<meta http-equiv>` (it could refresh or redirect the page), inline `<svg>` (use `<img src="logo.svg">`), video and audio, and any element or attribute not on the list.
- Images and stylesheets must be files in the app folder: relative paths (or `/apps/<id>/…`) are rewritten to `/apps/<id>/…`, and a missing file is a build error. A path starting with `/` means the site root, as in a browser, so `/logo.png` is an error; write `logo.png` or `/apps/<id>/logo.png`. Links (`<a href>`) may also point to other sites or to `/`.
- Inside a `<style>` element, `url(…)` and `@import` are not rewritten: CSS there resolves against the page's own address, not the app folder. Write the full path, `url(/apps/<id>/logo.png)`, or put the rule in a linked stylesheet, where relative paths work. Other sites and `data:` URLs are a build error in `<style>` and a warning in a linked stylesheet, because the page's policy blocks them.
- The framework adds `rel="noopener noreferrer"` and `referrerpolicy="no-referrer"` to every link (replacing your own `rel`), so no page the template links to receives the invite link.
- `<title>`, `<meta charset>` and `<meta name="viewport">` are dropped; the framework sets them, and replaces `<html lang>` with the instance language. Comments are dropped.
- Class names and ids starting with `hk-`, and `.hk-`/`#hk-` selectors in the template's `<style>` and linked stylesheets, are rejected, so template styles don't clash with the framework's blocks by accident. This is not a protection: see below. Setting the framework's colour variables (`--hk-accent` and the like) is fine.
- With `join.html`, `join.image` is not shown (the build warns). `join.text` and `join.showName` still apply to link previews; the page itself names the app only if your template does.

The page is served with its own policy:

```
default-src 'none'; script-src <origin>/_hk/clear.js; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none';
style-src <origin>/_hk/hk.css <origin>/_hk/theme/<id>.css <origin>/apps/<id>/ <hashes of the template's style elements>;
img-src <origin>/_hk/icon.svg <origin>/apps/<id>/; font-src <origin>/apps/<id>/
```

So the only script that runs is the framework's `/_hk/clear.js` (see [Storing data on the device](#storing-data-on-the-device)), styles, images and fonts come only from the framework's stylesheet and the app's own folder (a `url()` or `@import` to another site is blocked), and the only form posts to this site. The headers of the built-in page stay: `Referrer-Policy: same-origin`, `X-Robots-Tag: noindex`, `Cache-Control: no-store`.

**What CSS can still do.** The framework's blocks keep their position in the page and are styled with `!important` rules that override ordinary template CSS, but CSS can always hide a part of a page, for example by hiding the element around `{{join}}`. That only hides the notices from the people the app's own author invites, and the author's app code already runs with those people's sessions, so the framework doesn't try to prevent it.

### Link previews

Chat apps fetch a link to show a preview. The join page carries Open Graph tags for that:

- `og:title`: "Invitation to {app name}" (in the instance language), or just "Invitation" with `"showName": false` in `join`;
- `og:description`: the join text with `{name}` taken out and the spaces and punctuation around it tidied ("Welcome to the Smith family app, {name}!" becomes "Welcome to the Smith family app!"), or a generic sentence without a text. Write the text so it still reads well without the name;
- `og:image`: the app icon, as an absolute URL. App files load without a cookie, so preview services can fetch it.

**The person's name stays out of the preview by default**, because a preview in a group chat is seen by everyone in it. To include it, set `"previewName": true` in the `"housekey"` member: the title becomes "Invitation for {name} to {app name}" ("Invitation for {name}" with `"showName": false`) and the description the filled-in text. The page `<title>` is always "Join". There is no `og:url`, so the preview never repeats the invite link.

Fetching the page never uses up the invite: only pressing Join does (a `POST`). A preview fetch, by WhatsApp, iMessage, Telegram, Slack, Discord or anything else, shows the same page as a browser and leaves the link working.

## Welcome page

People and devices without a session get the welcome page at `/`. It is public, and in an installed iPhone app it shows the field for a pairing code (see [Pairing an installed iPhone app](#pairing-an-installed-iphone-app)).

By default it shows nothing of your apps: "Welcome. This is a private site…". The default app (or the only app) can give it its look by setting a `welcome` object in its `"housekey"` member, or by having a `welcome.html`:

```json
"housekey": {
  "id": "family",
  "welcome": { "text": "The Smith family app. Ask us for an invite link." }
}
```

- With `welcome`, the page shows the app's icon, name and colours. `text` replaces the built-in explanation (same rules as `join.text`, but without placeholders or braces: a visitor has no name). `image` works as on the join page; there is no `showName` here. `"welcome": {}` takes only the look.
- `welcome.html` follows the same rules as `join.html` and gets the same policy; with it, `welcome.text` and `welcome.image` are not shown (the build warns). Its placeholders are `{{pair}}`, where the framework puts the pairing form, and `{{admin}}`, where it puts one quiet line, "Admin? Sign in with your passkey", linking to `/admin/`; both are optional, may appear at most once and stand where `{{join}}` may. Without them the framework adds the form and the line at the end of the page. The admin line is hidden where the pairing form shows. The form is only sent to iPhones and iPads and only shows in their installed app (or after a wrong code), so the rest of the template is what browsers and other devices see.
- An app that is not the default app (with several apps and no `"defaultApp"`, there is none) doesn't change the welcome page.
- The page keeps `noindex`, so search engines don't list it.

**Keep it vague.** Anyone who opens your address sees this page. "The Smith family app" is fine; leave out members' names, your address and photos.

## Paths and the base URL

- The app lives at `/apps/<id>/`. The build sets `<base href="/apps/<id>/">` in `index.html`, replacing any existing `<base>`; it warns when that base was anything other than `/` or `./`, the defaults of the usual templates.
- Use **relative URLs** for your own files (`app.js`, `img/logo.png`). The build warns about root-absolute `src`/`href` values other than `/`, `/apps/<id>/…`, `/_hk/…`, `/api/…` and `/manifest/…`.
- Call APIs with **root-absolute URLs**: `/api/me`, `/api/<module>/...`.
- The build reads your `<link rel="manifest">` and `<link rel="apple-touch-icon">` (see [The web app manifest](#the-web-app-manifest)) and replaces them with the framework's. Don't add your own `theme-color`, `apple-mobile-web-app-capable`, `apple-mobile-web-app-title` or `mobile-web-app-capable`; the build replaces them too, with a warning. `apple-mobile-web-app-status-bar-style` and `apple-touch-startup-image` are yours and are kept.
- Don't register a service worker; the framework owns `/sw.js` (the build warns when `index.html` or a script calls `serviceWorker.register`).
- `index.html` must have a `<head>` element (the build fails without one).
- The build inserts, right after `<meta charset>` (or at the start of `<head>`, or before a script that comes earlier): `<base>`, the manifest link, `theme-color`, the Apple touch icon and web-app tags, and a placeholder that becomes `<meta name="hk-runtime" data-locale="en" data-view-as="0">` per request. `<script src="/_hk/boot.js">` goes before your first script. The rest of the file is left as it is.
- The entry page is sent with `Content-Security-Policy: object-src 'none'; base-uri 'self'; frame-ancestors 'none'` and `X-Frame-Options: DENY`; add stricter rules in a `<meta http-equiv>` if you like. Every other file the app ships is sent with `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY` and the same policy, so no page can be framed, not even by the app itself (all apps share one origin, so allowing same-origin framing would let one app frame another).
- When opened at `/`, the framework changes the visible URL to `/apps/<id>/` before your code runs. Client-side routes under `/apps/<id>/...` load the entry page on reload.
- A script, style or `fetch()` request for a file that doesn't exist returns a JSON 404; a page navigation under `/apps/<id>/` returns the entry page.

## Who is signed in: `GET /api/me`

```json
{
  "person": { "id": "k3J…", "name": "Grandma" },
  "permissions": ["notes.read", "notes.write"],
  "settings": {},
  "app": { "id": "notes", "version": "9f2c…" },
  "locale": "en",
  "viewAs": null
}
```

- `settings` is a JSON object the admin edits per person. Apps can read it but not change it in v1.
- `app` is the app the person gets. With one app that is always that app. With [several apps](#several-apps-advanced) it is the app assigned to them while it is in the build, else the default app. It is `null` only when no app applies: the build has no apps, or there are several apps, no default and no assigned app in the build; an app page normally never sees that, because the person gets the "no app yet" page instead.
- `viewAs` is `{ "adminName": "…" }` while the admin views the app as this person. Writes are refused during that time.

### View-as

When the admin views the app as someone, your app runs exactly as for that person: `/api/me` describes them and module APIs act as them, but every request other than `GET`/`HEAD` is refused with `view_as_read_only` (403), including pairing codes. This lasts until the admin stops viewing, not on a timer. When `me().viewAs` is set, hide or disable your write UI, and show a friendly message for `view_as_read_only` instead of a generic failure. The page's runtime tag has `data-view-as="1"` and the response carries `X-Hk-View-As: 1`. `/_hk/boot.js` shows a fixed banner at the top of the page with a link back to the admin section, where the admin stops viewing.

The banner must not hide your content. By default `/_hk/boot.js` adds the banner height to the `padding-top` of `<body>`, which is enough for normal flow layouts. It also sets the CSS variable `--hk-banner-height` on `<html>` (unset outside view-as): give fixed or sticky headers `top: var(--hk-banner-height, 0px)`. A layout that handles the offset itself (for example a full-height app shell) opts out of the body padding with `<meta name="hk-banner" content="manual">` and uses the variable. When view-as ends, the page reloads the next time it becomes visible. Signing out is refused during view-as too: `signOut()` throws a `HousekeyError` with code `view_as_read_only` and changes nothing, so show the same read-only message.

## Errors

All API errors are JSON: `{ "error": "<code>", "reason"?: "<detail code>", "message"?: "…" }`. `message` is English text for developers; show your own text based on `error` (and `reason`, where present: a stable code for one specific cause, such as `name_required` with `invalid_body`).

| Code | Status | Meaning |
|---|---|---|
| `unauthenticated` | 401 | Not signed in |
| `revoked` | 401 | This device's access was revoked |
| `forbidden` | 403 | Missing permission |
| `bad_origin` | 403 | Cross-site request |
| `stepup_required` | 403 | Admin API only: step-up missing or expired |
| `single_admin` | 409 | Admin API only: the change would make a second admin or leave none |
| `view_as_read_only` | 403 | Write attempted while the admin views as this person |
| `not_found` | 404 | Unknown route or item |
| `payload_too_large` | 413 | Body too large |
| `unsupported_media_type` | 415 | Body is not JSON |
| `invalid_body` | 400 | Malformed JSON or an invalid value (see `message`) |
| `rate_limited` | 429 | Too many attempts; see `Retry-After` |
| `setup_required` | 503 | The instance isn't set up yet |
| `module_unconfigured` | 503 | The module behind this API is missing a secret on the server; the admin section shows which under House settings. Other APIs keep working |
| `upstream_unavailable` | 502 | A remote module's service can't be reached or gave an answer Housekey doesn't pass on |
| `upstream_timeout` | 504 | A remote module's service didn't answer in time |
| `internal` | 500 | Server error |

Modules may return their own codes.

## Client toolkit

Apps with a bundler, such as the Vite apps in your npm workspaces, list `@housekey/client` in their `dependencies` as `"*"`, import it and get it bundled. The `"*"` makes them use the version in the instance's own `package.json`, which lists every `@housekey` package, so an update changes only that file. Apps built elsewhere load the same toolkit from the server at `/_hk/client.js`, an ES module.

A plain script needs nothing else:

```html
<script type="module">
  import { me, api } from '/_hk/client.js';
</script>
```

With TypeScript and Vite, copy `client.d.ts` from the `@housekey/client` package (`packages/client/client.d.ts` in the repository) into your app as `src/housekey-client.d.ts`, map the URL to it in `tsconfig.json`, keep it out of the bundle, and import it statically:

```jsonc
// tsconfig.json
{ "compilerOptions": { "paths": { "/_hk/client.js": ["./src/housekey-client.d.ts"] } } }
```

```ts
// vite.config.ts
export default defineConfig({ base: './', build: { rollupOptions: { external: ['/_hk/client.js'] } } });

// src/main.ts
import { me, api } from '/_hk/client.js';
```

Use one variant per page: a bundled copy and `/_hk/client.js` keep separate state (separate `me()` caches, and `instanceof HousekeyError` only matches errors of its own copy).

```ts
import { me, can, api, signOut, pairing, install, onAppChange, live, push } from '@housekey/client';

onAppChange();                     // once, at startup
const who = await me();            // cached per page; me({ refresh: true }) to refetch
if (can('notes.write') && !who.viewAs) { /* show edit UI */ }

const { notes } = await api<{ notes: Note[] }>('notes');          // GET /api/notes
await api('notes', '', { json: { body: 'Milk' } });               // POST /api/notes
await api('notes', `/${id}`, { method: 'PUT', json: { body } });  // PUT /api/notes/<id>
```

| Function | Behaviour |
|---|---|
| `me(opts?)` | Fetches `/api/me` (type `MeResponse`, also exported as `Me`), cached per page. |
| `can(permission)` | Checks the cached permissions. Throws `HousekeyError` `not_ready` (status 0) until `me()` has resolved. |
| `onMeChange(fn)` | Calls `fn` with the new `me()` answer whenever it differs from the one before for the same person: the admin gave a role or took one away, changed a permission, a setting or the name. While a listener is registered the page keeps its live connection open, also without a topic, and fetches `/api/me` again each time that connection is re-established, which the server does after every admin change. So a change reaches the open app within about a second, even for someone who had no permissions and subscribed to nothing yet. Redraw what depends on the person; `can()` already answers with the new permissions. A different person behind the session (view-as started or ended in another tab, another sign-in) is never reported: the page clears the app caches and reloads instead. Returns a function that stops it. A connection without topics costs little on Cloudflare: it hibernates and its pings are answered without waking the Durable Object, apart from the alarm every 5 minutes that checks the sessions while sockets are open. |
| `api(module, path?, init?)` | Fetches `/api/<module><path>`. `path` is `""` or starts with `/`, may carry a query string (`api('notes', '/?limit=20')`) and must stay under `/api/<module>/`; encode parameters with `encodeURIComponent`. `init` is `fetch` options plus `json`, a value sent as the JSON body; with `json` and no `method` it POSTs. Resolves with the parsed JSON, or `undefined` for 204. Always returns a promise: invalid arguments (a bad module id, a path that leaves the module, `json` with GET or HEAD) reject with a `TypeError`, failures with a `HousekeyError`. On `revoked` it shows the framework's no-access screen and clears what apps stored on the device (see [Storing data on the device](#storing-data-on-the-device)); on `unauthenticated` it clears the same and goes to `/` (on a page not served by Housekey, such as a dev server, or once the no-access screen shows, it only rejects; on a page that was opened signed in it shows the no-access screen instead, since that session ended while the page was open). |
| `HousekeyError` | `status`, `code` (the `error` field; `network` with status 0 when the server can't be reached), `reason` and `detail` (the server's `reason` and `message`), and `retryAfter` in seconds for `rate_limited`. `message` always starts with the code (`forbidden: …`), so it survives being turned into a plain string, for example by Blazor's `JSException`. |
| `handleStatus(status, body?)` | The `revoked`/`unauthenticated` handling of `api()`, for requests your app makes some other way (for example Blazor's `HttpClient`). Pass the status and the parsed error body. |
| `signOut()` | Signs this device out, clears what apps stored on the device (see [Storing data on the device](#storing-data-on-the-device)) and goes to `/`. If the request fails it rejects (`network`, or the server's code) and changes nothing, so the device is not left signed in while looking signed out. During view-as it rejects with `view_as_read_only`. |
| `pairing.show()` | Creates a pairing code and shows it in a framework dialog, with the localised instructions and warning and the expiry time. Resolves with `{ code, expiresAt }`; rejects like `createCode()`. |
| `pairing.createCode()` | Creates an 8-digit pairing code for signing in the installed app on iPhone. Returns `{ code, expiresAt }`. At most 3 per device per hour (`rate_limited` after that, with `retryAfter`); a new code cancels the previous one. For the admin it answers `stepup_required`: the admin pairs devices from the admin section. |
| `pairing.format(code)` | Formats a code for display: `1234 5678`. |
| `clearAppCaches()` | Deletes the service worker's page and app caches (`hk-pages`, `hk-apps`), as `onAppChange()` does before it reloads. |
| `install.platform()` | `'ios-safari'`, `'ios-standalone'`, `'android'`, `'desktop'`, `'in-app-browser'` or `'other'`, for showing install instructions. |
| `install.isStandalone()` | Whether the app runs installed. |
| `install.can()`, `install.prompt()`, `install.onChange(fn)`, `install.showSteps()` | Whether and how this browser can add the app to the home screen, the browser's own install dialog, and a framework dialog with the steps by hand. See [Adding the app to the home screen](#adding-the-app-to-the-home-screen). |
| `live.subscribe(topic, handlers)` | Subscribes to a module's live topic; returns `stop()`. See [Live updates](#live-updates). |
| `push.state()`, `push.enable()`, `push.disable()` | Whether this device gets notifications, and turning them on and off. See [Notifications](#notifications). |
| `onAppChange()` | **Call once at startup.** Watches for a different app for this person (only possible with several apps), a new app version, or a different person behind the session (view-as starting or ending, another person joining on this device), on load and when the app returns to the foreground, at most once a minute. On a change it clears the app caches and reloads. Does nothing when the page wasn't served by Housekey (for example a Vite dev server). |

## Live updates

A module can tell open apps that something changed (see the [module contract](module-contract.md#live-updates)). An app subscribes to one of the module's topics:

```ts
import { api, live } from '@housekey/client';

const stop = live.subscribe('notes.changes', {
  reset() { void reload(); },       // after every (re)connect, before any kept values
  message() { void reload(); },     // something changed: load the list again
  status(s) { dot.dataset.status = s; },
});
```

For a module that keeps values (a source with keys, such as the state of each lamp), use the data itself instead of loading again:

```ts
live.subscribe('lights.state', {
  reset() { lamps.clear(); },
  message(data, key) { lamps.set(key!, data); },
  forget(key) { lamps.delete(key); },
});
```

- **`reset`** comes after every connect and reconnect, then every kept value as `message(data, key)`, then changes as they happen. So an app never combines a GET with the stream by hand: clear (or load) on `reset`, apply each message. Events from routes (`c.publish`) are never kept and have no `key`; the usual pattern is to load again with the normal GET on `reset` and on each message.
- **`status`** is `'connecting'`, `'live'`, `'offline'` or `'forbidden'` (the person lacks the topic's permission, or the module declares no such topic). Show it if the app depends on fresh data, for example as a small dot.
- **One WebSocket per page** carries every subscription; it opens on the first `subscribe` and closes after the last `stop()`. `stop()` may be called more than once. A page can subscribe to at most 32 topics. The subscriptions and `stop()` calls of one task go to the server together.
- **New permissions** don't subscribe by themselves: a topic the person may now read only reaches the page once the app subscribes to it. Use `onMeChange()` to subscribe to topics the person gained (and stop the ones they lost), or a person who started without access sees nothing until the app is opened again.
- **Reconnecting** is automatic, with a growing, randomised delay, and at once when the page becomes visible again or when the server asks for it (after an admin changes roles, people or devices, every socket reconnects and is checked again). The page sends `ping` every 30 seconds, and once more when it becomes visible, so a dead mobile connection is noticed and replaced. When the server refuses the connection five times in a row (for example when live updates are off), the page says so once in the console and waits until it is shown again.
- **A session that ended**: the toolkit calls `me()`, so the usual handling takes over (the no-access screen on `revoked`, `/` on `unauthenticated`).
- **View-as**: the admin's tab gets what the viewed person would get.

The protocol, for apps that don't use the toolkit: `GET /api/hk/live` with `Upgrade: websocket` from a page of the instance (the `Origin` must be the instance's, and the session cookie is checked as for any API call: 401 without one). JSON text frames:

| direction | frame |
|---|---|
| browser → server | `{"subscribe":["…"]}`, `{"unsubscribe":["…"]}`, `ping` |
| server → browser | `{"topic":"…","reset":true}`, `{"topic":"…","key":"…","data":…}` (`key` only for kept values), `{"topic":"…","forget":"…"}`, `{"topic":"…","error":"forbidden"}` or `"unknown_topic"`, `pong` |

Close codes: `4000` reconnect now (access changed, or the socket is 24 hours old), `4401` the session is no longer valid, `4429` too many sockets, topics, frames or subscriptions, or the browser doesn't read what it is sent, `1001` the server shuts down (or, on Cloudflare, the socket sent nothing for 90 seconds), `1008` a frame that isn't part of the protocol, `1011` the server couldn't store the socket's state. After an access change the reason of `4000` is `reconnect <token>`: reconnect with `?reset=<token>` on the upgrade (`/api/hk/live?reset=…`), which proves the new check started after the change, so the server lets the socket in at once instead of sending it away again for a short while. A socket closed with `4000` soon after opening, before it received any frame, should reconnect with the usual delay, not at once. Limits: 8 sockets per session, 32 topics per socket and per frame, 64 subscriptions per socket per minute, 4 KB per frame from the browser and 20 frames per 10 seconds; subscribing again to a topic the socket already has changes nothing.

## Notifications

Modules send notifications to people's phones and computers (see the [module contract](module-contract.md#notifications)); the framework's service worker shows them, so an app needs no service worker code. Each device turns them on once, from the app:

```ts
import { push } from '@housekey/client';

let state = await push.state(); // 'unsupported' | 'install-first' | 'off' | 'on' | 'blocked'
render(state);

button.addEventListener('click', async () => {
  try {
    state = state === 'on' ? await push.disable() : await push.enable();
  } catch (err) {
    showError(err); // a HousekeyError, see below
    state = await push.state();
  }
  render(state);
});

// The person can change the permission in the settings while the app is in the background.
document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState === 'visible') render((state = await push.state()));
});
```

| State | Meaning | Show |
|---|---|---|
| `off` | Possible, not on | a switch to turn them on |
| `on` | This device receives notifications | the switch, on |
| `blocked` | The person said no to the browser's question | where to allow them again: the browser's site settings (on iPhone: Settings → Notifications → the app) |
| `install-first` | iPhone or iPad in Safari, not the home-screen app | that notifications work once the app is on the home screen, with a button that calls `install.showSteps()` (see [Adding the app to the home screen](#adding-the-app-to-the-home-screen)) |
| `unsupported` | The browser has no Web Push | nothing |

- **The app decides where the switch lives**, for example on its settings or welcome screen. Only offer it to people a module notifies.
- **`enable()` must run from a tap**, as the first thing the click handler awaits: iPhone refuses the permission question otherwise. It asks the permission, subscribes with the instance's key and registers the device, and resolves with the new state (`blocked` when the person said no). It rejects with a `HousekeyError`: `network` when the server can't be reached, the server's code when it refuses (`view_as_read_only` while the admin views the app as someone, before anything is asked or subscribed), and `push_unavailable` (status 0) when the browser can't subscribe, for example when its push service is turned off or the service worker doesn't start. After a rejection the device stays off.
- **`disable()`** turns them off for this device, in the browser and on the server, and resolves with the new state. It lasts until the device signs out: after signing in again, the app turns them back on while the browser's permission is granted (see below). Blocking them in the browser's or phone's settings is for good.
- **The device repairs itself.** While the permission is granted and notifications weren't turned off since the device signed in, every app start registers the device again: after signing in again (signing out removes the device's subscription on the server) and after the instance's key changed. Nothing to call.
- **One device, one session.** The subscription belongs to the device's session: signing out, the admin revoking the device and disabling the person end it. The admin's device list shows which devices receive notifications.
- **HTTPS only**, as for the rest of Housekey. `http://localhost` works for development in Chrome; other browsers' push services may refuse an instance address that isn't `https:`, which the server logs once.
- A tap opens the notification's path in an open app window of the instance (never in the admin section), or a new one; a notification that can't be read still shows a generic one, because iPhone requires that.

## Storing data on the device

Several people can use the same device one after another, and the admin can view the app as someone else on theirs. Key everything your app keeps in `localStorage`, `IndexedDB` or its own caches by `me().person.id` (the notes example stores its draft as `notes.draft.<person id>`), and never show data stored under another id. The framework also clears what apps stored on the device: every Cache Storage cache except the service worker's precache, `localStorage` (except the instance language, `hk.locale`), `sessionStorage`, the IndexedDB databases (except `workbox-expiration`, the service worker's own), the origin private file system and storage buckets; it also closes the notifications on screen. It does that in `signOut()`, in the toolkit's handling of `revoked` and `unauthenticated` (`api()`, `me()` and `handleStatus()`), on the welcome page and the "link already used" page, on a join page as it loads on a device without a working session, after a passkey sign-in at `/admin/`, and in `me()` when it answers for another person than the one whose data the device holds (it then reloads the page; not during view-as). So data of a session that ended is gone once the device opens the welcome page or an app again, and before an app runs for anyone else. Treat that as a safety net: a device that never opens a page again keeps its data, a browser that can't list its IndexedDB databases (Firefox before 126) keeps them, an app that never calls `me()` gets no check for another person, and clearing gives up after 3 seconds, so keying by person id is the rule. Answers to API requests with a session cookie are always sent `Cache-Control: private, no-store`, whatever your route sets. Close your IndexedDB connections on `versionchange`, so a delete isn't held up by your open page.

## Adding the app to the home screen

An app is meant to live on the home screen: it opens full screen, and on iPhone and iPad notifications only work there. Browsers differ in how they add it, and `install` in the toolkit tells them apart:

| `install.can()` | Where | Offer |
|---|---|---|
| `'prompt'` | Chrome, Edge and Samsung Internet offered installing (Android, desktops) | a button that calls `install.prompt()` |
| `'instructions'` | Safari on iPhone and iPad; Chrome, Firefox and Edge there from iOS 16.4; Firefox on Android | a button that calls `install.showSteps()` |
| `'installed'` | the installed app, or the app was just installed from this page | nothing |
| `'none'` | the browsers inside other apps (Instagram, Facebook, WhatsApp, ...), desktops without the browser's offer (Safari and Firefox on a Mac or PC), and Chrome on Android once the app is installed (Chrome then stops offering it) | nothing |

```ts
import { install } from '@housekey/client';

const render = () => (button.hidden = install.can() !== 'prompt' && install.can() !== 'instructions');
render();
install.onChange(render);
button.addEventListener('click', async () => {
  if (install.can() === 'prompt') await install.prompt(); // 'accepted' or 'dismissed'
  else await install.showSteps();
});
```

- **The browser's offer comes once, early.** Chrome sends it soon after the page loads, often before an app's own code has loaded. `/_hk/boot.js` keeps it for the toolkit, so an app that loads its code late still gets it.
- **The browser's own banner stays unless you opt out.** Chrome on Android shows a small "Add to Home screen" banner by itself. An app that offers installing itself sets `"install": "own"` in the `"housekey"` member of its manifest; the build marks the boot script, and the framework then holds that banner back (`preventDefault()` on the offer), so the app decides when to ask. Without it the banner stays, which is the only hint for apps without a button of their own; `prompt()` works either way.

  ```json
  "housekey": { "id": "my-app", "install": "own" }
  ```
- **`prompt()` works once per offer**: call it from a tap. Afterwards `can()` changes (to `'installed'` when the person accepted); the browser may offer it again on a later visit. Without an offer, or when the browser refuses (outside a tap), it rejects with a `HousekeyError` `install_unavailable` (status 0); a refused offer is kept for the next tap.
- **`onChange(fn)`** calls `fn` with the new state when it changes: the offer arrives, the app is installed, or the page starts running as the installed app. It returns a function that stops it.
- **`showSteps()`** shows the steps for this browser in a framework dialog in the instance language, like `pairing.show()`: on iPhone and iPad Share, then Add to Home Screen, then Add. It doesn't mention pairing: current iOS takes the sign-in along into the installed app, and an installed app that starts signed out explains pairing itself (see below). It resolves when the person closes it. Close your own modal `<dialog>` first, as the framework dialog can't show above it.
- **No way to know it is already installed.** Safari and Firefox don't tell a page that the app is on the home screen, so `'instructions'` stays while the person uses the browser. Offer it once, or somewhere quiet, rather than on every visit.

## Pairing an installed iPhone app

On iPhone, an app added to the home screen has its own cookies. Current iOS copies Safari's into it when it is added, so after joining it opens signed in; an app added before joining, one that lost its session, or one on an older iOS starts signed out and needs a pairing code. Show a pairing button in your app when `install.platform()` is `'ios-safari'`, in its menu or near the bottom of the page with "pairing code" in its label (that is where the welcome page tells people to look), and call `pairing.show()`: it displays the code with the text "Type this into the app on this phone. Never read it out or send it to anyone." in the instance language. (If you build your own dialog with `pairing.createCode()`, show that same warning.) An installed app that starts signed out opens on the framework's welcome page, which in standalone mode on iPhone and iPad shows a code field and says where to get the code (also with a [`welcome.html`](#welcome-page), at its `{{pair}}`). A correct code signs the installed app in as the same person. On Android and desktops the installed app shares the browser's sign-in, so their welcome page has no code field. Codes are valid for 10 minutes and work once.

![Pairing an iPhone in two steps: in Safari, Full house shows an eight-digit pairing code in the framework's dialog (its menu has a Show a pairing code button); the app on the home screen asks for that code on the welcome page](images/pairing.webp)

iOS keeps the name and icon an app had when it was added to the home screen. With several apps, after the admin gives someone a different app, the installed icon opens the new app but keeps the old name and icon until the person removes it and adds it again.

## Untrusted data and the trust model

Names, settings and module data are written by other people. Render them as text (`textContent`, or your framework's default escaping), never as HTML (`innerHTML`). The notes example renders every note with `textContent`.

All apps share one origin with each other and with the framework. Any script running in an app page acts as the signed-in person: it can call every module API they may use, and it can create a pairing code, which signs in another device as that person. So a cross-site scripting bug in one app is a bug in all of them: only install apps you trust, and keep them free of HTML injection. Every pairing code is recorded in the audit log as `pair.create`, with the person it was created for; check the log if you suspect misuse.

## Offline and app switching

The framework service worker caches your app's entry page and files as they are used while it controls the page, and serves them when offline. The first load after joining happens before the service worker is active, so offline use works once the app has been opened again while online (normally from the second launch); after that every path under `/apps/<id>/` works offline. A page that was never cached shows an offline screen (in the instance language, remembered by `/_hk/boot.js`). `me()` throws a `network` error offline, so handle it. Files are fetched network-first, so after a deploy the app usually gets the new set; on a very slow network old and new files can mix until the next reload. If the person gets a different app or you deploy a new version, `onAppChange()` reloads the app the next time it is opened or brought to the foreground.

## Several apps (advanced)

One app that adapts per person covers most households: give people different pages through permissions and a different look through settings, not a different app. Several apps fit when the difference lies in the device or in who builds the app: a shared device such as a kitchen tablet, a small app for guests, apps written in different technologies, or apps made by different people. Each app has its own name, icon and colours on the home screen. List the folders in `housekey.apps.json` and name the default:

```json
{
  "apps": ["apps/family/dist", "apps/kitchen/dist"],
  "defaultApp": "family"
}
```

- With two or more apps the admin section shows an app picker on each person's page (and the app next to each name in the list). Leaving it on **Default app** gives the person the default.
- A person gets the app assigned to them while it is in the build; otherwise (nothing assigned, or the assigned app was removed from `housekey.apps.json`) they get the default app.
- `"defaultApp"` is optional and must be one of the listed apps. With a single app it is not needed: that app is the default. With several apps and no `"defaultApp"`, people without an assigned app see a "no app yet" page.
- Once a default exists there is no "no app" choice: everyone gets an app. To keep someone out, disable them or give them no permissions.
- All apps share one origin, one service worker and one sign-in, so a person moved to another app keeps their installed icon (see [Pairing](#pairing-an-installed-iphone-app) for the iPhone caveat).

## Languages

The instance has one locale (`en` by default, `nl` also shipped). Your app reads it from `me().locale`. Translating the app itself is up to the app; the notes example ships English and Dutch strings.

## Accessibility

Framework pages, the banner and the toolkit's dialogs are keyboard-usable and use the instance language. In your app: set `<html lang>` from `me().locale`, keep text as text (not images), give buttons and form fields visible labels, and keep touch targets at least 44 px high. If your app has client-side routes, move focus to the new page's heading and update `document.title` on each route change.

## Vite

The notes app (`examples/apps/notes` in this repository) and the starter's Full house (`apps/full-house`) are complete Vite apps. The points that matter:

- Set `base: './'` in `vite.config.ts`. With the default `'/'`, Vite writes `/assets/…` URLs, which the build warns about and which don't load at `/apps/<id>/`.
- Put `manifest.webmanifest` and the icons in `public/`, so Vite copies them unchanged into `dist/`, and link the manifest with a relative URL in `index.html`: `<link rel="manifest" href="manifest.webmanifest">`.
- Your apps go in `apps/<name>`, one npm workspace each (run `npm install` once so it is linked). Every npm workspace with a `build` script is built by `npm run build` before the Housekey build, in the order of the `workspaces` list in `package.json`; `dist/` is not committed.
- List the build output, not the source folder: `"apps/myapp/dist"` in `housekey.apps.json`. An app built outside the workspaces must be built before `npm run build`, or the build stops with "app folder … not found".
- A client-side router takes its base from the document, not from `import.meta.env.BASE_URL` (which is `./`): `new URL(document.baseURI).pathname` is `/apps/<id>/`.
- References to `public/` files in your code must be relative too (`icons.svg`, not `/icons.svg`); the build only checks `index.html`.
- With [`vite-plugin-pwa`](https://vite-pwa-org.netlify.app/), let the plugin write the manifest but not register its service worker:

  ```ts
  import { defineConfig } from 'vite';
  import { VitePWA } from 'vite-plugin-pwa';

  // A variable, not an inline object: TypeScript accepts the extra "housekey" member there.
  const manifest = {
    name: 'My app',
    short_name: 'My app',
    theme_color: '#2554d9',
    background_color: '#ffffff',
    icons: [
      { src: 'pwa-512x512.png', sizes: '512x512', type: 'image/png' },
      { src: 'maskable-icon-512x512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
    housekey: { id: 'my-app', permissions: ['notes.read'] },
  };

  export default defineConfig({ base: './', plugins: [VitePWA({ injectRegister: false, manifest })] });
  ```

  The icon names are the ones `@vite-pwa/assets-generator`'s `minimal-2023` preset writes into `public/`; use your own otherwise. The plugin copies the `housekey` member into the `manifest.webmanifest` it writes and links it from `index.html`. `base: './'` makes that link and every other URL relative. `injectRegister: false` keeps it from registering its own service worker, which would conflict with the framework's (`registerType` then no longer matters). The plugin still writes `sw.js` and a Workbox file into `dist/`; they are published under `/apps/<id>/` but never registered, so they do no harm. The plugin's `start_url` and `scope` are ignored. Left out, `theme_color` and `background_color` get the plugin's defaults (`#42b883` and `#ffffff`), so set your own. The usual setup lists a 192 px and a 512 px icon; the 512 px one becomes the app icon and the smaller one is skipped. Add the Apple touch icon as a link in `index.html` (`<link rel="apple-touch-icon" href="/apple-touch-icon-180x180.png">`; Vite makes it relative).

## Blazor WebAssembly

- Use the **standalone** template (`dotnet new blazorwasm`). The "Blazor Web App" template needs an ASP.NET server and has no `index.html`.
- Put `manifest.webmanifest` (with the `"housekey"` member) and the icons in the project's `wwwroot/`, so `dotnet publish` copies them next to `index.html`, and link the manifest in `index.html`: `<link href="manifest.webmanifest" rel="manifest" />`. The PWA template (`dotnet new blazorwasm --pwa`) already has the file, the link and the icons; add only the member, for example `"housekey": { "id": "my-app" }`. Its `"id": "./"` and `"start_url": "./"` are ignored, `icon-512.png` becomes the app icon and its `apple-touch-icon` links give the iPhone icon.
- Keep the `<base href>` in `index.html`; the build rewrites it to `/apps/<id>/`.
- Don't use the PWA template's service worker; the framework owns the service worker. Delete the `<script>` line that calls `navigator.serviceWorker.register('service-worker.js'…)` from `index.html` (the build warns while it is there), and, so that no unused service worker files are published, delete `wwwroot/service-worker.js` and `wwwroot/service-worker.published.js` together with `<ServiceWorkerAssetsManifest>` and the `<ServiceWorker Include=…>` item in the project file.
- Turn off Blazor's own cache of boot resources in the project file, so the framework's service worker is the only cache: `<BlazorCacheBootResources>false</BlazorCacheBootResources>`. Check that your .NET version still has this property; newer versions may already leave caching to the browser.
- Optionally add `<CompressionEnabled>false</CompressionEnabled>`: Cloudflare compresses files itself and the build skips `.br`/`.gz` files anyway.
- Publish to a folder outside `bin/` and `obj/`, which the usual .NET `.gitignore` excludes: `dotnet publish blazor/MyApp -c Release -o apps/myapp-publish` (run from the repository root), then list `apps/myapp-publish/wwwroot` in `housekey.apps.json` and commit that folder. The Cloudflare build environment has no .NET SDK.
- Keep Git from changing the published files. The repository normalises line endings of text files, which changes the bytes of published `.js`, `.json` and `.css` files, and Blazor checks their integrity hashes, so the app then fails only after deploying. Add a line like `apps/myapp-publish/** -text` to `.gitattributes` before committing the folder (`git add --renormalize` fixes a folder committed earlier). Also check that the folder is not ignored: the root `.gitignore` ignores every folder named `dist`, so don't publish into one.
- API URLs are root-absolute (`/api/...`), so give `HttpClient` the site origin, not the base href:

  ```csharp
  var origin = new Uri(new Uri(builder.HostEnvironment.BaseAddress).GetLeftPart(UriPartial.Authority));
  builder.Services.AddScoped(sp => new HttpClient(new HousekeyHandler(sp.GetRequiredService<IJSRuntime>())) { BaseAddress = origin });
  ```

  Relative fetches of your own app files (such as the template's `sample-data/weather.json`) then resolve against the origin; build those URLs from `NavigationManager.BaseUri`, or register a second `HttpClient` with the default base address for app files.

- `HttpClient` requests bypass the toolkit's handling of a revoked session. Add a `DelegatingHandler` that, on a 401, reads the JSON body and calls `handleStatus(status, body)` through JS interop, so the person gets the same no-access screen as with `api()`. A sketch to adapt:

  ```csharp
  public sealed class HousekeyHandler : DelegatingHandler
  {
      private readonly IJSRuntime js;
      private IJSObjectReference? module;

      public HousekeyHandler(IJSRuntime js)
      {
          this.js = js;
          InnerHandler = new HttpClientHandler();
      }

      private async ValueTask<IJSObjectReference> ModuleAsync() =>
          module ??= await js.InvokeAsync<IJSObjectReference>("import", "/_hk/client.js");

      protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
      {
          var response = await base.SendAsync(request, ct);
          if (response.StatusCode == HttpStatusCode.Unauthorized)
          {
              await response.Content.LoadIntoBufferAsync();
              var body = await response.Content.ReadFromJsonAsync<JsonElement>(cancellationToken: ct);
              await (await ModuleAsync()).InvokeVoidAsync("handleStatus", 401, body);
          }
          return response;
      }
  }
  ```

- Call `onAppChange()` once, for example in `App.razor`:

  ```csharp
  protected override async Task OnAfterRenderAsync(bool firstRender)
  {
      if (!firstRender) return;
      var hk = await JS.InvokeAsync<IJSObjectReference>("import", "/_hk/client.js");
      await hk.InvokeVoidAsync("onAppChange");
  }
  ```
- `JSException` keeps only the message; `HousekeyError.message` starts with the error code, so you can still tell `view_as_read_only` from `network`.

## Development loop

- `npm run build` builds the app workspaces, validates and builds every app in `housekey.apps.json` and prints warnings; `npm run dev` builds and starts `wrangler dev` on `http://localhost:8787`. Re-run the build after changing an app (the entry page is built into the Worker).
- `npm run seed:local` creates roles and people (with their settings) from a JSON file (the default is a built-in example, `seed.example.json` in the `@housekey/build` package, which gives Alice and Bob read and write access to notes, and Grandma read access only with simple mode on; pass another path as `npm run seed:local -- my-seed.json`; the starter's script names its own `seed.json`, with Full house's example people, so edit that file there, or run `npx housekey-build seed my-seed.json`) in the local database, marks setup complete and prints invite links to open. Options: `--base-url <url>` for the printed links, `--days <1-30>` for invite validity, `--persist-to <dir>` for a non-default local state directory (as with `wrangler dev --persist-to`), `--out <file>` to also write the links as JSON. With several apps, an optional `app` per person picks an app id from `housekey.apps.json`; without it (or with an unknown id) the person gets the default app.
- For a faster loop, run your app's own dev server next to `npm run dev`. The example apps do this with their `dev` script (`npm run dev -w apps/full-house` in the starter, `npm run dev -w examples/apps/notes` in this repository):
  - Open an invite link on `http://localhost:8787` first. Cookies don't depend on the port, so the session then also works on the dev server's port (Safari may not send the cookie to `http://localhost`; use Chrome or Firefox for this).
  - Proxy `/api`, `/_hk` and `/manifest` to `http://localhost:8787`. The framework checks the `Origin` header on every write (Vite's `changeOrigin` changes `Host`, not `Origin`), so rewrite it for the dev server's own requests only; any other site's Origin passes through and is still refused:

    ```ts
    const target = 'http://localhost:8787';
    const port = 5173;
    const proxy = {
      target,
      configure: (p) =>
        p.on('proxyReq', (proxyReq, req) => {
          if (req.headers.origin === `http://localhost:${port}`) proxyReq.setHeader('origin', target);
        }),
    };
    export default defineConfig({ base: './', server: { port, strictPort: true, proxy: { '/api': proxy, '/_hk': proxy, '/manifest': proxy } } });
    ```

  - On the dev server, `onAppChange()` does nothing, and an `unauthenticated` error only rejects instead of going to `/` (which would be the dev server itself).
  - Blazor's `dotnet watch` has no such proxy; use the full `npm run build` and `npm run dev` loop.
- The invite links `npm run seed:local` prints can be opened and reloaded as often as you like until you press Join, which makes them handy while designing a `join.html`. Templates are built into the Worker like the entry page, so run `npm run build` again after editing `join.html` or `welcome.html`.
- Testing on a real phone needs HTTPS: `wrangler dev --local-protocol https` plus a tunnel. The tunnel must keep the original `Host` header (or the public hostname must reach the Worker unchanged); if it rewrites `Host` to `localhost`, every write, starting with **Join**, is refused with `bad_origin`, because the `Origin` the phone sends no longer matches. Passkeys and cookies belong to the tunnel's hostname.
