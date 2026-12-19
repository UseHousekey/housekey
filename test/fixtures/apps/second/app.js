// Test fixture app without a stylesheet.
import { me, onAppChange } from '/_hk/client.js';

const who = await me();
document.getElementById('greeting').textContent = `Second app for ${who.person.name}`;
document.body.dataset.ready = 'true';
onAppChange();
