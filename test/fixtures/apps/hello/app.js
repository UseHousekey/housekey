// Test fixture app: shows who is signed in and what they may do, live, and can create a pairing code.
import { me, onAppChange, onMeChange, pairing } from '/_hk/client.js';

const showPermissions = (value) => (document.getElementById('permissions').textContent = value.permissions.join(' ') || 'none');
const who = await me();
document.getElementById('greeting').textContent = `Hello ${who.person.name}`;
showPermissions(who);
onMeChange(showPermissions);
document.body.dataset.ready = 'true';

document.getElementById('pair').addEventListener('click', async () => {
  const { code } = await pairing.createCode();
  const output = document.getElementById('pair-code');
  output.textContent = pairing.format(code);
  output.hidden = false;
});

onAppChange();
