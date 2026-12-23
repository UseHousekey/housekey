// The core loads the WebAuthn library on the first passkey ceremony. In the Workers test pool every
// module file of it is fetched from the test runner, which under a full parallel run takes longer
// than a test's timeout, so each test file loads it up front instead. A deployed Worker has no such cost: its bundle inlines the import.
import '@simplewebauthn/server';
