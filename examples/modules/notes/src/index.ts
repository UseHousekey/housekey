// EXAMPLE module: short text notes, each person sees and edits only their own.
// Copy it as a starting point for your own module.
import type { HousekeyModule, ModuleContext } from '@housekey/core';
import { and, desc, eq, sql } from '@housekey/core/drizzle';
import { integer, sqliteTable, text } from '@housekey/core/drizzle/sqlite-core';

/** Longest note body, counted in UTF-8 bytes. */
export const MAX_NOTE_BYTES = 4096;
/** Notes returned by the list route, newest first. */
export const MAX_NOTES = 500;

export const notesNote = sqliteTable('notes_note', {
  id: text('id').primaryKey(),
  personId: text('person_id').notNull(),
  body: text('body').notNull(),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

export interface Note {
  id: string;
  body: string;
  createdAt: number;
  updatedAt: number;
}

const columns = {
  id: notesNote.id,
  body: notesNote.body,
  createdAt: notesNote.createdAt,
  updatedAt: notesNote.updatedAt,
};

/** Reads `{ "body": "…" }`, or returns the error response to send. */
async function readBody(c: ModuleContext): Promise<string | Response> {
  // Many JSON serialisers (for example .NET's System.Text.Json) escape every non-ASCII character as
  // \uXXXX: six bytes on the wire for each byte of the note, plus room for the envelope.
  const input = await c.readJson<{ body?: unknown } | null>({ maxBytes: MAX_NOTE_BYTES * 6 + 1024 });
  const body = input !== null && typeof input === 'object' ? input.body : undefined;
  if (typeof body !== 'string' || body.trim() === '') return c.error(400, 'invalid_body', 'body must be a non-empty string');
  if (new TextEncoder().encode(body).byteLength > MAX_NOTE_BYTES) {
    return c.error(413, 'payload_too_large', `A note is at most ${MAX_NOTE_BYTES} bytes`);
  }
  return body;
}

export const notes: HousekeyModule = {
  id: 'notes',
  name: { en: 'Notes', nl: 'Notities' },
  permissions: [
    {
      id: 'notes.read',
      label: { en: 'Read notes', nl: 'Notities lezen' },
      description: { en: 'See their own notes.', nl: 'De eigen notities zien.' },
    },
    {
      id: 'notes.write',
      label: { en: 'Write notes', nl: 'Notities schrijven' },
      description: { en: 'Create, edit and delete their own notes.', nl: 'Eigen notities maken, wijzigen en verwijderen.' },
    },
  ],
  // Notes are per person, so each change goes only to its writer: their other devices reload the list.
  live: {
    topics: [{ id: 'notes.changes', permission: 'notes.read', description: { en: 'A note was added, edited or deleted.', nl: 'Een notitie is toegevoegd, gewijzigd of verwijderd.' } }],
  },
  migrations: [
    {
      id: '0001_init',
      sql: `CREATE TABLE notes_note (
  id TEXT PRIMARY KEY NOT NULL,
  person_id TEXT NOT NULL REFERENCES hk_person(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX notes_note_person ON notes_note (person_id, updated_at);`,
    },
  ],
  routes(r) {
    r.get('/', { permission: 'notes.read' }, async (c) => {
      const rows = await c.db.orm
        .select(columns)
        .from(notesNote)
        .where(eq(notesNote.personId, c.person.id))
        // rowid breaks ties between notes written in the same millisecond.
        .orderBy(desc(notesNote.updatedAt), sql`${notesNote}.rowid DESC`)
        .limit(MAX_NOTES);
      return c.json({ notes: rows satisfies Note[] });
    });

    r.post('/', { permission: 'notes.write' }, async (c) => {
      const body = await readBody(c);
      if (body instanceof Response) return body;
      const now = Date.now();
      const note: Note = { id: crypto.randomUUID(), body, createdAt: now, updatedAt: now };
      await c.db.orm.insert(notesNote).values({ ...note, personId: c.person.id });
      c.publish('notes.changes', { id: note.id }, { to: [c.person.id] });
      return c.json({ note }, 201);
    });

    r.put('/:id', { permission: 'notes.write' }, async (c) => {
      const body = await readBody(c);
      if (body instanceof Response) return body;
      const [note] = await c.db.orm
        .update(notesNote)
        .set({ body, updatedAt: Date.now() })
        .where(and(eq(notesNote.id, c.params.id!), eq(notesNote.personId, c.person.id)))
        .returning(columns);
      if (!note) return c.error(404, 'not_found');
      c.publish('notes.changes', { id: note.id }, { to: [c.person.id] });
      return c.json({ note });
    });

    r.delete('/:id', { permission: 'notes.write' }, async (c) => {
      const deleted = await c.db.orm
        .delete(notesNote)
        .where(and(eq(notesNote.id, c.params.id!), eq(notesNote.personId, c.person.id)))
        .returning({ id: notesNote.id });
      if (deleted.length === 0) return c.error(404, 'not_found');
      c.publish('notes.changes', { id: c.params.id }, { to: [c.person.id] });
      return new Response(null, { status: 204 });
    });
  },
};
