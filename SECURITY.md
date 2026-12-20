# Security policy

## Reporting a vulnerability

Please report security problems privately through GitHub's **Report a vulnerability** button on the [Security tab](https://github.com/UseHousekey/housekey/security) of this repository. Do not open a public issue or pull request for them.

A useful report says what an attacker can do, what they need for it (an invite link, a member's device, network access) and how to reproduce it. You will get a first answer within a week. Fixes are released as soon as they are ready, and the advisory credits you unless you prefer otherwise.

## Supported versions

Only the latest release gets security fixes. Instances update by pulling the new version (see **Updating** in the README).

## Scope

Housekey's security model (sessions, invites, admin step-up, viewing as another person, pairing, headers) is described in [docs/architecture.md](docs/architecture.md#security-model). Problems in apps or modules that an instance owner wrote themselves are outside Housekey, unless the framework makes them easy to get wrong.
