import { BlockList, isIP } from 'node:net';

/** Strips the IPv4-mapped IPv6 prefix, so `::ffff:192.0.2.1` and `192.0.2.1` are the same address. */
export function normalizeIp(address: string): string {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
  return mapped ? mapped[1]! : address.toLowerCase();
}

/** A forwarded hop as a bare address, or null when it isn't one. Some proxies add a port. */
function hopAddress(hop: string): string | null {
  let value = hop.trim();
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(value);
  if (bracketed) value = bracketed[1]!;
  else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(value)) value = value.slice(0, value.lastIndexOf(':'));
  value = normalizeIp(value);
  return isIP(value) ? value : null;
}

export class TrustedProxies {
  private readonly list = new BlockList();

  private constructor(
    readonly entries: readonly string[],
    /** Entries with prefix 0 (`0.0.0.0/0`, `::/0`), which trust every address. */
    readonly catchAll: readonly string[],
  ) {
    for (const entry of entries) {
      const [address, prefix] = entry.split('/') as [string, string | undefined];
      const ip = normalizeIp(address);
      const family = isIP(ip) === 6 ? 'ipv6' : 'ipv4';
      if (prefix === undefined) this.list.addAddress(ip, family);
      else this.list.addSubnet(ip, Number(prefix), family);
    }
  }

  /**
   * Parses `TRUSTED_PROXIES`: addresses or CIDR ranges, IPv4 or IPv6, separated by commas or spaces.
   * Throws on anything else, so a typo never silently trusts nobody (or everybody).
   */
  static parse(value: string): TrustedProxies {
    const entries = value.split(/[\s,]+/).filter((e) => e !== '');
    const catchAll: string[] = [];
    for (const entry of entries) {
      const [address, prefix, extra] = entry.split('/');
      const ip = normalizeIp(address ?? '');
      const version = isIP(ip);
      const max = version === 6 ? 128 : 32;
      const prefixOk = prefix === undefined || (/^\d{1,3}$/.test(prefix) && Number(prefix) <= max);
      if (version === 0 || extra !== undefined || !prefixOk) {
        throw new Error(
          `TRUSTED_PROXIES: "${entry}" is not an IP address or CIDR range. List the reverse proxy's own address; with Docker, give the proxy a fixed address (see compose.example.yaml in the starter repository) and list exactly that`,
        );
      }
      // Its prefix would be applied to the bare IPv4 address: ::ffff:10.0.0.0/8 would silently mean 10.0.0.0/8.
      if (prefix !== undefined && ip !== (address ?? '').toLowerCase()) {
        throw new Error(`TRUSTED_PROXIES: "${entry}" is an IPv4-mapped IPv6 range; write the IPv4 range instead, for example 10.0.0.0/8`);
      }
      if (prefix !== undefined && Number(prefix) === 0) catchAll.push(entry);
    }
    if (entries.length === 0) throw new Error('TRUSTED_PROXIES is set but lists no addresses');
    return new TrustedProxies(entries, catchAll);
  }

  has(address: string): boolean {
    const ip = normalizeIp(address);
    const version = isIP(ip);
    return version !== 0 && this.list.check(ip, version === 6 ? 'ipv6' : 'ipv4');
  }
}

/**
 * The address rate limits count against. The socket peer, unless that peer is a trusted proxy:
 * then `X-Forwarded-For` is read from the right, skipping trusted proxies, and the first other
 * hop is the client. Anything left of it can be written by the client itself and is ignored. A hop
 * that isn't an address stops the walk at the nearest trusted hop instead.
 */
export function clientIp(peer: string | undefined, forwardedFor: string | null, trusted: TrustedProxies | null): string | null {
  if (!peer) return null;
  const socket = normalizeIp(peer);
  if (!trusted || !trusted.has(socket) || !forwardedFor) return socket;
  let nearest = socket;
  const hops = forwardedFor.split(',');
  for (let i = hops.length - 1; i >= 0; i--) {
    const hop = hopAddress(hops[i]!);
    if (hop === null) return nearest;
    if (!trusted.has(hop)) return hop;
    nearest = hop;
  }
  return nearest;
}
