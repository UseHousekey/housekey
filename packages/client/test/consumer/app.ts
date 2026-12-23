import { api, can, HousekeyError, live, me, onAppChange, onMeChange, pairing, type LiveStatus, type MeResponse } from '/_hk/client.js';

interface Note {
  id: string;
  body: string;
}

onAppChange();
const stopWatching = onMeChange((changed: MeResponse) => console.log(changed.permissions));
stopWatching();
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

const stop = live.subscribe('notes.changes', {
  message: () => void api('notes'),
  status: (status: LiveStatus) => console.log(status),
});
stop();
