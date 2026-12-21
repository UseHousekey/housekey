import { gunzipSync } from 'node:zlib';
import { CreateError } from './errors.js';

export interface Limits {
  /** Largest archive accepted, compressed. */
  maxArchiveBytes: number;
  /** Largest total size of all files, unpacked. */
  maxTotalBytes: number;
  maxEntries: number;
}

export const LIMITS: Limits = { maxArchiveBytes: 20 * 1024 * 1024, maxTotalBytes: 100 * 1024 * 1024, maxEntries: 5000 };

export interface Entry {
  /** Relative path with `/` separators, already checked by `safePath`. */
  path: string;
  type: 'file' | 'directory';
  data: Buffer;
}

const BLOCK = 512;
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com\d|lpt\d|conin\$|conout\$)(?:\..*)?$/i;

/** Why a single file or folder name can't be created the same way on every system, or `undefined`. */
export function nameProblem(part: string): string | undefined {
  if (WINDOWS_RESERVED.test(part)) return 'Windows reserves that name';
  if (/[. ]$/.test(part)) return 'a name ends with a dot or a space';
  if (/[\x00-\x1f<>"|?*:\\/]/.test(part)) return 'a name contains a character Windows does not allow';
  return undefined;
}

/**
 * The path split into its parts, or an error when it could write outside the target folder or can't
 * be created the same way on every system: absolute paths, `..`, backslashes, drive letters and
 * other colons, names Windows reserves or silently changes, and `.git` or `node_modules`, which a
 * starter never contains and which could plant git configuration or code.
 */
export function safePath(raw: string): string[] {
  const fail = (why: string): never => {
    throw new CreateError(`The archive contains an unsafe path (${JSON.stringify(raw)}): ${why}. Nothing was written.`);
  };
  if (raw.includes('\0')) fail('it contains a NUL character');
  if (raw.includes('\\')) fail('it contains a backslash');
  if (raw.startsWith('/')) fail('it is absolute');
  if (raw.includes(':')) fail('it contains a colon');
  const parts = raw.split('/').filter((part) => part !== '' && part !== '.');
  for (const part of parts) {
    if (part === '..') fail('it leads out of the folder');
    if (/^(?:\.git|node_modules)$/i.test(part)) fail(`a Housekey instance has no ${part.toLowerCase()} folder`);
    const problem = nameProblem(part);
    if (problem) fail(problem);
  }
  return parts;
}

function text(block: Buffer, start: number, length: number): string {
  const field = block.subarray(start, start + length);
  const end = field.indexOf(0);
  return field.subarray(0, end === -1 ? field.length : end).toString('utf8');
}

function octal(block: Buffer, start: number, length: number): number {
  if (block[start]! & 0x80) throw new CreateError('The archive uses a number format this tool does not read (a file over 8 GiB?).');
  const value = text(block, start, length).trim();
  if (value === '') return 0;
  if (!/^[0-7]+$/.test(value)) throw new CreateError('The archive is damaged (a header field is not a number).');
  return parseInt(value, 8);
}

function checksumMatches(block: Buffer): boolean {
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 32 : block[i]!;
  return sum === octal(block, 148, 8);
}

/** Path and link target from a pax extended header (`<length> key=value\n` records). */
function paxRecords(data: Buffer): Map<string, string> {
  const records = new Map<string, string>();
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space === -1) break;
    const length = parseInt(data.subarray(offset, space).toString('ascii'), 10);
    if (!Number.isFinite(length) || length <= space - offset) throw new CreateError('The archive is damaged (a pax header is malformed).');
    const record = data.subarray(space + 1, offset + length - 1).toString('utf8');
    const equals = record.indexOf('=');
    if (equals > 0) records.set(record.slice(0, equals), record.slice(equals + 1));
    offset += length;
  }
  return records;
}

/**
 * Reads a tar archive into memory and checks every entry before anything is written: only files and
 * folders (links, devices and other types stop it), safe paths, no file twice (also not in a
 * different case, which would overwrite it on Windows and macOS), and the size and entry limits.
 */
