// Egress guard for outbound fetches to hostnames chosen from remote identity
// data (DID documents, PDS endpoints, push subscriptions). Hostname syntax
// checks alone are not enough: a public hostname can resolve to a private or
// loopback address (DNS rebinding SSRF). Resolve over DNS-over-HTTPS before
// connecting and reject targets with any private answer.
//
// Workers cannot pin a fetch to a specific resolved address, so the checked
// answer and the connection are separate resolutions. Checking at the last
// decision point — immediately before the fetch — narrows the rebind window to
// the validation-to-connect gap, and failing closed removes the DoH-error
// bypass. The full fix requires the deployment's own egress boundary to drop
// private destinations; this check ensures the Worker never asks for one.

export function isPrivateIp(ip: string): boolean {
  // IPv4-mapped IPv6 forms (e.g. ::ffff:127.0.0.1) resolve to the IPv4 host.
  const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (mapped) return isPrivateIp(mapped[1]);
  if (ip.includes('.')) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts;
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19 || b === 51))
      || (a === 203 && b === 0) || a >= 224;
  }
  const v6 = ip.toLowerCase();
  return v6 === '::1' || v6 === '::' || v6.startsWith('fc') || v6.startsWith('fd')
    || v6.startsWith('fe80') || v6.startsWith('fe90') || v6.startsWith('fea0') || v6.startsWith('feb0');
}

const dohCache = new Map<string, { private: boolean; expiresAt: number }>();

// Resolves a hostname's A and AAAA records over DoH. Returns true when any
// answer is private, when the name resolves to nothing, and — unlike a
// fail-open design — when the lookup itself cannot be completed. Results cache
// briefly so repeated fetches to one host do not each cost a DoH round trip.
export async function resolvesToPrivateIp(hostname: string): Promise<boolean> {
  const host = hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  const cached = dohCache.get(host);
  if (cached && cached.expiresAt > Date.now()) return cached.private;
  let privateResult = true; // fail closed until a lookup proves otherwise
  try {
    const lookup = async (type: 'A' | 'AAAA') => {
      const res = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${type}`, {
        headers: { accept: 'application/dns-json' },
        signal: AbortSignal.timeout(3000),
      });
      if (!res.ok) return { answers: [] as string[], ok: false };
      const data = await res.json() as { Answer?: Array<{ type: number; data: string }> };
      return { answers: (data.Answer || []).filter((a) => a.type === (type === 'A' ? 1 : 28)).map((a) => a.data), ok: true };
    };
    const [a, aaaa] = await Promise.all([lookup('A'), lookup('AAAA')]);
    if (a.ok || aaaa.ok) {
      const ips = [...a.answers, ...aaaa.answers];
      // No addresses at all means the host cannot resolve — block it rather
      // than guessing.
      privateResult = ips.length === 0 || ips.some(isPrivateIp);
    }
  } catch {
    // DoH unreachable: fail closed (see header comment).
  }
  dohCache.set(host, { private: privateResult, expiresAt: Date.now() + 5 * 60 * 1000 });
  if (dohCache.size > 5000) dohCache.clear();
  return privateResult;
}

// Numeric and literal IP hostnames never need a lookup: the literal itself is
// the address the connection would use. Callers' syntax checks already reject
// numeric IPv4 forms; this catches bracketed IPv6 literals.
export function isPrivateIpLiteral(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (host.includes(':')) return isPrivateIp(host);
  if (/^[0-9.]+$/.test(host)) return true;
  return false;
}
