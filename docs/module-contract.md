# Module contract

A module adds server logic to Housekey: API routes, database tables and permissions. Modules are TypeScript objects passed to the framework in your instance's `src/worker.ts` (Cloudflare) and `src/server.ts` (Node), which load the same list. Your own modules go in `modules/<name>`, one npm workspace each. The repository ships one example module, `examples/modules/notes`.

## Trust model

Modules are **trusted code** chosen by the deployer. They run inside the Worker with full access to the database, including the framework's own tables: it can read `hk_meta` (the instance secret), read sessions, passkeys and the audit log, and create a session for anyone. Installing a module is giving its author the admin role. The checks described below catch mistakes, not malicious code. Only install modules you trust, and always use Drizzle's query builder or bound parameters, never string-built SQL.

## Dependencies

A module is an npm package (a workspace in `modules/<name>`) that depends on `@housekey/core` and on exactly the `drizzle-orm` version the framework uses (`0.45.4` today). npm workspaces then share one copy; a second copy of Drizzle gives type errors and query objects the framework's database can't run.

## Interface

Import the types from `@housekey/core`:

```ts
type LocalText = string | ({ en: string } & Record<string, string>); // one string, or one per locale

interface HousekeyModule {
  id: string;                         // ^[a-z][a-z0-9]{1,31}$, not reserved
  name?: LocalText;                   // shown in the admin role editor; defaults to the id
  permissions: ModulePermission[];
  migrations: { id: string; sql: string }[]; // ordered, forward-only
  routes(router: ModuleRouter): void;  // registers routes only: no side effects, may run more than once
}

interface ModulePermission {
  id: string;                         // starts with `${module id}.`
  label?: LocalText;                  // short name in the role editor; defaults to the id
  description: LocalText;             // what it allows, shown under the label
}

type ModuleHandler = (c: ModuleContext) => Response | Promise<Response>;
interface RouteOptions { permission: string } // a declared permission, or "signed-in"

interface ModuleRouter {
  get(path: string, opts: RouteOptions, handler: ModuleHandler): void;
  post(path: string, opts: RouteOptions, handler: ModuleHandler): void;
  put(path: string, opts: RouteOptions, handler: ModuleHandler): void;
  patch(path: string, opts: RouteOptions, handler: ModuleHandler): void;
  delete(path: string, opts: RouteOptions, handler: ModuleHandler): void;
}

interface ModuleContext {
  request: Request;
  url: URL;
  params: Record<string, string>;     // decoded route parameters
  person: { id: string; name: string; permissions: string[]; settings: Record<string, unknown> };
  viewAs: boolean;
  db: HkDb;
  waitUntil(p: Promise<unknown>): void;
  readJson<T = unknown>(opts?: { maxBytes?: number }): Promise<T>;
  json(body: unknown, status?: number): Response;
  error(status: number, code: string, message?: string, options?: { reason?: string }): Response;
}
```

- **`id`**: lowercase letters and digits, no dashes (it is also the table prefix). Reserved because framework URLs use them: `me`, `admin`, `setup`, `hk`, `pair`, `join`, `auth`, `apps`, `manifest`. `hk` is also the prefix of the framework's own migration ids (`hk/0000_init`), so a module can never collide with them. New framework endpoints only go under `/api/hk/`, `/api/me/`, `/api/admin/` and `/api/setup/`, so this list won't grow and no future release takes an id you use.
- **`permissions`**: the permissions the module defines, shown in the admin role editor grouped under the module's `name`. Ids match `^[a-z0-9][a-z0-9._:-]{0,63}$`, start with `<id>.` and are unique. Every permission needs a description. Localised texts need an `en` entry, which is the fallback; the admin sees the instance locale.
- **`person`**: who the request acts for. While the admin views the app as someone, this is the viewed person, with their permissions and settings.
- **`viewAs`**: `true` while the admin views the app as `person`. Writes are already blocked (see below); use it to skip side effects such as "last read" markers in GET handlers.
- **`db`**: `db.orm` is a Drizzle SQLite database (async API); `db.batch([...])` runs several statements atomically. Interactive transactions (`db.orm.transaction`) are not available on any platform; use `db.batch`. Check whether a write hit a row with `RETURNING`, not with driver-specific result metadata. A `select` inside `db.batch` must not return two columns with the same name (for example `id` from two joined tables): alias them, or Cloudflare D1 merges them.
- **`readJson()`**: requires `Content-Type: application/json` (415 otherwise), enforces the size limit (default 64 KB, 413 above it, counted while reading so a missing or wrong `Content-Length` doesn't help) and parses the body (400 `invalid_body` if it isn't JSON). Let its errors propagate: the framework turns them into those 400, 413 and 415 responses. The parsed value can be anything JSON allows, `null` included, so check its shape. Some clients escape every non-ASCII character as `\uXXXX` (six bytes each), so leave room for that when you derive `maxBytes` from a limit in characters or UTF-8 bytes. Non-JSON bodies are the module's own responsibility.
- **`waitUntil()`**: run work after the response is sent.
- **`json()`**: a JSON response; framework security headers are added to every module response. Responses are per person: never mark them `Cache-Control: public`.
- **`error()`**: returns the standard error JSON `{ "error": code, "reason"?: …, "message"?: … }`. Use the framework codes where they fit (`invalid_body`, `not_found`, `payload_too_large`, `forbidden`) so apps can handle them in one place, and `reason` for a machine-readable detail apps can translate. For custom headers, return your own `Response`; the framework headers are still added.

