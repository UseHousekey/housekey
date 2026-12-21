# Security policy

## Reporting a vulnerability

Please report security problems privately through GitHub's **Report a vulnerability** button on the [Security tab](https://github.com/UseHousekey/housekey/security) of this repository. Do not open a public issue or pull request for them.

A useful report says what an attacker can do, what they need for it (an invite link, a member's device, network access) and how to reproduce it. You will get a first answer within a week. Fixes are released as soon as they are ready, and the advisory credits you unless you prefer otherwise.

## Supported versions

Only the latest release of the `@housekey` packages gets security fixes, as a new version on npm with a `Security` entry in the [changelog](CHANGELOG.md). Instances take it through Dependabot's pull request, which comes a week after the release, or right away with `npm run update-housekey` (see [Updating](https://github.com/UseHousekey/housekey-starter#updating) in the starter's README).

## Scope

Housekey's security model (sessions, invites, admin step-up, viewing as another person, pairing, headers) is described in [docs/architecture.md](docs/architecture.md#security-model). The [starter](https://github.com/UseHousekey/housekey-starter) (its Docker files, Compose example and workflows) is covered too; report its problems here. Problems in apps or modules that an instance owner wrote themselves, or installed from someone else, are outside Housekey, unless the framework makes them easy to get wrong.
