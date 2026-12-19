import { api, can, HousekeyError, me, onAppChange, pairing, type MeResponse } from '/_hk/client.js';

interface Note {
  id: string;
  body: string;
}

onAppChange();
const who: MeResponse = await me();
if (can('notes.write') && !who.viewAs) {
  const { notes } = await api<{ notes: Note[] }>('notes', '/?limit=20');
  console.log(notes.map((n) => n.body));
}
try {
  await pairing.show();
} catch (err) {
  if (err instanceof HousekeyError && err.code === 'rate_limited') console.log(err.retryAfter);
}
