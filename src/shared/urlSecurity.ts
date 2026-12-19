import net from 'node:net';

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return ((parts[0] << 24) >>> 0) + ((parts[1] << 16) >>> 0) + ((parts[2] << 8) >>> 0) + (parts[3] >>> 0);
}

export function isBlockedIpAddress(rawIp: string): boolean {
  const cleaned = rawIp.trim().replace(/^\[|\]$/g, '').split('%')[0].toLowerCase();
  const ver = net.isIP(cleaned);
  if (ver === 4) {
    const n = ipv4ToInt(cleaned);
    if (n === null) return true;
    const first = (n >>> 24) & 0xff;
    const second = (n >>> 16) & 0xff;
    if (first === 0) return true; // 0.0.0.0/8 ("this network")
    if (first === 10) return true; // 10.0.0.0/8 RFC1918
    if (first === 100 && second >= 64 && second <= 127) return true; // 100.64.0.0/10 CGNAT
    if (first === 127) return true; // 127.0.0.0/8 loopback
    if (first === 169 && second === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
    if (first === 172 && second >= 16 && second <= 31) return true; // 172.16.0.0/12 RFC1918
    if (first === 192 && second === 168) return true; // 192.168.0.0/16 RFC1918
    if (first === 192 && second === 0 && ((n >>> 8) & 0xff) === 0) return true; // 192.0.0.0/24
    if (first >= 224) return true; // multicast & reserved (224.0.0.0/4+)
    return false;
  }

  if (ver === 6) {
    if (cleaned === '::' || cleaned === '::1') return true;
    // IPv4-mapped IPv6 (e.g., ::ffff:127.0.0.1 or ::ffff:7f00:1)
    if (cleaned.startsWith('::ffff:')) {
      const mapped = cleaned.slice('::ffff:'.length);
      if (net.isIP(mapped) === 4) {
        return isBlockedIpAddress(mapped);
      }
      const hexGroups = mapped.split(':');
      if (hexGroups.length === 2) {
        const hi = parseInt(hexGroups[0], 16);
        const lo = parseInt(hexGroups[1], 16);
        if (Number.isFinite(hi) && Number.isFinite(lo)) {
          const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
          return isBlockedIpAddress(ipv4);
        }
      }
      return true;
    }
    // Unique local IPv6 (fc00::/7) and link-local (fe80::/10)
    const firstWord = parseInt(cleaned.split(':')[0] || '0', 16);
    if (Number.isFinite(firstWord)) {
      if ((firstWord & 0xfe00) === 0xfc00) return true;
      if ((firstWord & 0xffc0) === 0xfe80) return true;
      if ((firstWord & 0xff00) === 0xff00) return true; // multicast ff00::/8
    }
    return false;
  }

  return false;
}

/**
 * Validates that a user-provided URL is strictly public http(s) and cannot target
 * localhost, private LAN ranges, link-local cloud metadata IPs, or internal hostnames.
 */
export function isSafeExternalHttpUrl(rawUrl: string): boolean {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048) return false;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;

  const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (!host) return false;

  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localdomain') ||
    host === 'metadata.google.internal'
  ) {
    return false;
  }

  const unbracketed = host.replace(/^\[|\]$/g, '');
  if (net.isIP(unbracketed)) {
    return !isBlockedIpAddress(unbracketed);
  }

  // Require at least one dot for external public DNS hostnames (blocks bare single-label intranet hosts like http://redis or http://db)
  if (!host.includes('.')) return false;

  return true;
}
