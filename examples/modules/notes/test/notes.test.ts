// Tests for the EXAMPLE notes module, against an in-memory Housekey instance.
import { beforeEach, describe, expect, it } from 'vitest';
import { adminApi, cookieHeader, joinAs, makeAdmin, makeCore, ORIGIN, type TestCore, type TestPerson } from '@housekey/testing';
import { notes, MAX_NOTE_BYTES, type Note } from '../src/index';

let core: TestCore;
let alice: TestPerson;
let bob: TestPerson;
let grandma: TestPerson;

beforeEach(async () => {
  core = await makeCore({ modules: [notes] });
  alice = await joinAs(core, 'Alice', { permissions: ['notes.read', 'notes.write'] });
  bob = await joinAs(core, 'Bob', { permissions: ['notes.read', 'notes.write'] });
  grandma = await joinAs(core, 'Grandma', { permissions: ['notes.read'] });
});

function call(token: string, method: string, path = '', body?: unknown): Promise<Response> {
  const headers: Record<string, string> = { ...cookieHeader(token) };
  if (method !== 'GET') headers.Origin = ORIGIN;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  return core.request(`/api/notes${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

async function list(token: string): Promise<Note[]> {
  const res = await call(token, 'GET');
  expect(res.status).toBe(200);
  return ((await res.json()) as { notes: Note[] }).notes;
}

async function create(token: string, body: string): Promise<Note> {
  const res = await call(token, 'POST', '', { body });
  expect(res.status).toBe(201);
  return ((await res.json()) as { note: Note }).note;
}

describe('notes example module', () => {
  it('creates, lists, edits and deletes own notes', async () => {
    const first = await create(alice.token, 'Milk');
    core.clock.advance(1000);
    const second = await create(alice.token, 'Eggs');
    expect((await list(alice.token)).map((n) => n.body)).toEqual(['Eggs', 'Milk']);

    core.clock.advance(1000);
    const edited = await call(alice.token, 'PUT', `/${first.id}`, { body: 'Oat milk' });
    expect(edited.status).toBe(200);
    expect(((await edited.json()) as { note: Note }).note).toMatchObject({ id: first.id, body: 'Oat milk' });

    const removed = await call(alice.token, 'DELETE', `/${second.id}`);
    expect(removed.status).toBe(204);
    expect((await list(alice.token)).map((n) => n.body)).toEqual(['Oat milk']);
    expect((await call(alice.token, 'DELETE', `/${second.id}`)).status).toBe(404);
  });

  it("keeps everyone to their own notes: others' notes can't be listed, edited or deleted", async () => {
    const note = await create(alice.token, 'Secret');
    expect(await list(bob.token)).toEqual([]);
    const edit = await call(bob.token, 'PUT', `/${note.id}`, { body: 'Mine now' });
    expect(edit.status).toBe(404);
    expect(await edit.json()).toEqual({ error: 'not_found' });
    expect((await call(bob.token, 'DELETE', `/${note.id}`)).status).toBe(404);
    expect((await list(alice.token)).map((n) => n.body)).toEqual(['Secret']);
  });

  it('lets a person with only notes.read list notes but not write', async () => {
    expect(await list(grandma.token)).toEqual([]);
    const res = await call(grandma.token, 'POST', '', { body: 'Hello' });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'forbidden' });
    const note = await create(alice.token, 'x');
    expect((await call(grandma.token, 'DELETE', `/${note.id}`)).status).toBe(403);
  });

  it('limits a note to 4 KB counted in UTF-8 bytes', async () => {
    expect((await call(alice.token, 'POST', '', { body: 'a'.repeat(MAX_NOTE_BYTES) })).status).toBe(201);
    // 2049 two-byte characters: under 4096 characters, over 4096 bytes.
    const tooLong = await call(alice.token, 'POST', '', { body: 'é'.repeat(2049) });
    expect(tooLong.status).toBe(413);
    expect(await tooLong.json()).toMatchObject({ error: 'payload_too_large' });
    const note = await create(alice.token, 'short');
    expect((await call(alice.token, 'PUT', `/${note.id}`, { body: 'é'.repeat(2049) })).status).toBe(413);
    expect((await call(alice.token, 'POST', '', { body: 'x'.repeat(100_000) })).status).toBe(413);
  });

  it('accepts a full-size note from a serialiser that escapes every non-ASCII character', async () => {
    // 2048 × "é" is 4096 bytes in UTF-8, sent as \u00e9: six bytes per character on the wire.
    const escaped = `{"body":"${'\\u00e9'.repeat(2048)}"}`;
    const res = await core.request('/api/notes', {
      method: 'POST',
      headers: { ...cookieHeader(alice.token), Origin: ORIGIN, 'Content-Type': 'application/json' },
      body: escaped,
    });
    expect(res.status).toBe(201);
    expect(((await res.json()) as { note: Note }).note.body).toBe('é'.repeat(2048));
  });

  it('rejects an empty or missing body', async () => {
    for (const body of [{ body: '' }, { body: '   ' }, {}, { body: 5 }, []]) {
      const res = await call(alice.token, 'POST', '', body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(await res.json()).toMatchObject({ error: 'invalid_body' });
    }
  });

  it('stores HTML as plain text', async () => {
    const html = '<img src=x onerror=alert(1)>';
    await create(alice.token, html);
    expect((await list(alice.token))[0]!.body).toBe(html);
  });

  it('is read-only while the admin views the app as someone', async () => {
    await create(alice.token, 'Visible');
    const admin = await makeAdmin(core, 'Admin');
    expect((await adminApi(core, admin, 'POST', '/view-as', { personId: alice.personId })).status).toBe(200);
    expect((await list(admin.token)).map((n) => n.body)).toEqual(['Visible']);
    const res = await call(admin.token, 'POST', '', { body: 'As Alice' });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'view_as_read_only' });
    expect((await list(alice.token)).map((n) => n.body)).toEqual(['Visible']);
  });

  it("tells only the writer's own devices about each change", async () => {
    const phone = await core.live.connect(alice);
    const tablet = await core.live.connect(alice);
    const bobs = await core.live.connect(bob);
    const grandmas = await core.live.connect(grandma);
    for (const socket of [phone, tablet, bobs, grandmas]) socket.subscribe('notes.changes');
    const note = await create(alice.token, 'Milk');
    expect((await call(alice.token, 'PUT', `/${note.id}`, { body: 'Oat milk' })).status).toBe(200);
    expect((await call(alice.token, 'DELETE', `/${note.id}`)).status).toBe(204);
    expect((await call(alice.token, 'DELETE', `/${note.id}`)).status).toBe(404);
    const changes = [1, 2, 3].map(() => ({ topic: 'notes.changes', data: { id: note.id } }));
    expect(core.published).toEqual(changes.map((c) => ({ ...c, to: [alice.personId] })));
    for (const socket of [phone, tablet]) expect(socket.frames).toEqual([{ topic: 'notes.changes', reset: true }, ...changes]);
    for (const socket of [bobs, grandmas]) expect(socket.frames).toEqual([{ topic: 'notes.changes', reset: true }]);
  });
});
