// Test fixture app: shows who is signed in and can create a pairing code.
import { me, onAppChange, pairing } from '/_hk/client.js';

const who = await me();
document.getElementById('greeting').textContent = `Hello ${who.person.name}`;
document.body.dataset.ready = 'true';

document.getElementById('pair').addEventListener('click', async () => {
  const { code } = await pairing.createCode();
  const output = document.getElementById('pair-code');
  output.textContent = pairing.format(code);
  output.hidden = false;
});

onAppChange();
