import { BlockList, isIP } from "node:net";
import type { Request } from "express";

// Who the caller actually is, behind the proxies in front of us.
//
// Everything that rations guesses counts by this address, so it has to come
// from a proxy and never from the caller. A header the caller can write is a
// fresh allowance per made-up value; an address that is really a proxy's puts
// strangers in one bucket.
//
//   On Railway    X-Real-IP, which its edge writes. Express's req.ip is not the
//                 visitor there: it is one of Railway's own hops, and varies.
//   + Cloudflare  X-Real-IP is then Cloudflare's address, and the visitor is in
//                 CF-Connecting-IP. That header is believed only when the
//                 connection really came from Cloudflare. It used to be believed
//                 by hostname, on a host that turned out not to be proxied, where
//                 anyone could write it.
//   Elsewhere     req.ip.

const CF_PROXIED_HOSTS = new Set(
  (process.env.CLOUDFLARE_PROXIED_HOSTS ?? "api.sweepconsole.xyz")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean)
);

// https://www.cloudflare.com/ips/. An address missing from here costs accuracy
// (visitors share a bucket), not safety.
const CLOUDFLARE = new BlockList();
for (const range of [
  "173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22", "141.101.64.0/18",
  "108.162.192.0/18", "190.93.240.0/20", "188.114.96.0/20", "197.234.240.0/22", "198.41.128.0/17",
  "162.158.0.0/15", "104.16.0.0/13", "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22",
  "2400:cb00::/32", "2606:4700::/32", "2803:f800::/32", "2405:b500::/32", "2405:8100::/32",
  "2a06:98c0::/29", "2c0f:f248::/32",
]) {
  const [address, bits] = range.split("/") as [string, string];
  CLOUDFLARE.addSubnet(address, Number(bits), isIP(address) === 6 ? "ipv6" : "ipv4");
}

const onRailway = (): boolean => Boolean(process.env.RAILWAY_ENVIRONMENT_NAME || process.env.RAILWAY_REPLICA_ID);

/** A header holding exactly one address, or null. */
function addressIn(req: Request, header: string): string | null {
  const raw = req.headers[header];
  const value = typeof raw === "string" ? raw.trim() : "";
  return isIP(value) ? value : null;
}

export function clientIp(req: Request): string {
  const direct = (onRailway() ? addressIn(req, "x-real-ip") : null) ?? req.ip ?? req.socket.remoteAddress ?? "";
  const kind = isIP(direct);
  if (kind && CF_PROXIED_HOSTS.has(req.hostname?.toLowerCase()) && CLOUDFLARE.check(direct, kind === 6 ? "ipv6" : "ipv4")) {
    return addressIn(req, "cf-connecting-ip") ?? direct;
  }
  return direct;
}
