// The push services as the framework's own end-to-end runs see them: the real allowlist, but nothing
// leaves the machine. What the instance sends is kept here for the test module `probe` to hand back.
import { isKnownPushService, TEST_PUSH_TRANSPORT, type PushTransport } from '@housekey/core/internal';

export interface CapturedPush {
  endpoint: string;
  headers: Record<string, string>;
  /** The encrypted body, base64. */
  body: string;
}

export const capturedPushes: CapturedPush[] = [];

const transport: PushTransport = {
  allowed: isKnownPushService,
  async fetch(request) {
    const headers: Record<string, string> = {};
    request.headers.forEach((value, name) => (headers[name] = value));
    const bytes = new Uint8Array(await request.arrayBuffer());
    let binary = '';
    for (const b of bytes) binary += String.fromCharCode(b);
    capturedPushes.push({ endpoint: request.url, headers, body: btoa(binary) });
    return new Response(null, { status: 201 });
  },
};

export const pushStandIn = { [TEST_PUSH_TRANSPORT]: transport };
