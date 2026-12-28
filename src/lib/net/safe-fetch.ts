import "server-only";
import https from "node:https";
import dns from "node:dns";
import net from "node:net";
import type { IncomingMessage } from "node:http";

/**
 * SSRF-safe HTTPS download for server-side fetches of user-supplied URLs
 * (e.g. product images referenced in an imported CSV).
 *
 * Guarantees:
 *   • https only, default port only, no userinfo in the URL.
 *   • Every address the hostname resolves to must be public unicast. The
 *     check runs inside the socket's DNS lookup, so the connection uses
 *     exactly the address that was validated (no DNS-rebinding window).
 *   • Redirects are followed manually, at most `maxRedirects` hops, and
 *     every hop goes through the same validation.
 *   • The body is streamed with a hard byte cap and an overall timeout.
 */

const blocked = new net.BlockList();
// IPv4 special-purpose ranges (RFC 6890 and friends).
for (const [addr, prefix] of [
  ["0.0.0.0", 8], // "this network"
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // CGNAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, incl. 169.254.169.254 cloud metadata
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // TEST-NET-1
  ["192.88.99.0", 24], // 6to4 relay anycast
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // TEST-NET-2
  ["203.0.113.0", 24], // TEST-NET-3
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved + broadcast
] as const) {
  blocked.addSubnet(addr, prefix, "ipv4");
}
// IPv6 ranges inside 2000::/3 that are still not public internet.
for (const [addr, prefix] of [
  ["2001::", 32], // Teredo (tunnels to arbitrary IPv4)
  ["2001:db8::", 32], // documentation
  ["2001:10::", 28], // ORCHID
  ["2002::", 16], // 6to4 (embeds arbitrary IPv4)
] as const) {
  blocked.addSubnet(addr, prefix, "ipv6");
}
const globalUnicastV6 = new net.BlockList();
globalUnicastV6.addSubnet("2000::", 3, "ipv6");

/**
 * True only for public unicast addresses. Everything outside IPv6
 * 2000::/3 is rejected, which covers ::, ::1, IPv4-mapped/NAT64
 * (::ffff:0:0/96, 64:ff9b::/96), ULA fc00::/7 (incl. fd00:ec2::254
 * metadata), link-local fe80::/10 and multicast ff00::/8.
 */
export function isPublicAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 4) return !blocked.check(address, "ipv4");
  if (family === 6) {
    return globalUnicastV6.check(address, "ipv6") && !blocked.check(address, "ipv6");
  }
  return false;
}

export class SafeFetchError extends Error {}

type LookupCb = (err: NodeJS.ErrnoException | null, address?: string | dns.LookupAddress[], family?: number) => void;

function safeLookup(hostname: string, options: dns.LookupOptions, callback: LookupCb) {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err);
    const list = addresses as dns.LookupAddress[];
    if (list.length === 0 || list.some((a) => !isPublicAddress(a.address))) {
      return callback(Object.assign(new SafeFetchError("blocked_address"), { code: "EBLOCKED" }));
    }
    if (options.all) return callback(null, list);
    return callback(null, list[0].address, list[0].family);
  });
}

function validateUrl(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new SafeFetchError("invalid_url");
  }
  if (u.protocol !== "https:") throw new SafeFetchError("https_only");
  if (u.username || u.password) throw new SafeFetchError("credentials_in_url");
  if (u.port && u.port !== "443") throw new SafeFetchError("port_not_allowed");
  // IP literals still go through safeLookup, but reject obvious ones early.
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(host) && !isPublicAddress(host)) throw new SafeFetchError("blocked_address");
  return u;
}

function requestOnce(url: URL, signal: AbortSignal): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      url,
      {
        method: "GET",
        lookup: safeLookup as unknown as net.LookupFunction,
        signal,
        headers: {
          "User-Agent": "Mozilla/5.0 (compatible; StorefrontImporter/1.0)",
          Accept: "image/avif,image/webp,image/png,image/jpeg;q=0.9,*/*;q=0.1",
        },
      },
      resolve,
    );
    req.on("error", reject);
    req.end();
  });
}

export async function safeFetchBuffer(
  rawUrl: string,
  opts: { maxBytes?: number; timeoutMs?: number; maxRedirects?: number } = {},
): Promise<Buffer> {
  const maxBytes = opts.maxBytes ?? 10 * 1024 * 1024;
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const maxRedirects = opts.maxRedirects ?? 3;
  const signal = AbortSignal.timeout(timeoutMs);

  let url = validateUrl(rawUrl);
  for (let hop = 0; ; hop++) {
    const res = await requestOnce(url, signal);
    const status = res.statusCode ?? 0;

    if (status >= 300 && status < 400 && res.headers.location) {
      res.resume();
      if (hop >= maxRedirects) throw new SafeFetchError("too_many_redirects");
      url = validateUrl(new URL(res.headers.location, url).toString());
      continue;
    }
    if (status !== 200) {
      res.resume();
      throw new SafeFetchError(`http_${status}`);
    }

    const declared = Number(res.headers["content-length"] ?? "0");
    if (declared > maxBytes) {
      res.destroy();
      throw new SafeFetchError("too_large");
    }

    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of res) {
      total += (chunk as Buffer).length;
      if (total > maxBytes) {
        res.destroy();
        throw new SafeFetchError("too_large");
      }
      chunks.push(chunk as Buffer);
    }
    return Buffer.concat(chunks);
  }
}
