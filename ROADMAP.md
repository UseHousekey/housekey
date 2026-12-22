# Roadmap

What is being worked on, and which ideas are being considered. Nothing here has a date. If you want one of the ideas, say so: see [How to ask for one](#how-to-ask-for-one).

## In the first release

Described in the [README](README.md#features): module secrets and the client IP for modules, apps described by a standard web app manifest, remote modules, custom join and welcome pages per app with link previews, and running on Docker or Node. Housekey comes as a set of npm packages: an instance starts from the [starter repository](https://github.com/UseHousekey/housekey-starter) or `npm create @housekey@latest`, holds only your own files, and updates through Dependabot or `npm run update-housekey`. A module can live in a [repository of its own](docs/module-contract.md#a-module-in-its-own-repository) and be installed from npm or git.

Also in the first release:

- **Live updates.** A change reaches every open app straight away over one connection, from a module route ([`c.publish`](docs/module-contract.md#live-updates)) or from a module that keeps a connection to another service. On Cloudflare this uses one Durable Object per instance, within the free plan. See [Live updates](docs/app-contract.md#live-updates) for apps.
- **Push notifications.** Modules can notify the people with a given permission ("the laundry is done"), and apps get an on/off switch for each device. On iPhone they work in the app on the home screen. See [Notifications](docs/module-contract.md#notifications).
- **Routes for other systems and scheduled work.** A module route can be [protected by a secret](docs/module-contract.md#routes-protected-by-a-secret) instead of a sign-in, so a home automation or another service can call it, and a module can [run jobs](docs/module-contract.md#scheduled-jobs) every few minutes or daily at a set time in the household's time zone.
- **Deleting people.** A disabled person can be deleted for good, for example when a former housemate asks for it: after a passkey confirmation, their devices, invites and the data modules keep for them go with them, shared data stays without their name, and the audit log shows them as a deleted person. See [Shared data](docs/module-contract.md#shared-data) for what modules do.
- **Home Assistant module.** [`@housekey/home-assistant`](https://github.com/UseHousekey/housekey-home-assistant), in a repository of its own, shares the Home Assistant devices you label with the people you choose, with live states, an allowlist of actions, a separate permission for unlocking and opening doors, and notifications from your automations. Family members need no Home Assistant account. It comes with a template and an example home app: `npm create @housekey@latest my-home -- --template home-assistant`, or the template's own Deploy button.

## Ideas, not planned yet

- **Several admins.** Today one person manages the household. Two partners could both be admin, and finer admin rights could let someone only invite people or only sign devices out, without full control.
- **Guest access until a date.** Give a visiting relative access until the day they leave; they are disabled automatically afterwards, so nobody has to remember.
- **Shared, time-limited guest link.** One link for a party, valid for a few hours, that anyone can use to join as a guest. The risk: anyone who gets the link gets in, also when it is forwarded outside the party, so it would only grant what you would show a stranger.
- **Icon variants.** Different home-screen icons and colours per person within one app, so Alice's and Grandma's phones show the same app in their own colour, or a simpler icon for Grandma.
- **Activity log viewer.** The framework already records admin actions, sign-ins and security events, and the admin section lists the latest ones. A fuller viewer would add searching, filtering per person and older entries, and a `c.audit()` API would let modules record their own events (for example "Bob unlocked the front door").
- **App error reports.** Errors in an app on someone's phone are sent to the admin section, so you hear about a broken page before Grandma has to explain it over the phone.
- **Generic data module.** Shared and per-person collections (lists, notes, settings) with permissions, so a simple app needs no server code at all: just HTML and JavaScript.
- **Upload apps from the admin section.** Add or update an app by uploading its files, without a rebuild and redeploy. Handy for people who don't want to use git.
- **Home Assistant bridge at home.** Run the Home Assistant connection on a computer in the house as a [remote module](docs/module-contract.md#remote-modules), so the access token never leaves home.
- **"Only at home" with a signed local check.** Today a module can compare the [client IP](docs/module-contract.md#client-ip) with the home address, which is coarse: it fails with some providers, guest Wi-Fi and VPNs. A small check signed by a device on the home network would prove presence more reliably.
- **Several houses in one instance.** A guide rather than a feature: how one module can control several houses (for example your own and Grandma's), with a Home Assistant target per house and permissions per house.
- **Offline-first data sync.** Apps already open offline; with sync, changes made offline (a shopping list in a shop without signal) are stored on the phone and sent when the connection is back.
- **Durable Objects storage adapter.** Another storage option on Cloudflare, aimed at hosting many separate instances, for example for several families.
- **Separate admin hostname.** Serve the admin section on its own address, such as `admin.family.example.com`, so app pages and admin pages no longer share an origin: a script in an app could not read or drive the admin section in the same browser.
- **Settings people can change themselves.** Let people adjust some of their own settings, such as larger text or their start page, without asking the admin. Rights stay with the admin.
- **Several apps per person.** An instance can already serve several apps, but each person gets one. This idea would let one person install more than one app on a phone, each with its own icon, for example a shopping app and a lights app. The trade-offs:
  - on iPhone, every installed app needs its own pairing, because each installed app has its own cookies;
  - a link from one app to another opens in a browser overlay instead of in the other app;
  - the main address `/` would become a launcher page instead of opening the app;
  - it works best on Android and desktop, where installed apps share the browser's sign-in.

  For most households, one app with a menu based on permissions (plus icon variants) is the better answer.

## How to ask for one

Open an issue, or give a 👍 on the existing one. The [feature request](https://github.com/UseHousekey/housekey/issues/new?template=feature_request.md) form asks what you want to do, for whom in the household, and how you solve it today. Requests and ideas carry the [`idea` label](https://github.com/UseHousekey/housekey/issues?q=label%3Aidea), so the 👍s add up in one place.
