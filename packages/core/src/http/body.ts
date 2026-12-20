import { HkHttpError } from './errors.js';

export const DEFAULT_MAX_BODY_BYTES = 65536;

export function isJsonContentType(value: string | null): boolean {
  if (!value) return false;
  return value.split(';')[0]!.trim().toLowerCase() === 'application/json';
}

/**
 * Reads a JSON request body. Requires `Content-Type: application/json` (415), counts bytes while
 * streaming so a missing or lying `Content-Length` can't bypass the cap (413), and parses (400).
 */
export async function readJsonBody<T = unknown>(request: Request, maxBytes: number = DEFAULT_MAX_BODY_BYTES): Promise<T> {
  if (!isJsonContentType(request.headers.get('Content-Type'))) {
    throw HkHttpError.of('unsupported_media_type', 'Content-Type must be application/json');
  }
  const text = await readCappedText(request, maxBytes);
  try {
    return JSON.parse(text) as T;
  } catch {
    throw HkHttpError.of('invalid_body', 'Body is not valid JSON');
  }
}

/** Reads a request body as bytes, counting while streaming so a missing or lying `Content-Length` can't bypass the cap (413). */
export async function readCappedBytes(request: Request, maxBytes: number): Promise<Uint8Array<ArrayBuffer>> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (request.body) {
    const reader = request.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw HkHttpError.of('payload_too_large', `Body exceeds ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/** Reads a request body as UTF-8, counting bytes while streaming (413 over `maxBytes`, 400 if not UTF-8). */
export async function readCappedText(request: Request, maxBytes: number): Promise<string> {
  const bytes = await readCappedBytes(request, maxBytes);
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw HkHttpError.of('invalid_body', 'Body is not valid UTF-8');
  }
  return text;
}

/** Reads one field of an `application/x-www-form-urlencoded` body; null for another content type. */
export async function readFormField(request: Request, name: string, maxBytes = 1024): Promise<string | null> {
  const type = request.headers.get('Content-Type')?.split(';')[0]!.trim().toLowerCase();
  if (type !== 'application/x-www-form-urlencoded') return null;
  return new URLSearchParams(await readCappedText(request, maxBytes)).get(name);
}
