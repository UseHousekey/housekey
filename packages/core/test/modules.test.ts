import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  API_CSP,
  coreMigrations,
  createHousekey,
  lintCoreMigrationSql,
  lintModuleMigrationSql,
  ModuleError,
  people,
  roles,
  sessions,
  validateModules,
  type HousekeyModule,
  type ModuleContext,
} from '@housekey/core/internal';
import { adminApi, makeAdmin } from '../../testing/src/admin';
import { cookieHeader, emptyDb, execute, joinAs, makeCore, ORIGIN, queryRows, type TestCore } from '../../testing/src/helpers';

type Spy = ReturnType<typeof vi.fn<(c: ModuleContext) => Response | Promise<Response>>>;

function testModule(spy: Spy, overrides: Partial<HousekeyModule> = {}): HousekeyModule {
  return {
    id: 'test',
    name: { en: 'Test module', nl: 'Testmodule' },
    permissions: [
      { id: 'test.read', label: 'Read', description: { en: 'Read things', nl: 'Dingen lezen' } },
      { id: 'test.write', description: 'Write things' },
    ],
    migrations: [
      {
        id: '0001_init',
        sql: `CREATE TABLE test_item (id TEXT PRIMARY KEY NOT NULL, person_id TEXT NOT NULL REFERENCES hk_person(id) ON DELETE CASCADE, body TEXT NOT NULL, edits INTEGER NOT NULL DEFAULT 0);
--> statement-breakpoint
CREATE INDEX test_item_person ON test_item (person_id);`,
      },
      {
        id: '0002_trigger',
        sql: `CREATE TRIGGER test_item_edits AFTER UPDATE OF body ON test_item
BEGIN
  UPDATE test_item SET edits = edits + 1 WHERE id = NEW.id;
END;`,
      },
    ],
    routes(r) {
      r.get('/', { permission: 'test.read' }, spy);
      r.get('/items/:itemId', { permission: 'test.read' }, spy);
      r.post('/items', { permission: 'test.write' }, spy);
      r.put('/items/:itemId', { permission: 'test.write' }, spy);
      r.patch('/items/:itemId', { permission: 'test.write' }, spy);
      r.delete('/items/:itemId', { permission: 'test.write' }, spy);
      r.get('/whoami', { permission: 'signed-in' }, spy);
    },
    ...overrides,
  };
}

function lastContext(spy: Spy): ModuleContext {
  return spy.mock.calls.at(-1)![0];
}

