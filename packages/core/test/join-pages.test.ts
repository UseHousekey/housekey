import { describe, expect, it } from 'vitest';
import { hkInvite, invites, people, templateCsp, withoutName, type HousekeyAppEntry } from '@housekey/core/internal';
import { eq } from 'drizzle-orm';
import { apps } from '../../../test/generated/registry';
import { cookieHeader, joinAs, makeCore, ORIGIN, postJoin, sessionTokenFrom, type MakeCoreOptions, type TestCore } from '../../testing/src/helpers';

const hello = apps.find((a) => a.id === 'hello')!;
const second = apps.find((a) => a.id === 'second')!;
const notes = apps.find((a) => a.id === 'notes')!;
const WHATSAPP = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 WhatsApp/2.24.1';
const PREVIEW_BOTS = {
  whatsapp: 'WhatsApp/2.24.21.83 i',
  imessage: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_11_1) AppleWebKit/601.2.4 (KHTML, like Gecko) Version/9.0.1 Safari/601.2.4 facebookexternalhit/1.1 Facebot Twitterbot/1.0',
  facebook: 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)',
  telegram: 'TelegramBot (like TwitterBot)',
  slack: 'Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)',
  discord: 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)',
};
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const IPAD = 'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const IPAD_AS_MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
const ANDROID = 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const EVIL = '"><img src=x onerror=alert(1)>';

/** A join or welcome template as the build writes it. */
function withTemplate(entry: HousekeyAppEntry, page: 'join' | 'welcome', body: string, extra: Partial<HousekeyAppEntry> = {}): HousekeyAppEntry {
  return { ...entry, ...extra, [page]: { template: { head: '<link rel="stylesheet" href="/apps/hello/page.css">\n', body, styleHashes: [] } } };
}

async function inviteFor(core: TestCore, name: string, appId?: string) {
  const person = await people.createPerson(core.svc, { name, ...(appId ? { appId } : {}) });
  return { person, invite: await invites.createInvite(core.svc, person.id) };
}

async function joinPage(options: MakeCoreOptions, name = 'Alice', headers: Record<string, string> = {}) {
  const core = await makeCore(options);
  const { invite } = await inviteFor(core, name);
  const res = await core.request(`/join/${invite.token}`, { headers });
  return { core, invite, res, body: await res.text() };
}

function meta(body: string, property: string): string | null {
  const match = new RegExp(`<meta property="${property}" content="([^"]*)">`).exec(body);
  return match ? match[1]! : null;
}