A handler that throws or doesn't return a `Response` answers 500 `internal`; the error is logged. Errors from `readJson()` are the exception: they become 400, 413 or 415, so let them propagate.

### Startup validation

The framework validates all modules when the Worker starts (`createWorker` does so before the first request) and stops with one error listing every problem:

- invalid, reserved or duplicate module ids;
- permission ids that are invalid, duplicated or lack the `<id>.` prefix, and permissions without a description;
- route paths that don't start with `/`, routes registered twice (also when only the parameter names differ, such as `/items/:id` and `/items/:itemId`), and routes whose permission the module didn't declare (`admin` included: module routes can't require framework permissions);
- migration ids that don't match `^[0-9]{4}_[a-z0-9_]+$`, appear twice or are not in ascending order, and migration SQL that breaks the rules below.

`validateModules()` and `lintModuleMigrationSql()` are exported, so a module's own tests can run the same checks.

## Routes and the permission gate

- Routes are mounted at `/api/<id>`. Paths use Hono syntax (`/:noteId`) relative to that mount; the module root is `/`. Register fixed paths (`/search`) before parameter paths (`/:noteId`) at the same level, because the first match wins.
- A trailing slash doesn't matter. `HEAD` is answered by the `GET` handler. Unknown paths and methods return a JSON 404.
- Every route declares a permission: one the module declared, or `"signed-in"` for anyone with a valid session. The framework checks the session and the permission **before** your handler runs, and answers 401 (`unauthenticated` or `revoked`) or 403 `forbidden` otherwise. There are no unauthenticated module routes in v1.
- Requests that change something (anything other than GET/HEAD) must pass the framework's same-origin check (403 `bad_origin`); this already happens before your handler.
- **GET handlers must not write.** When the admin views the app as someone, the framework blocks all other methods with 403 `view_as_read_only`, and relies on GET being read-only.
- Store data per person with `ctx.person.id`.
- Bound per-person growth (a maximum count or size). D1 limits are per instance, so one person's loop affects everyone.

## Shared data

For household-wide data (a shared shopping list), drop the `person_id` filter and authorise by permission. Store who added something as a person id (`added_by TEXT REFERENCES hk_person(id) ON DELETE SET NULL`), and resolve names when reading, with a join on `hkPerson` (alias the columns inside `db.batch`).

`hkPerson`, exported by `@housekey/core`, is the only framework table a module may use in queries. It is read-only: never write to it. Only its `id`, `name` and `disabledAt` columns are stable; every other framework table is internal and may change in any release. People are disabled, not deleted, in v1; foreign keys to `hk_person` still declare what happens on deletion (below), so data stays correct once deletion exists.

## Tables and migrations

- Tables, indexes, triggers and views must be named `<id>_...` (for example `notes_note`), also when renamed with `ALTER TABLE … RENAME TO`, and indexes and triggers may only be created on the module's own tables.
- A foreign key to `hk_person` must say what happens when the person is deleted: `ON DELETE CASCADE` for data that belongs to the person (their notes), `ON DELETE SET NULL` for shared data that stays (a list someone created). drizzle-kit's `ON UPDATE no action ON DELETE cascade` form is accepted.
- A migration's `sql` may contain several statements separated by a line `--> statement-breakpoint` (drizzle-kit's output format). Each statement runs separately; put exactly one statement between breakpoints. A trigger body (`BEGIN … END`) counts as part of its `CREATE TRIGGER` statement.
- Allowed statements: `CREATE TABLE`, `CREATE INDEX`, `CREATE TRIGGER`, `CREATE VIEW`, `ALTER TABLE`, `DROP`, `INSERT`, `REPLACE`, `UPDATE` and `DELETE`, each on the module's own objects. Rejected:
  - any other statement;
  - creating or changing an object without the `<id>_` prefix, or in another schema (`temp.`);
  - temporary objects (`CREATE TEMP …`): they vanish with the connection while the migration stays recorded, and D1 refuses them;
  - any name starting with `hk_` or `sqlite_`, quoted or not and also as a string, except a foreign key `REFERENCES hk_person`;
  - `PRAGMA`, `ATTACH`, `DETACH` and transaction control (`BEGIN`, `COMMIT`, `END`, `ROLLBACK`, `SAVEPOINT`, `RELEASE`): each migration already runs in its own transaction. Plan schema changes so they need no `PRAGMA`, for example add a new table, copy the data, and drop the old table in a later release.