describe('module validation at startup', () => {
  const ok = () => testModule(vi.fn());
  const problems = (modules: HousekeyModule[]): string[] => {
    try {
      validateModules(modules);
      return [];
    } catch (err) {
      expect(err).toBeInstanceOf(ModuleError);
      return (err as ModuleError).problems;
    }
  };

  it('accepts a valid module', () => {
    expect(problems([ok()])).toEqual([]);
  });

  it('rejects invalid module ids', () => {
    for (const id of ['Test', 't', 'my-notes', 'my_notes', '1notes', 'a'.repeat(33), '']) {
      expect(problems([{ ...ok(), id }]), id).toHaveLength(1);
    }
  });

  it('rejects reserved ids', () => {
    for (const id of ['me', 'admin', 'setup', 'hk', 'pair', 'join', 'auth', 'apps', 'manifest']) {
      expect(problems([{ ...ok(), id, permissions: [], routes: () => {} }]).join(), id).toMatch(/reserved/);
    }
  });

  it('rejects duplicate module ids', () => {
    expect(problems([ok(), ok()]).join()).toMatch(/registered twice/);
  });

  it('rejects permissions without the module prefix, invalid or duplicate permissions and missing descriptions', () => {
    const base = ok();
    expect(problems([{ ...base, permissions: [...base.permissions, { id: 'notes.read', description: 'x' }] }]).join()).toMatch(/must start with "test\."/);
    expect(problems([{ ...base, permissions: [...base.permissions, { id: 'test', description: 'x' }] }]).join()).toMatch(/must start with "test\."/);
    expect(problems([{ ...base, permissions: [...base.permissions, { id: 'test.Bad', description: 'x' }] }]).join()).toMatch(/not a valid permission/);
    expect(problems([{ ...base, permissions: [...base.permissions, { id: 'test.read', description: 'x' }] }]).join()).toMatch(/declared twice/);
    expect(problems([{ ...base, permissions: [...base.permissions, { id: 'test.x', description: '' }] }]).join()).toMatch(/needs a description/);
    expect(problems([{ ...base, permissions: [...base.permissions, { id: 'test.x', description: { nl: 'alleen nl' } as never }] }]).join()).toMatch(
      /needs a description/,
    );
  });

  it('rejects routes with an undeclared permission or a bad path, and duplicate routes', () => {
    const route = (register: HousekeyModule['routes']) => problems([{ ...ok(), routes: register }]).join();
    expect(route((r) => r.get('/', { permission: 'notes.read' }, () => new Response()))).toMatch(/not declared/);
    expect(route((r) => r.get('/', { permission: 'admin' }, () => new Response()))).toMatch(/not declared/);
    expect(route((r) => r.get('items', { permission: 'test.read' }, () => new Response()))).toMatch(/must start with/);
    expect(route((r) => r.get('/a?b', { permission: 'test.read' }, () => new Response()))).toMatch(/must start with/);
    expect(route((r) => [r.get('/a', { permission: 'test.read' }, () => new Response()), r.get('/a/', { permission: 'test.read' }, () => new Response())])).toMatch(
      /registered twice/,
    );
    expect(route((r) => r.get('/', { permission: 'signed-in' }, () => new Response()))).toBe('');
    expect(route(() => {
      throw new Error('boom');
    })).toMatch(/routes\(\) threw: boom/);
  });

  it('rejects routes that differ only in parameter names', () => {
    const route = (register: HousekeyModule['routes']) => problems([{ ...ok(), routes: register }]).join();
    expect(route((r) => [r.get('/items/:id', { permission: 'test.read' }, () => new Response()), r.get('/items/:itemId', { permission: 'test.read' }, () => new Response())])).toMatch(
      /registered twice/,
    );
    expect(route((r) => [r.get('/items/:id', { permission: 'test.read' }, () => new Response()), r.put('/items/:itemId', { permission: 'test.write' }, () => new Response())])).toBe('');
  });

  it('requires migrations in ascending order', () => {
    const list = [
      { id: '0002_b', sql: 'CREATE TABLE test_b (x)' },
      { id: '0001_a', sql: 'CREATE TABLE test_a (x)' },
    ];
    expect(problems([{ ...ok(), migrations: list }])).toEqual([expect.stringMatching(/ascending order/)]);
  });

  it('rejects invalid and duplicate migration ids and invalid migration SQL', () => {
    const migrations = (list: HousekeyModule['migrations']) => problems([{ ...ok(), migrations: list }]).join();
    expect(migrations([{ id: '1_init', sql: 'CREATE TABLE test_a (x)' }])).toMatch(/must match/);
    expect(migrations([{ id: '0001_Init', sql: 'CREATE TABLE test_a (x)' }])).toMatch(/must match/);
    expect(migrations([{ id: '0001-init', sql: 'CREATE TABLE test_a (x)' }])).toMatch(/must match/);
    expect(migrations([{ id: '0001_init', sql: 'CREATE TABLE test_a (x)' }, { id: '0001_init', sql: 'CREATE TABLE test_b (x)' }])).toMatch(/listed twice/);
    expect(migrations([{ id: '0001_init', sql: 'CREATE TABLE other_a (x)' }])).toMatch(/0001_init.*names must start with "test_"/);
  });

  it('stops createHousekey with the list of problems', () => {
    const bad = { ...ok(), id: 'admin' };
    expect(() => createHousekey({ db: {} as never, assets: { fetch: async () => new Response() }, modules: [bad] })).toThrow(ModuleError);
  });
});