function previewTags(body: string): string {
  return [...body.matchAll(/<meta property="og:[^>]*>/g)].map((m) => m[0]).join('\n');
}

describe('join page with an app', () => {
  it('shows the app icon, name, image and its greeting with the name filled in and escaped', async () => {
    const { body, res } = await joinPage({ apps: [hello] }, EVIL);
    expect(res.status).toBe(200);
    expect(body).toContain('<img class="hk-app-icon" src="/apps/hello/icon-512.png" alt="" width="512" height="512"> <span>Hello (test fixture)</span>');
    expect(body).toContain('<img class="hk-image" src="/apps/hello/logo.png" alt="" width="240" height="96">');
    expect(body).toContain('<h1 class="hk-greeting">Hi &quot;&gt;&lt;img src=x onerror=alert(1)&gt;, welcome to Hello!</h1>');
    expect(body).not.toContain('<img src=x');
    expect(body).toContain('<link rel="stylesheet" href="/_hk/theme/hello.css">');
    expect(body).toContain('<form method="post">');
  });

  it('escapes the app text itself and fills {name} once, as typed', async () => {
    const app = { ...hello, join: { text: '<img src=x onerror=alert(1)> {name} {name}' } };
    const { body } = await joinPage({ apps: [app] }, 'Bob {name}');
    expect(body).toContain('<h1 class="hk-greeting">&lt;img src=x onerror=alert(1)&gt; Bob {name} Bob {name}</h1>');
  });

  it('uses the text in the instance language, else the English one', async () => {
    expect((await joinPage({ apps: [hello], locale: 'nl' })).body).toContain('Hoi Alice, welkom bij Hello!');
    const englishOnly = { ...hello, join: { text: { en: 'Welcome, {name}' } } };
    expect((await joinPage({ apps: [englishOnly], locale: 'nl' })).body).toContain('<h1 class="hk-greeting">Welcome, Alice</h1>');
  });

  it('keeps the built-in page, with the app icon and name, when the app sets nothing', async () => {
    const { body, res } = await joinPage({ apps: [notes] });
    expect(notes.join).toBeUndefined();
    expect(body).toContain('<p class="hk-app"><img class="hk-app-icon" src="/apps/notes/icon-512.png" alt="" width="512" height="512"> <span>Notes</span></p>\n<h1>Hi Alice</h1>');
    expect(body).toContain('<p>Tap Join to sign in on this device. You stay signed in, so you only need to do this once.</p>');
    expect(body).not.toContain('hk-image');
    expect(body).not.toContain('hk-frame');
    expect(meta(body, 'og:description')).toBe('Open the link and tap Join to sign in.');
    expect(res.headers.get('Content-Security-Policy')).toContain("default-src 'self'");
  });

  it('leaves out the app name but keeps the icon and image when the app sets showName to false', async () => {
    const { body } = await joinPage({ apps: [{ ...hello, join: { ...hello.join, text: 'Hi {name}', showName: false } }] });
    expect(body).toContain('<p class="hk-app"><img class="hk-app-icon" src="/apps/hello/icon-512.png" alt="" width="512" height="512"></p>');
    expect(body).toContain('<img class="hk-image" src="/apps/hello/logo.png"');
    expect(body).toContain('<h1 class="hk-greeting">Hi Alice</h1>');
    expect(body).not.toContain('Hello (test fixture)');
  });

  it("uses the invite's app, else the default app", async () => {
    const core = await makeCore({ apps: [hello, { ...withTemplate(second, 'join', '<body><main>{{join}}</main></body>'), default: true }] });
    const { invite } = await inviteFor(core, 'Alice', 'hello');
    expect(await (await core.request(`/join/${invite.token}`)).text()).toContain('welcome to Hello!');
    const other = await inviteFor(core, 'Bob');
    expect((await core.request(`/join/${other.invite.token}`)).headers.get('Content-Security-Policy')).toContain('/apps/second/');
  });
});

describe('link previews of a join link', () => {
  it('have the app name, an absolute icon URL and the greeting without the name by default', async () => {
    const { body } = await joinPage({ apps: [hello] }, 'Alice Smith');
    expect(meta(body, 'og:type')).toBe('website');
    expect(meta(body, 'og:title')).toBe('Invitation to Hello (test fixture)');
    expect(meta(body, 'og:description')).toBe('Hi, welcome to Hello!');
    expect(meta(body, 'og:image')).toBe(`${ORIGIN}/apps/hello/icon-512.png`);
    expect(meta(body, 'og:image:width')).toBe('512');
    expect(previewTags(body)).not.toMatch(/Alice|Smith/);
    expect(body).not.toContain('og:url');
    expect(body).toContain('<title>Join</title>');
  });

  it('keep the name out of a templated page and a page without a text too', async () => {
    for (const app of [withTemplate(second, 'join', '<body><main>Hi {{name}} {{join}}</main></body>'), { ...notes, name: 'Second (test fixture)' }]) {
      const { body } = await joinPage({ apps: [app] }, 'Alice Smith');
      expect(meta(body, 'og:title')).toBe('Invitation to Second (test fixture)');
      expect(meta(body, 'og:description')).toBe('Open the link and tap Join to sign in.');
      expect(previewTags(body)).not.toMatch(/Alice|Smith/);
    }
  });

  it('include the name when the app sets previewName, escaped', async () => {
    const { body } = await joinPage({ apps: [{ ...hello, previewName: true }] }, 'Alice & Bob');
    expect(meta(body, 'og:title')).toBe('Invitation for Alice &amp; Bob to Hello (test fixture)');
    expect(meta(body, 'og:description')).toBe('Hi Alice &amp; Bob, welcome to Hello!');
    const plain = await joinPage({ apps: [{ ...notes, previewName: true }] }, 'Alice');
    expect(meta(plain.body, 'og:description')).toBe('Alice, open the link and tap Join to sign in.');
  });

  it('leave out the app name when the app sets showName to false, also with a template', async () => {
    const templated = withTemplate(notes, 'join', '<body><main>{{join}}</main></body>');
    for (const app of [{ ...notes, join: { showName: false } }, { ...templated, join: { ...templated.join, showName: false } }]) {
      const { body } = await joinPage({ apps: [app] }, 'Alice');
      expect(meta(body, 'og:title')).toBe('Invitation');
      expect(meta(body, 'og:image')).toBe(`${ORIGIN}/apps/notes/icon-512.png`);
      expect(previewTags(body)).not.toMatch(/Notes|Alice/);
      const named = { ...app, previewName: true };
      expect(meta((await joinPage({ apps: [named] }, 'Alice')).body, 'og:title')).toBe('Invitation for Alice');
      expect(meta((await joinPage({ apps: [named], locale: 'nl' }, 'Alice')).body, 'og:title')).toBe('Uitnodiging voor Alice');
    }
  });

  it('are translated and need no app', async () => {
    const { body } = await joinPage({ apps: [hello], locale: 'nl' });
    expect(meta(body, 'og:title')).toBe('Uitnodiging voor Hello (test fixture)');
    expect(meta(body, 'og:description')).toBe('Hoi, welkom bij Hello!');
    const bare = await joinPage({});
    expect(meta(bare.body, 'og:title')).toBe('Invitation');
    expect(meta(bare.body, 'og:image')).toBeNull();
  });

  it('a preview fetch by a chat app leaves the invite unused, and Join still works afterwards', async () => {
    const core = await makeCore({ apps: [hello] });
    const { invite } = await inviteFor(core, 'Alice');
    for (const [bot, userAgent] of Object.entries(PREVIEW_BOTS)) {
      for (const method of ['GET', 'HEAD']) {
        const res = await core.request(`/join/${invite.token}`, { method, headers: { 'User-Agent': userAgent } });
        expect(res.status, `${bot} ${method}`).toBe(200);
        expect(res.headers.get('Set-Cookie'), bot).toBeNull();
      }
    }
    const row = await core.svc.db.orm.select().from(hkInvite).where(eq(hkInvite.id, invite.id)).get();
    expect(row?.usedAt).toBeNull();
    expect((await postJoin(core, invite.token)).status).toBe(303);
  });
});

describe('join page from a join.html template', () => {
  const page = '<body class="invite"><main><h1>Hi {{name}}</h1>\n{{join}}\n</main></body>';

  it('fills the template, renders the Join form at {{join}} and keeps the head and headers', async () => {
    const app = withTemplate(second, 'join', page);
    const { res, body } = await joinPage({ apps: [app] }, EVIL);
    expect(res.status).toBe(200);
    expect(body).toContain('<h1>Hi &quot;&gt;&lt;img src=x onerror=alert(1)&gt;</h1>');
    expect(body).not.toContain('<img src=x');
    expect(body).toMatch(/<main><h1>[^<]*<\/h1>\n<div class="hk-frame">\n\n\n<form method="post">\n<button type="submit" class="hk-button">Join<\/button>\n<\/form>\n<\/div>\n<\/main><\/body>\n<\/html>\n$/);
    expect(body).toContain('<meta name="robots" content="noindex">');
    expect(body).toContain('<link rel="stylesheet" href="/_hk/hk.css">\n<link rel="stylesheet" href="/_hk/theme/second.css">\n<script src="/_hk/clear.js" defer></script>\n<meta property="og:type"');
    expect(body).toContain('<link rel="stylesheet" href="/apps/hello/page.css">\n</head>\n<body class="invite">');
    expect(res.headers.get('Referrer-Policy')).toBe('same-origin');
    expect(res.headers.get('X-Robots-Tag')).toBe('noindex');
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
  });

  it('is served with a policy that blocks all scripts but the framework clearing script and limits styles and images to the app', async () => {
    const app: HousekeyAppEntry = { ...second, join: { template: { head: '<style>p{}</style>\n', body: page, styleHashes: ["'sha256-RCEd8KCOh/xIYxbWlEGL0nbd2ru1z/YxQUk4ap5nIZw='"] } } };
    const { res } = await joinPage({ apps: [app] });
    expect(res.headers.get('Content-Security-Policy')).toBe(
      `default-src 'none'; script-src ${ORIGIN}/_hk/clear.js; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; ` +
        `style-src ${ORIGIN}/_hk/hk.css ${ORIGIN}/_hk/theme/second.css ${ORIGIN}/apps/second/ 'sha256-RCEd8KCOh/xIYxbWlEGL0nbd2ru1z/YxQUk4ap5nIZw='; ` +
        `img-src ${ORIGIN}/_hk/icon.svg ${ORIGIN}/apps/second/; font-src ${ORIGIN}/apps/second/`,
    );
    expect(templateCsp('https://home.example.com', 'kitchen', [])).toContain('style-src https://home.example.com/_hk/hk.css https://home.example.com/_hk/theme/kitchen.css https://home.example.com/apps/kitchen/;');
  });

  it('keeps the in-app browser notice and the "signed in as" notice above the Join button', async () => {
    const core = await makeCore({ apps: [withTemplate(second, 'join', page)] });
    const other = await joinAs(core, 'Bob');
    const { invite } = await inviteFor(core, 'Alice');
    const body = await (await core.request(`/join/${invite.token}`, { headers: { 'User-Agent': WHATSAPP, ...cookieHeader(other.token) } })).text();
    expect(body).toMatch(
      /<div class="hk-frame">\n<p class="hk-notice" role="alert">This link is open inside another app\.[^<]*<\/p>\n<p class="hk-notice">This device is signed in as Bob\. Joining switches it to Alice\.<\/p>\n<form method="post">/,
    );
  });

  it('serves the link preview tags too, and Join redeems the invite', async () => {
    const { core, invite, body } = await joinPage({ apps: [withTemplate(second, 'join', page)] });
    expect(meta(body, 'og:image')).toBe(`${ORIGIN}/apps/second/icon-512.png`);
    expect((await postJoin(core, invite.token)).status).toBe(303);
  });

  it('serves the links of a template with no referrer and no opener', async () => {
    const { body } = await joinPage({ apps: [second] });
    expect(body).toContain('<a href="/apps/second/help.html" rel="noopener noreferrer" referrerpolicy="no-referrer">Help</a>');
    expect(body.match(/<a /g)).toHaveLength(body.match(/<a [^>]* rel="noopener noreferrer" referrerpolicy="no-referrer">/g)!.length);
  });

  it('serves a built template from the registry', async () => {
    const { res, body } = await joinPage({ apps: [second] });
    expect(second.join?.template).toBeDefined();
    expect(res.headers.get('Content-Security-Policy')).toContain(`script-src ${ORIGIN}/_hk/clear.js;`);
    expect(body).toContain('<link rel="stylesheet" href="/apps/second/join.css">');
    expect(body).toContain('<h1>Hi Alice</h1>');
  });
});

describe('welcome page', () => {
  async function welcome(options: MakeCoreOptions, init?: RequestInit) {
    const core = await makeCore(options);
    const res = await core.request('/', init);
    return { core, res, body: await res.text() };
  }

  it('falls back to the built-in page without a default app or without welcome options', async () => {
    for (const options of [{}, { apps: [hello] }, { apps: [notes, hello] }]) {
      const { res, body } = await welcome(options);
      expect(res.status).toBe(200);
      expect(body).toContain('<h1>Welcome</h1>\n<p>This is a private site. To get in, open the invite link you received, or ask for a new one.</p>');
      expect(body).not.toContain('hk-app');
      expect(body).not.toContain('/_hk/theme/');
      expect(res.headers.get('Content-Security-Policy')).toContain("default-src 'self'");
      expect(body).toContain('<p class="hk-admin hk-muted"><a href="/admin/">Admin? Sign in with your passkey</a></p>\n</section>');
    }
    expect((await welcome({ locale: 'nl' })).body).toContain('<a href="/admin/">Beheerder? Log in met je passkey</a>');
  });

  it("shows the default app's name, icon, colours and text, with the pairing form and noindex", async () => {
    for (const apps of [[notes], [{ ...notes, default: true }, hello]]) {
      const { res, body } = await welcome({ apps }, { headers: { 'User-Agent': IPHONE } });
      expect(body).toContain('<p class="hk-app"><img class="hk-app-icon" src="/apps/notes/icon-512.png" alt="" width="512" height="512"> <span>Notes</span></p>');
      expect(body).toContain('<link rel="stylesheet" href="/_hk/theme/notes.css">');
      expect(body).toContain('<p>Notes for the household. To get access, open the invite link you received.</p>');
      expect(body).toContain('<form method="post" action="/pair">');
      expect(body).toContain('<meta name="robots" content="noindex">');
      expect(res.headers.get('Cache-Control')).toBe('no-store');
      expect(res.headers.get('Vary')).toBe('Cookie, User-Agent');
    }
    expect((await welcome({ apps: [notes], locale: 'nl' })).body).toContain('<p>Notities voor het huishouden.');
  });

  it('escapes the welcome text', async () => {
    const { body } = await welcome({ apps: [{ ...hello, welcome: { text: '<script>alert(1)</script>' } }] });
    expect(body).toContain('<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>');
  });

  it('renders welcome.html with the pairing form at {{pair}}, under a policy that blocks all scripts but the framework clearing script', async () => {
    const app = withTemplate(hello, 'welcome', '<body><main><h1>The Smith family app</h1>\n{{pair}}\n<p>Ask for an invite.</p></main></body>');
    const { res, body } = await welcome({ apps: [app] }, { headers: { 'User-Agent': IPHONE } });
    expect(res.status).toBe(200);
    expect(body).toContain('<h1>The Smith family app</h1>\n<div class="hk-frame hk-frame-pair">\n<section class="hk-pair hk-ios">');
    expect(body).toContain('<form method="post" action="/pair">');
    expect(body).toContain('</section>\n</div>\n<p>Ask for an invite.</p>');
    expect(body).toContain('<meta name="robots" content="noindex">');
    expect(res.headers.get('Content-Security-Policy')).toBe(
      `default-src 'none'; script-src ${ORIGIN}/_hk/clear.js; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; ` +
        `style-src ${ORIGIN}/_hk/hk.css ${ORIGIN}/_hk/theme/hello.css ${ORIGIN}/apps/hello/; img-src ${ORIGIN}/_hk/icon.svg ${ORIGIN}/apps/hello/; font-src ${ORIGIN}/apps/hello/`,
    );
    expect(res.headers.get('Vary')).toBe('Cookie, User-Agent');
    expect(res.headers.get('Cache-Control')).toBe('no-store');
  });

  it('adds the pairing form and the admin line at the end of welcome.html without their placeholders', async () => {
    const { body } = await welcome({ apps: [withTemplate(hello, 'welcome', '<body><main>Hi</main></body>')] }, { headers: { 'User-Agent': IPHONE } });
    expect(body).toMatch(
      /<main>Hi<\/main><div class="hk-frame hk-frame-pair">\n<section class="hk-pair hk-ios">[\s\S]*<\/section>\n<\/div>\n<p class="hk-admin hk-muted hk-browser-only hk-ios"><a href="\/admin\/">Admin\? Sign in with your passkey<\/a><\/p>\n<\/body>\n<\/html>\n$/,
    );
  });

  it('puts the admin line at {{admin}} in welcome.html, in the page language', async () => {
    const app = withTemplate(hello, 'welcome', '<body><main><h1>Smiths</h1>\n<footer>{{admin}}</footer></main></body>');
    const { body } = await welcome({ apps: [app], locale: 'nl' });
    expect(body).toContain('<footer><p class="hk-admin hk-muted hk-browser-only"><a href="/admin/">Beheerder? Log in met je passkey</a></p></footer>');
    expect(body.match(/href="\/admin\/"/g)).toHaveLength(1);
  });

  it('re-renders welcome.html with the pairing error after a wrong code, and a right code still signs in', async () => {
    const core = await makeCore({ apps: [withTemplate(hello, 'welcome', '<body><main>{{pair}}</main></body>')] });
    const wrong = await core.request('/pair', { method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'code=00000000' });
    expect(wrong.status).toBe(400);
    const body = await wrong.text();
    expect(body).toContain('<section class="hk-pair hk-pair-shown">');
    expect(body).toContain('<p class="hk-notice" role="alert">That code did not work.');
    expect(wrong.headers.get('Content-Security-Policy')).toContain(`script-src ${ORIGIN}/_hk/clear.js;`);

    const { token } = await joinAs(core, 'Alice');
    const created = await core.request('/api/me/pair-code', { method: 'POST', headers: { Origin: ORIGIN, ...cookieHeader(token) } });
    const { code } = (await created.json()) as { code: string };
    const right = await core.request('/pair', { method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded' }, body: `code=${code}` });
    expect(right.status).toBe(303);
  });
});

describe('the pairing form on the welcome page', () => {
  const browser = '<section class="hk-browser-only';
  async function welcomeFor(userAgent: string | null, options: MakeCoreOptions = {}) {
    const core = await makeCore(options);
    const res = await core.request('/', userAgent ? { headers: { 'User-Agent': userAgent } } : {});
    return res.text();
  }

  it('is there for an iPhone, which CSS shows in the installed app instead of the browser text', async () => {
    for (const userAgent of [IPHONE, IPAD]) {
      const body = await welcomeFor(userAgent);
      expect(body).toContain(`${browser} hk-ios">\n<h1>Welcome</h1>`);
      expect(body).toContain('<section class="hk-pair hk-ios">');
      expect(body).toContain('<form method="post" action="/pair">');
    }
  });

  it('is marked for a touch screen on iPadOS, which poses as a Mac', async () => {
    const body = await welcomeFor(IPAD_AS_MAC);
    expect(body).toContain(`${browser} hk-ipados">`);
    expect(body).toContain('<section class="hk-pair hk-ipados">');
  });

  it('is left out on Android, desktops and without a User-Agent, whose installed app shares the browser sign-in', async () => {
    for (const userAgent of [ANDROID, WINDOWS, null]) {
      const body = await welcomeFor(userAgent);
      expect(body).toContain(`${browser}">\n<h1>Welcome</h1>\n<p>This is a private site. To get in, open the invite link you received, or ask for a new one.</p>`);
      expect(body).not.toContain('hk-pair');
      expect(body).not.toContain('Safari');
    }
    expect(await welcomeFor(ANDROID, { locale: 'nl' })).toContain('<p>Dit is een besloten site. Open de uitnodigingslink die je hebt gekregen om binnen te komen, of vraag om een nieuwe.</p>');
  });

  it('follows the same rule at {{pair}} in welcome.html', async () => {
    const apps = [withTemplate(hello, 'welcome', '<body><main><h1>Hi</h1>\n{{pair}}\n</main></body>')];
    expect(await welcomeFor(IPAD_AS_MAC, { apps })).toContain('<div class="hk-frame hk-frame-pair">\n<section class="hk-pair hk-ipados">');
    const android = await welcomeFor(ANDROID, { apps });
    expect(android).toContain('<main><h1>Hi</h1>\n\n</main>');
    expect(android).not.toContain('hk-pair');
  });

  it('shows a wrong code on any device, since the form was used', async () => {
    const core = await makeCore();
    const res = await core.request('/pair', {
      method: 'POST',
      headers: { Origin: ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': ANDROID },
      body: 'code=00000000',
    });
    const body = await res.text();
    expect(body).toContain(`${browser} hk-hidden">`);
    expect(body).toContain('<section class="hk-pair hk-pair-shown">');
  });
});

describe('preview text without the name', () => {
  it.each([
    ['Welcome, {name}!', 'Welcome!'],
    ['Hi {name}, welcome to Hello!', 'Hi, welcome to Hello!'],
    ['{name}, welcome to the Smith family app.', 'Welcome to the Smith family app.'],
    ['Hello {name}', 'Hello'],
    ['Dear {name}: your invite', 'Dear: your invite'],
    ['No name here.', 'No name here.'],
    ['{name}', ''],
  ])('%s → %s', (text, expected) => {
    expect(withoutName(text)).toBe(expected);
  });
});

describe('clearing what apps stored on the device', () => {
  const LOAD = '<script src="/_hk/clear.js" defer></script>';

  it('clears as the welcome page loads, built-in or from welcome.html, and after a wrong pairing code', async () => {
    for (const apps of [[], [hello], [withTemplate(hello, 'welcome', '<body><main>{{pair}}{{admin}}</main></body>')]]) {
      const core = await makeCore({ apps });
      const body = await (await core.request('/', { headers: { 'User-Agent': IPHONE } })).text();
      expect(body).toContain(LOAD);
      const wrong = await core.request('/pair', {
        method: 'POST',
        headers: { Origin: ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': IPHONE },
        body: 'code=00000000',
      });
      expect(await wrong.text()).toContain(LOAD);
    }
  });

  it('keeps the data after a wrong pairing code sent from a device that is signed in by now', async () => {
    const core = await makeCore({ apps: [hello] });
    const bob = await joinAs(core, 'Bob');
    const wrong = await core.request('/pair', {
      method: 'POST',
      headers: { Origin: ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': IPHONE, ...cookieHeader(bob.token) },
      body: 'code=00000000',
    });
    expect(wrong.status).toBe(400);
    expect(await wrong.text()).not.toContain('/_hk/clear.js');
  });

  it('on a join page clears as it loads without a working session, and not at all for a signed-in device', async () => {
    for (const apps of [[hello], [withTemplate(second, 'join', '<body><main>{{join}}</main></body>')]]) {
      const core = await makeCore({ apps });
      const { invite } = await inviteFor(core, 'Alice');
      const fresh = await (await core.request(`/join/${invite.token}`)).text();
      expect(fresh).toContain(LOAD);
      const dead = await (await core.request(`/join/${invite.token}`, { headers: cookieHeader('Z'.repeat(43)) })).text();
      expect(dead).toContain(LOAD);
      const bob = await joinAs(core, 'Bob');
      const signedIn = await (await core.request(`/join/${invite.token}`, { headers: cookieHeader(bob.token) })).text();
      expect(signedIn).not.toContain('/_hk/clear.js');
    }
  });

  it('clears on the "link already used" page, but not on pages a signed-in device sees', async () => {
    const core = await makeCore({ apps: [hello] });
    const { invite } = await inviteFor(core, 'Alice');
    const alice = sessionTokenFrom(await postJoin(core, invite.token));
    expect(await (await core.request(`/join/${invite.token}`)).text()).toContain(LOAD);
    const bob = await joinAs(core, 'Bob');
    expect(await (await core.request(`/join/${invite.token}`, { headers: cookieHeader(bob.token) })).text()).not.toContain('/_hk/clear.js');
    expect((await core.request(`/join/${invite.token}`, { headers: cookieHeader(alice) })).status).toBe(303);
  });
});
