// Served as /_hk/clear.js on the framework pages a device sees without a working session (welcome,
// join, "link already used"): clears what an earlier person's apps left, for example after a
// sign-out whose page closed half-way or on a device revoked while offline.
import { clearDeviceData } from './clear.js';

void clearDeviceData();