describe('module migration SQL checks', () => {
  const lint = (sql: string) => lintModuleMigrationSql('test', sql);

  it('accepts own tables, indexes, triggers and views, and a foreign key to hk_person', () => {
    expect(lint('CREATE TABLE test_a (id TEXT PRIMARY KEY, person_id TEXT REFERENCES hk_person(id) ON DELETE CASCADE)')).toEqual([]);
    expect(lint('CREATE TABLE IF NOT EXISTS "test_b" (x) ;')).toEqual([]);
    expect(lint('CREATE UNIQUE INDEX IF NOT EXISTS test_a_x ON test_a (x)')).toEqual([]);
    expect(lint('CREATE VIEW test_v AS SELECT CASE WHEN x THEN 1 END AS y FROM test_a')).toEqual([]);
    expect(lint('ALTER TABLE test_a ADD COLUMN y TEXT')).toEqual([]);
    expect(lint('DROP TABLE IF EXISTS main.test_old')).toEqual([]);
    expect(lint("INSERT INTO test_a (id, note) VALUES ('1', 'about it; COMMIT -- not a comment')")).toEqual([]);
    expect(lint('UPDATE test_a SET x = 1 -- touches hk_person? no, a comment')).toEqual([]);
    expect(lint('DELETE FROM test_a WHERE x IS NULL')).toEqual([]);
  });

  it('accepts a trigger whose body has its own BEGIN … END and semicolons', () => {
    expect(
      lint(`CREATE TRIGGER IF NOT EXISTS test_a_touch AFTER UPDATE ON test_a FOR EACH ROW
BEGIN
  UPDATE test_a SET n = CASE WHEN n IS NULL THEN 1 ELSE n + 1 END WHERE id = NEW.id;
  DELETE FROM test_log WHERE id = OLD.id;
END;`),
    ).toEqual([]);
  });

  it('rejects unprefixed tables, indexes, triggers and views', () => {
    expect(lint('CREATE TABLE notes (x)')).toHaveLength(1);
    expect(lint('CREATE TABLE tests_a (x)')).toHaveLength(1);
    expect(lint('CREATE INDEX idx ON test_a (x)')).toHaveLength(1);
    expect(lint('CREATE INDEX test_idx ON other_a (x)')).toHaveLength(1);
    expect(lint('CREATE TRIGGER t AFTER INSERT ON test_a BEGIN SELECT 1; END')).toHaveLength(1);
    expect(lint('CREATE TRIGGER test_t AFTER INSERT ON other_a BEGIN SELECT 1; END')).toHaveLength(1);
    expect(lint('CREATE VIEW v AS SELECT 1')).toHaveLength(1);
    expect(lint('CREATE TEMP VIEW other_v AS SELECT 1')).toHaveLength(1);
    expect(lint('ALTER TABLE other_a ADD COLUMN y')).toHaveLength(1);
    expect(lint('INSERT INTO other_a VALUES (1)')).toHaveLength(1);
    expect(lint('CREATE TABLE temp.test_a (x)')).toHaveLength(1);
  });

  it('rejects framework and sqlite_ names except REFERENCES hk_person', () => {
    expect(lint('CREATE TABLE test_a (x TEXT REFERENCES hk_session(id))')).toHaveLength(1);
    expect(lint('ALTER TABLE hk_person ADD COLUMN y TEXT')).toHaveLength(1);
    expect(lint('INSERT INTO test_a SELECT id FROM hk_person')).toHaveLength(1);
    expect(lint('CREATE TRIGGER test_t AFTER INSERT ON test_a BEGIN DELETE FROM hk_audit; END')).toHaveLength(1);
    expect(lint('CREATE VIEW test_v AS SELECT * FROM "hk_session"')).toHaveLength(1);
    expect(lint('CREATE VIEW test_v AS SELECT * FROM sqlite_master')).toHaveLength(1);
    expect(lint('DROP TABLE hk_meta')).toHaveLength(1);
  });

  it('rejects PRAGMA, ATTACH and top-level transaction control', () => {
    for (const sql of [
      'PRAGMA foreign_keys = OFF',
      'PRAGMA defer_foreign_keys = on',
      "ATTACH DATABASE 'x.db' AS x",
      'BEGIN TRANSACTION',
      'BEGIN',
      'COMMIT',
      'END TRANSACTION',
      'ROLLBACK',
      'SAVEPOINT s1',
      'RELEASE s1',
      'CREATE TABLE test_a (x);\nCOMMIT;',
    ]) {
      expect(lint(sql), sql).toHaveLength(1);
    }
    expect(lint('CREATE TRIGGER test_t AFTER INSERT ON test_a BEGIN SELECT 1; END; COMMIT')).toHaveLength(1);
  });

  it('rejects several statements in one step and other statement kinds', () => {
    expect(lint('CREATE TABLE test_a (x); CREATE TABLE test_b (y);')[0]).toMatch(/statement-breakpoint/);
    expect(lint('VACUUM')).toHaveLength(1);
    expect(lint('SELECT 1')).toHaveLength(1);
    expect(lint('')).toHaveLength(1);
  });

  it('ends a trigger body at the END that balances BEGIN, so nothing can hide after it', () => {
    const trigger = 'CREATE TRIGGER test_t AFTER INSERT ON test_a BEGIN UPDATE test_a SET n = 1; END';
    expect(lint(`${trigger}; UPDATE other_t SET x = CASE WHEN 1 THEN 2 END`)).toHaveLength(1);
    expect(lint(`${trigger}; END`)).toHaveLength(1);
    expect(lint(`${trigger}; DROP TABLE other_x; CREATE TRIGGER test_u AFTER DELETE ON test_a BEGIN SELECT 1; END`)).toHaveLength(1);
    expect(lint('CREATE TRIGGER test_t AFTER INSERT ON test_a BEGIN UPDATE test_a SET n = 1;')).toHaveLength(1);
    expect(
      lint('CREATE TRIGGER test_t AFTER INSERT ON test_a BEGIN UPDATE test_a SET n = CASE WHEN n IS NULL THEN 1 ELSE CASE WHEN n > 9 THEN 9 ELSE n + 1 END END; END;'),
    ).toEqual([]);
  });

  it('treats quoted identifiers and string literals as such', () => {
    expect(lint('CREATE TABLE test_a ("c--", y); DROP TABLE hk_person')).toHaveLength(1);
    expect(lint('CREATE TABLE test_a ("c--", [d\'], y)')).toEqual([]);
    expect(lint("INSERT INTO test_x SELECT * FROM 'hk_session'")).toHaveLength(1);
  });

  it('rejects temporary objects and renames out of the prefix', () => {
    expect(lint('CREATE TEMP TABLE test_t (x)')).toHaveLength(1);
    expect(lint('CREATE TEMPORARY TRIGGER test_t AFTER INSERT ON test_a BEGIN SELECT 1; END')).toHaveLength(1);
    expect(lint('ALTER TABLE test_a RENAME TO other_x')).toHaveLength(1);
    expect(lint("ALTER TABLE test_a RENAME TO 'hk_evil'")).toHaveLength(1);
    expect(lint('ALTER TABLE test_a RENAME TO temp.test_b')).toHaveLength(1);
    expect(lint('ALTER TABLE test_a RENAME TO test_b')).toEqual([]);
    expect(lint('ALTER TABLE test_a RENAME COLUMN x TO y')).toEqual([]);
  });

  it('requires ON DELETE CASCADE or SET NULL on a foreign key to hk_person', () => {
    expect(lint('CREATE TABLE test_a (p TEXT REFERENCES hk_person(id))')).toHaveLength(1);
    expect(lint('CREATE TABLE test_a (p TEXT REFERENCES hk_person(id) ON DELETE no action)')).toHaveLength(1);
    expect(lint('CREATE TABLE test_a (p TEXT REFERENCES hk_person(id) ON DELETE CASCADE)')).toEqual([]);
    expect(lint('CREATE TABLE test_a (p TEXT REFERENCES hk_person ON DELETE SET NULL)')).toEqual([]);
    expect(
      lint('CREATE TABLE `test_a` (`p` text, FOREIGN KEY (`p`) REFERENCES `hk_person`(`id`) ON UPDATE no action ON DELETE cascade)'),
    ).toEqual([]);
    expect(lint('CREATE TABLE test_a (p TEXT REFERENCES hk_person(id) ON DELETE CASCADE, q TEXT REFERENCES hk_person(id))')).toHaveLength(1);
  });

  it('keeps the framework lint separate: triggers allowed, transaction control and PRAGMA foreign_keys rejected', () => {
    expect(lintCoreMigrationSql('CREATE TRIGGER hk_t AFTER INSERT ON hk_a BEGIN SELECT 1; END;')).toEqual([]);
    expect(lintCoreMigrationSql('ROLLBACK')).toHaveLength(1);
    expect(lintCoreMigrationSql('SAVEPOINT a')).toHaveLength(1);
    expect(lintCoreMigrationSql('RELEASE a')).toHaveLength(1);
    expect(lintCoreMigrationSql('PRAGMA foreign_keys = off')).toHaveLength(1);
    for (const m of coreMigrations) expect(lintCoreMigrationSql(m.sql)).toEqual([]);
  });
});