- Not checked: what a statement reads (sub-selects on other modules' tables), the statements inside a trigger body, and anything the module does through `db` at runtime.
- Migrations run automatically after the framework's own, each atomically, recorded as `<id>/<migration id>` (for example `notes/0001_init`). They are forward-only: never edit or remove an applied migration.
- **A failing migration stops the instance**: every request answers 500 until a fixed release is deployed. Migrations that depend on existing data (copying, converting, adding a `UNIQUE` index) can fail on real data that your test data doesn't have: test them against a copy (`wrangler d1 export` gives you one).
- **Stay compatible with the previous release.** During a deploy, old and new code briefly run against the same database. Add columns and tables first; drop or rename only in a later release, once no running code uses them.

### Writing migrations with drizzle-kit

You can define tables with Drizzle's `sqliteTable` and let `drizzle-kit generate` write the SQL. Point it at a schema file with only the module's tables, and write the foreign key to `hk_person` in SQL rather than with `.references(() => hkPerson.id)`. Paste each generated file into a migration entry, `--> statement-breakpoint` lines included. The framework doesn't read drizzle-kit's journal; the `migrations` list is the only source.

## Testing a module

Module tests run in the workers test project (`npm test`), from `modules/<name>/test/*.test.ts`. `@housekey/test-support` gives them an in-memory instance: `makeCore({ modules })`, `joinAs`, `makeAdmin`, `adminApi`, `cookieHeader` and `ORIGIN`. It is a convenience for this repository's tests, without a stability promise. `examples/modules/notes/test` shows how.

## Example: notes

`examples/modules/notes` is a complete module, used by the example notes app (`examples/apps/notes`):

- table `notes_note` (foreign key to `hk_person` with `ON DELETE CASCADE`) and an index on `(person_id, updated_at)`;
- permissions `notes.read` and `notes.write`, with English and Dutch labels;
- `GET /api/notes` lists the person's own notes, `POST /api/notes` creates one (201), `PUT /api/notes/:id` edits and `DELETE /api/notes/:id` deletes one (204). Every query filters on `ctx.person.id`, so another person's note answers 404;
- a note body is a non-empty string of at most 4 KB in UTF-8 (413 `payload_too_large` above that), and the list returns the 500 most recently changed notes.

In outline:

```ts
import type { HousekeyModule } from '@housekey/core';

export const notes: HousekeyModule = {
  id: 'notes',
  name: { en: 'Notes', nl: 'Notities' },
  permissions: [
    { id: 'notes.read', label: 'Read notes', description: 'See their own notes.' },
    { id: 'notes.write', label: 'Write notes', description: 'Create, edit and delete their own notes.' },
  ],
  migrations: [{ id: '0001_init', sql: 'CREATE TABLE notes_note (…)' }],
  routes(r) {
    r.get('/', { permission: 'notes.read' }, async (c) => c.json({ notes: await listNotes(c.db, c.person.id) }));
    r.post('/', { permission: 'notes.write' }, async (c) => {
      const input = await c.readJson<{ body?: unknown } | null>({ maxBytes: 4096 * 6 + 1024 });
      const body = input?.body;
      if (typeof body !== 'string' || !body.trim()) return c.error(400, 'invalid_body');
      return c.json({ note: await createNote(c.db, c.person.id, body) }, 201);
    });
  },
};
```

Modules are wired up in `src/worker.ts`, and the same list in `src/server.ts` for the Node server (a test checks that the two match):

```ts
import { createWorker } from '@housekey/cloudflare';
import { notes } from '@housekey/example-notes-module';
import { apps } from './generated/registry';

export default createWorker({ apps, modules: [notes] });
```

To add your own module, put it in `modules/<name>` with its own `package.json` (run `npm install` once so the workspace is linked), import it in `src/worker.ts` and `src/server.ts`, add it to the `modules` list in both and deploy. Removing a module leaves its tables in place; roles that still grant its permissions show them in the role editor as "not declared by a module".