export function readTar(archive: Buffer, limits: Limits = LIMITS): Entry[] {
  const entries: Entry[] = [];
  const seen = new Map<string, 'file' | 'directory'>();
  let total = 0;
  let offset = 0;
  let longName: string | undefined;
  let pax = new Map<string, string>();
  while (offset + BLOCK <= archive.length) {
    const header = archive.subarray(offset, offset + BLOCK);
    if (header.every((byte) => byte === 0)) return withoutFileParents(entries);
    if (!checksumMatches(header)) throw new CreateError('The archive is damaged (a header checksum does not match).');
    const size = octal(header, 124, 12);
    const type = String.fromCharCode(header[156]!);
    const dataStart = offset + BLOCK;
    const dataEnd = dataStart + size;
    if (dataEnd > archive.length) throw new CreateError('The archive is incomplete.');
    const data = archive.subarray(dataStart, dataEnd);
    offset = dataStart + Math.ceil(size / BLOCK) * BLOCK;

    if (type === 'g') continue;
    if (type === 'x') {
      pax = paxRecords(data);
      continue;
    }
    if (type === 'L') {
      longName = text(data, 0, data.length);
      continue;
    }
    const prefix = text(header, 345, 155);
    const name = pax.get('path') ?? longName ?? (prefix ? `${prefix}/${text(header, 0, 100)}` : text(header, 0, 100));
    pax = new Map();
    longName = undefined;

    if (type === '1' || type === '2') throw new CreateError(`The archive contains a link (${JSON.stringify(name)}), which this tool does not create. Nothing was written.`);
    const kind = type === '5' ? 'directory' : type === '0' || type === '\0' || type === '7' ? 'file' : undefined;
    if (!kind) throw new CreateError(`The archive contains an entry of an unsupported type (${JSON.stringify(name)}). Nothing was written.`);
    const parts = safePath(name);
    if (parts.length === 0) continue;
    const path = parts.join('/');
    const key = path.toLowerCase();
    const before = seen.get(key);
    if (before && (before === 'file' || kind === 'file')) throw new CreateError(`The archive contains ${JSON.stringify(path)} twice. Nothing was written.`);
    seen.set(key, kind);
    if (entries.length + 1 > limits.maxEntries) throw new CreateError(`The archive has more than ${limits.maxEntries} entries, more than a Housekey instance should. Nothing was written.`);
    total += size;
    if (total > limits.maxTotalBytes) throw new CreateError(`The archive is larger than ${limits.maxTotalBytes / 1024 / 1024} MiB unpacked, more than a Housekey instance should be. Nothing was written.`);
    entries.push({ path, type: kind, data: kind === 'file' ? Buffer.from(data) : Buffer.alloc(0) });
  }
  throw new CreateError('The archive is incomplete (it has no end marker).');
}

function withoutFileParents(entries: Entry[]): Entry[] {
  const files = new Set(entries.filter((entry) => entry.type === 'file').map((entry) => entry.path.toLowerCase()));
  for (const entry of entries) {
    const parts = entry.path.toLowerCase().split('/');
    for (let i = 1; i < parts.length; i++) {
      if (files.has(parts.slice(0, i).join('/'))) throw new CreateError(`The archive contains ${JSON.stringify(entry.path)} inside a file. Nothing was written.`);
    }
  }
  return entries;
}

/** A `.tar.gz` archive, unpacked within the limits. */
export function readTarGz(archive: Buffer, limits: Limits = LIMITS): Entry[] {
  if (archive.length > limits.maxArchiveBytes) throw new CreateError(`The archive is larger than ${limits.maxArchiveBytes / 1024 / 1024} MiB, more than a Housekey instance should be.`);
  let tar: Buffer;
  try {
    // The tar headers and end blocks need room on top of the files themselves.
    tar = gunzipSync(archive, { maxOutputLength: limits.maxTotalBytes + (limits.maxEntries + 2) * 3 * BLOCK });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') throw new CreateError(`The archive is larger than ${limits.maxTotalBytes / 1024 / 1024} MiB unpacked, more than a Housekey instance should be.`);
    throw new CreateError(`The archive is not a valid .tar.gz file (${(error as Error).message}).`);
  }
  return readTar(tar, limits);
}

/**
 * Removes the one folder every entry sits in, as in GitHub's archives (`housekey-starter-0.1.0/…`).
 * Archives without such a folder are returned as they are.
 */
export function stripTopFolder(entries: Entry[]): Entry[] {
  const top = entries[0]?.path.split('/')[0];
  const under = (entry: Entry) => entry.path.startsWith(`${top}/`);
  const wrapped = top !== undefined && entries.some(under) && entries.every((entry) => under(entry) || (entry.path === top && entry.type === 'directory'));
  return wrapped ? entries.filter(under).map((entry) => ({ ...entry, path: entry.path.slice(top.length + 1) })) : entries;
}

/**
 * Only what is inside `folder`, with that folder taken off the paths (`template/src/worker.ts` becomes
 * `src/worker.ts`). Everything else in the archive is left out; it has been checked like the rest.
 */
export function subfolder(entries: Entry[], folder: string, label: string): Entry[] {
  const prefix = `${folder}/`;
  const inside = entries.filter((entry) => entry.path.startsWith(prefix)).map((entry) => ({ ...entry, path: entry.path.slice(prefix.length) }));
  if (!inside.some((entry) => entry.type === 'file')) throw new CreateError(`The archive of ${label} has no ${folder} folder. Nothing was written.`);
  return inside;
}