describe('module routes', () => {
  let core: TestCore;
  let spy: Spy;
  let alice: { personId: string; token: string };

  beforeEach(async () => {
    spy = vi.fn(async (c: ModuleContext) => c.json({ ok: true, params: c.params }));
    core = await makeCore({ modules: [testModule(spy)] });
    alice = await joinAs(core, 'Alice');
    const role = await roles.createRole(core.svc, { name: 'testers', permissions: ['test.read', 'test.write'] });
    await roles.assignRole(core.svc, alice.personId, role.id);
  });

  const get = (path: string, token?: string, init: RequestInit = {}) =>
    core.request(path, { ...init, headers: { ...(token ? cookieHeader(token) : {}), ...(init.headers as Record<string, string>) } });
  const send = (method: string, path: string, token: string, body: unknown = {}, headers: Record<string, string> = {}) =>
    core.request(path, { method, headers: { Origin: ORIGIN, 'Content-Type': 'application/json', ...cookieHeader(token), ...headers }, body: JSON.stringify(body) });

  it('runs migrations after the framework, recorded as <module>/<id>, and the trigger works', async () => {
    const db = await emptyDb();
    const fresh = createHousekey({ db, assets: { fetch: async () => new Response(null, { status: 404 }) }, modules: [testModule(spy)] });
    await fresh.fetch(new Request(`${ORIGIN}/api/me`), { platform: { clientIp: null, waitUntil: () => {} } });
    const results = await queryRows<{ id: string }>('SELECT id FROM hk_migrations ORDER BY rowid');
    expect(results.map((r) => r.id)).toEqual([...coreMigrations.map((m) => m.id), 'test/0001_init', 'test/0002_trigger']);

    const person = await people.createPerson(core.svc, { name: 'Trigger' });
    await execute("INSERT INTO test_item (id, person_id, body) VALUES ('i1', ?, 'a')", person.id);
    await execute("UPDATE test_item SET body = 'b' WHERE id = 'i1'");
    expect(await queryRows("SELECT edits FROM test_item WHERE id = 'i1'")).toEqual([{ edits: 1 }]);
  });

  it('answers 401 and 403 before the handler runs', async () => {
    const res = await get('/api/test');
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'unauthenticated' });

    const bob = await joinAs(core, 'Bob');
    const forbidden = await get('/api/test', bob.token);
    expect(forbidden.status).toBe(403);
    expect(await forbidden.json()).toEqual({ error: 'forbidden' });
    expect((await send('POST', '/api/test/items', bob.token)).status).toBe(403);

    await sessions.revokeSession(core.svc, (await sessions.listSessions(core.svc, alice.personId))[0]!.id);
    const revoked = await get('/api/test', alice.token);
    expect(revoked.status).toBe(401);
    expect(await revoked.json()).toEqual({ error: 'revoked' });
    expect(spy).not.toHaveBeenCalled();
  });

  it('lets anyone signed in use a "signed-in" route', async () => {
    const bob = await joinAs(core, 'Bob');
    expect((await get('/api/test/whoami', bob.token)).status).toBe(200);
    expect(lastContext(spy).person).toEqual({ id: bob.personId, name: 'Bob', permissions: [], settings: {} });
  });

  it('gives the handler the person, params, url, database and view-as flag', async () => {
    await people.setPersonSettings(core.svc, alice.personId, { big: true });
    const res = await get('/api/test/items/a%20b?x=1', alice.token);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, params: { itemId: 'a b' } });
    const ctx = lastContext(spy);
    expect(ctx.person).toEqual({ id: alice.personId, name: 'Alice', permissions: ['test.read', 'test.write'], settings: { big: true } });
    expect(ctx.viewAs).toBe(false);
    expect(ctx.url.searchParams.get('x')).toBe('1');
    expect(ctx.request.method).toBe('GET');
    expect(ctx.db).toBe(core.svc.db);
  });

  it('sends the framework API headers on module responses', async () => {
    const res = await get('/api/test', alice.token);
    expect(res.headers.get('Content-Type')).toMatch(/^application\/json/);
    expect(res.headers.get('Content-Security-Policy')).toBe(API_CSP);
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
  });

  // The page clears what apps kept when the session ends, but it can't reach the HTTP cache.
  it('never lets a response to a request with a session cookie be stored, whatever the route set', async () => {
    const cached = testModule(spy, {
      routes(r) {
        r.get('/photo', { permission: 'signed-in' }, () => new Response('jpeg', { headers: { 'Cache-Control': 'private, max-age=3600' } }));
      },
    });
    const withPhoto = await makeCore({ modules: [cached] });
    const bob = await joinAs(withPhoto, 'Bob');
    const res = await withPhoto.request('/api/test/photo', { headers: cookieHeader(bob.token) });
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
  });

  it('ignores a trailing slash, answers HEAD from GET and returns JSON 404s for unknown paths and methods', async () => {
    expect((await get('/api/test/', alice.token)).status).toBe(200);
    expect((await get('/api/test/items/1/', alice.token)).status).toBe(200);
    const head = await get('/api/test/items/1', alice.token, { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
    expect(lastContext(spy).request.method).toBe('HEAD');
    for (const res of [await get('/api/test/nope', alice.token), await get('/api/test/items', alice.token), await send('POST', '/api/test', alice.token)]) {
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'not_found' });
    }
    expect(spy).toHaveBeenCalledTimes(3);
  });

  it('applies the Origin check to module writes', async () => {
    for (const origin of [undefined, 'null', 'https://evil.test']) {
      const headers: Record<string, string> = { 'Content-Type': 'application/json', ...cookieHeader(alice.token) };
      if (origin) headers.Origin = origin;
      const res = await core.request('/api/test/items', { method: 'POST', headers, body: '{}' });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'bad_origin' });
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it('readJson() answers 415, 413 and 400', async () => {
    spy.mockImplementation(async (c) => c.json(await c.readJson({ maxBytes: 32 })));
    expect(await (await send('POST', '/api/test/items', alice.token, { a: 1 })).json()).toEqual({ a: 1 });
    const wrongType = await send('POST', '/api/test/items', alice.token, {}, { 'Content-Type': 'text/plain' });
    expect(wrongType.status).toBe(415);
    expect(await wrongType.json()).toMatchObject({ error: 'unsupported_media_type' });
    const big = await send('PUT', '/api/test/items/1', alice.token, { body: 'x'.repeat(40) });
    expect(big.status).toBe(413);
    expect(await big.json()).toMatchObject({ error: 'payload_too_large' });
    const broken = await core.request('/api/test/items/1', {
      method: 'PATCH',
      headers: { Origin: ORIGIN, 'Content-Type': 'application/json', ...cookieHeader(alice.token) },
      body: '{"a":',
    });
    expect(broken.status).toBe(400);
    expect(await broken.json()).toMatchObject({ error: 'invalid_body' });
  });

  it('readJson() caps at 64 KB by default, counting the stream', async () => {
    spy.mockImplementation(async (c) => c.json(await c.readJson()));
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`{"a":"${'x'.repeat(70_000)}"}`));
        controller.close();
      },
    });
    const res = await core.request('/api/test/items', {
      method: 'POST',
      headers: { Origin: ORIGIN, 'Content-Type': 'application/json', ...cookieHeader(alice.token) },
      body: stream,
      duplex: 'half',
    } as RequestInit);
    expect(res.status).toBe(413);
  });

  it('error() and custom codes, and a handler that throws or returns no Response answers 500', async () => {
    spy.mockImplementationOnce((c) => c.error(409, 'note_locked', 'Locked'));
    const res = await get('/api/test', alice.token);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'note_locked', message: 'Locked' });
    spy.mockImplementationOnce((c) => c.error(400, 'invalid_body', 'Too many tags', { reason: 'too_many_tags' }));
    expect(await (await get('/api/test', alice.token)).json()).toEqual({ error: 'invalid_body', reason: 'too_many_tags', message: 'Too many tags' });

    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    spy.mockImplementationOnce(() => {
      throw new Error('boom');
    });
    expect((await get('/api/test', alice.token)).status).toBe(500);
    spy.mockImplementationOnce(() => 'nope' as never);
    const notResponse = await get('/api/test', alice.token);
    expect(notResponse.status).toBe(500);
    expect(await notResponse.json()).toEqual({ error: 'internal' });
    errors.mockRestore();
  });

  it('waitUntil() hands work to the platform', async () => {
    const waited: Promise<unknown>[] = [];
    const app = createHousekey({
      db: core.svc.db,
      assets: { fetch: async () => new Response(null, { status: 404 }) },
      modules: [testModule(spy)],
    });
    spy.mockImplementationOnce((c) => {
      c.waitUntil(Promise.resolve('later'));
      return c.json({});
    });
    await app.fetch(new Request(`${ORIGIN}/api/test`, { headers: cookieHeader(alice.token) }), {
      platform: { clientIp: null, waitUntil: (p) => void waited.push(p) },
    });
    expect(await Promise.all(waited)).toEqual(['later']);
  });

  it('during view-as: reads act as the viewed person, writes are refused before the handler', async () => {
    // The admin holds none of the module's permissions: the viewed person's permissions apply.
    const admin = await makeAdmin(core, 'Admin');
    expect((await adminApi(core, admin, 'POST', '/view-as', { personId: alice.personId })).status).toBe(200);

    expect((await get('/api/test', admin.token)).status).toBe(200);
    expect(lastContext(spy).person.id).toBe(alice.personId);
    expect(lastContext(spy).viewAs).toBe(true);
    spy.mockClear();
    for (const [method, path] of [
      ['POST', '/api/test/items'],
      ['PUT', '/api/test/items/1'],
      ['PATCH', '/api/test/items/1'],
      ['DELETE', '/api/test/items/1'],
    ] as const) {
      const res = await send(method, path, admin.token);
      expect(res.status, method).toBe(403);
      expect(await res.json()).toEqual({ error: 'view_as_read_only' });
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it('lists module permissions for the admin role editor, grouped by module and in the instance locale', async () => {
    const admin = await makeAdmin(core, 'Admin');
    const state = (await (await adminApi(core, admin, 'GET', '/state')).json()) as { modules: unknown; permissions: string[] };
    expect(state.modules).toEqual([
      {
        id: 'test',
        name: 'Test module',
        permissions: [
          { id: 'test.read', label: 'Read', description: 'Read things' },
          { id: 'test.write', label: 'test.write', description: 'Write things' },
        ],
        secrets: [],
      },
    ]);
    expect(state.permissions).toEqual(expect.arrayContaining(['admin', 'test.read', 'test.write']));

    const nlCore = await makeCore({ modules: [testModule(spy)], locale: 'nl' });
    const nlAdmin = await makeAdmin(nlCore, 'Beheerder');
    const nlState = (await (await adminApi(nlCore, nlAdmin, 'GET', '/state')).json()) as { modules: { name: string; permissions: { description: string }[] }[] };
    expect(nlState.modules[0]!.name).toBe('Testmodule');
    expect(nlState.modules[0]!.permissions.map((p) => p.description)).toEqual(['Dingen lezen', 'Write things']);
  });
});
