import { lookup as dnsLookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP, type LookupFunction } from 'node:net';

export interface ApprovedOrigin {
  /** `https://host[:port]` (or `http://` for an explicitly approved private demo origin). */
  origin: string;
  /** Allows this origin to resolve to private/loopback addresses. Never implies other origins. */
  allowPrivate?: boolean;
}

function ipv4Private(parts: number[]): boolean {
  const [a = 0, b = 0] = parts;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}
/** True for loopback, link-local (including cloud metadata), private, unique-local and reserved. */
export function isInternalAddress(address: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  const value = mapped?.[1] ?? address;
  if (isIP(value) === 4) return ipv4Private(value.split('.').map(Number));
  const lower = value.toLowerCase();
  return (
    lower === '::' ||
    lower === '::1' ||
    lower.startsWith('fe8') ||
    lower.startsWith('fe9') ||
    lower.startsWith('fea') ||
    lower.startsWith('feb') ||
    lower.startsWith('fc') ||
    lower.startsWith('fd') ||
    lower.startsWith('ff')
  );
}

export class OriginDenied extends Error {
  readonly code = 'POLICY_DENIED';
}

/**
 * Egress allowlist for demo/model/callback origins. Public origins must be listed; internal
 * addresses are reachable only for origins explicitly marked `allowPrivate`, so a configured
 * private demo host does not open the rest of the internal network or the metadata service.
 * The validated address is the one connected to, closing DNS-rebinding gaps; redirects are not followed.
 */
export function createOriginPolicy(
  approved: readonly ApprovedOrigin[],
  resolver: (host: string) => Promise<readonly string[]> = async (host) =>
    (await dnsLookup(host, { all: true })).map((entry) => entry.address),
) {
  const entries = new Map(approved.map((entry) => [new URL(entry.origin).origin, entry]));
  async function check(url: string): Promise<{ origin: string; address: string }> {
    const parsed = new URL(url);
    if (parsed.username || parsed.password)
      throw new OriginDenied('Credentials in URLs are refused.');
    const entry = entries.get(parsed.origin);
    if (!entry) throw new OriginDenied('Origin is not approved.');
    const host = parsed.hostname.replace(/^\[|\]$/g, '');
    const addresses = isIP(host) ? [host] : await resolver(host);
    if (addresses.length === 0) throw new OriginDenied('Origin did not resolve.');
    for (const address of addresses)
      if (isInternalAddress(address) && entry.allowPrivate !== true)
        throw new OriginDenied('Origin resolves to an internal address.');
    return { origin: parsed.origin, address: addresses[0]! };
  }
  return {
    check,
    /** GET/POST to an approved origin, pinned to the validated address, without following redirects. */
    async request(
      url: string,
      init: {
        method?: string;
        body?: string;
        headers?: Record<string, string>;
        timeoutMs?: number;
      } = {},
    ) {
      const { address } = await check(url);
      const parsed = new URL(url);
      const pinned: LookupFunction = (_host, _options, callback) =>
        (callback as (e: null, a: string, f: number) => void)(null, address, isIP(address));
      const client = parsed.protocol === 'https:' ? https : http;
      return new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = client.request(
          parsed,
          {
            method: init.method ?? 'GET',
            headers: init.headers ?? {},
            lookup: pinned,
            timeout: init.timeoutMs ?? 10_000,
          },
          (res) => {
            const chunks: Buffer[] = [];
            let size = 0;
            res.on('data', (chunk: Buffer) => {
              size += chunk.length;
              if (size > 1 << 20) req.destroy(new Error('Response too large.'));
              else chunks.push(chunk);
            });
            res.on('end', () =>
              resolve({
                status: res.statusCode ?? 0,
                body: Buffer.concat(chunks).toString('utf8'),
              }),
            );
          },
        );
        req.on('timeout', () => req.destroy(new Error('Request timed out.')));
        req.on('error', reject);
        req.end(init.body);
      });
    },
  };
}
export type OriginPolicy = ReturnType<typeof createOriginPolicy>;
