# Module contract

> Housekey is under construction. This contract describes v1 and is **planned** until the module slot lands.

A module adds server logic to Housekey: API routes, database tables and permissions. Modules are TypeScript objects passed to the framework in your instance's `src/worker.ts`.

## Trust model

Modules are **trusted code** chosen by the deployer. They run inside the Worker with full access to the database. The checks described below catch mistakes, not malicious code. Only install modules you trust, and always use Drizzle's query builder or bound parameters, never string-built SQL.

## Interface

```ts
export interface HousekeyModule {
  id: string;                                          // ^[a-z][a-z0-9]{1,31}$
  permissions: { id: string; description: string }[]; // each id starts with `${id}.`
  migrations: { id: string; sql: string }[];           // ordered, forward-only
  routes(router: ModuleRouter): void;
}

type Handler = (c: ModuleContext) => Response | Promise<Response>;
interface RouteOptions { permission: string }         // a declared permission, or "signed-in"

interface ModuleRouter {
  get(path: string, opts: RouteOptions, handler: Handler): void;
  post(path: string, opts: RouteOptions, handler: Handler): void;
  put(path: string, opts: RouteOptions, handler: Handler): void;
  patch(path: string, opts: RouteOptions, handler: Handler): void;
  delete(path: string, opts: RouteOptions, handler: Handler): void;
}

interface ModuleContext {
  request: Request;
  url: URL;
  params: Record<string, string>;
  person: { id: string; name: string; permissions: string[]; settings: Record<string, unknown> };
  viewAs: boolean;
  db: HkDb;
  waitUntil(p: Promise<unknown>): void;
  readJson<T = unknown>(opts?: { maxBytes?: number }): Promise<T>;
  json(body: unknown, status?: number): Response;
  error(status: number, code: string, message?: string): Response;
}
```

- **`id`**: lowercase letters and digits, no dashes (it is the table prefix). Reserved: `me`, `admin`, `setup`, `hk`, `pair`, `join`, `auth`, `apps`, `manifest`.
- **`permissions`**: the permissions the module defines, shown in the admin role editor. Permission ids match `^[a-z0-9][a-z0-9._:-]{0,63}$` and start with `<id>.`.
- **`db`**: `db.orm` is a Drizzle SQLite database (async API); `db.batch([...])` runs several statements atomically. Check whether a write hit a row with `RETURNING`, not with driver-specific result metadata.
- **`readJson()`**: requires `Content-Type: application/json`, enforces the size limit (default 64 KB) and parses the body. It responds with 415, 413 or 400 errors. Non-JSON bodies are the module's own responsibility.
- **`waitUntil()`**: run work after the response is sent.
- **`error()`**: returns the standard error JSON `{ "error": code, "message"?: … }`.

Invalid ids, reserved ids, wrong permission prefixes and invalid migrations stop the Worker at startup with a clear error.

## Routes and the permission gate

- Routes are mounted at `/api/<id>`. Paths use Hono syntax (`/:noteId`) relative to that mount; the module root is `/`.
- A trailing slash doesn't matter. `HEAD` is answered by the `GET` handler. Unknown paths return a JSON 404.
- Every route declares a permission: one the module declared, or `"signed-in"` for anyone with a valid session. The framework checks the session and the permission **before** your handler runs, and returns 401 or 403 otherwise. There are no unauthenticated module routes in v1.
- Requests that change something (anything other than GET/HEAD) must pass the framework's same-origin check; this already happens before your handler.
- **GET handlers must not write.** When the admin views the app as someone (`ctx.viewAs` is `true`), the framework blocks all other methods with 403 `view_as_read_only`, and relies on GET being read-only.
- Store data per person with `ctx.person.id`. People are disabled, not deleted, in v1; keying data by person id leaves room for a delete hook later.

## Tables and migrations

- Tables, indexes, triggers and views must be named `<id>_...` (for example `notes_note`).
- A migration's `sql` may contain several statements separated by a line `--> statement-breakpoint` (drizzle-kit's output format). Each statement runs separately.
- Each statement is checked when the module is registered. Rejected:
  - creating a table, index, trigger or view without the `<id>_` prefix;
  - any reference to an `hk_` or `sqlite_` table, except a foreign key `REFERENCES hk_person`;
  - `PRAGMA`, `ATTACH`, `BEGIN` and `COMMIT` (each migration already runs in its own transaction). Plan schema changes so they need no `PRAGMA`, for example add a new table, copy the data, and drop the old table in a later release.
- Migrations run automatically after the framework's own, each atomically, recorded as `<id>/<migration id>`. They are forward-only: never edit or remove an applied migration.
- **Stay compatible with the previous release.** During a deploy, old and new code briefly run against the same database. Add columns and tables first; drop or rename only in a later release, once no running code uses them.

## Example: notes

The repository includes an example module in `examples/modules/notes`. In outline:

```ts
import type { HousekeyModule } from '@housekey/core';

export const notes: HousekeyModule = {
  id: 'notes',
  permissions: [
    { id: 'notes.read', description: 'Read own notes' },
    { id: 'notes.write', description: 'Create, edit and delete own notes' },
  ],
  migrations: [
    {
      id: '0001_init',
      sql: `CREATE TABLE notes_note (
  id TEXT PRIMARY KEY,
  person_id TEXT NOT NULL REFERENCES hk_person(id),
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX notes_note_person ON notes_note(person_id);`,
    },
  ],
  routes(r) {
    r.get('/', { permission: 'notes.read' }, async (c) => {
      const rows = await listNotes(c.db, c.person.id);
      return c.json(rows);
    });
    r.post('/', { permission: 'notes.write' }, async (c) => {
      const { body } = await c.readJson<{ body: string }>({ maxBytes: 4096 });
      if (typeof body !== 'string') return c.error(400, 'invalid_body');
      return c.json(await createNote(c.db, c.person.id, body), 201);
    });
  },
};
```

Wire it up in `src/worker.ts`:

```ts
import { createWorker } from '@housekey/cloudflare';
import { apps } from './generated/registry';
import { notes } from './modules/notes';

export default createWorker({ apps, modules: [notes] });
```

The example also has `PUT /:id` and `DELETE /:id`, each limited to the person's own notes.
