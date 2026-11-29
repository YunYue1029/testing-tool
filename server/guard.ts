// Who may call /api. The server binds loopback, but that alone does not keep a
// web page out: a page on evil.com can point its own DNS name at 127.0.0.1
// (DNS rebinding) and then talk to this port as if it were same-origin —
// including /api/run, which executes scripts and shell commands. What gives it
// away is the Host it has to send (evil.com:7620) and the Origin a browser
// attaches to every non-GET (http://evil.com:7620). So a request is let in only
// when the host it named is this machine, and the page it came from, if any,
// is too.

const LOOPBACK = /^(localhost|[\w-]+(\.[\w-]+)*\.localhost|127(\.\d{1,3}){3}|\[::1\]|::1)$/i;

// The hostname part of a Host header or an Origin, lower-cased, without the
// port. IPv6 keeps its brackets, the way a Host header writes it.
function hostnameOf(hostish: string): string {
  const h = hostish.trim().toLowerCase();
  if (h.startsWith('[')) return h.slice(0, h.indexOf(']') + 1);
  return h.split(':')[0]!;
}

function isLoopback(hostname: string): boolean {
  return LOOPBACK.test(hostname);
}

// An address written as itself rather than a name. Rebinding needs a DNS name
// the attacker controls, so an IP literal can never be one.
const IP_LITERAL = /^(\d{1,3}(\.\d{1,3}){3}|\[[0-9a-f:.]+\])$/i;

// `bindHost` is what the server listens on. Loopback names are always fine;
// a specific address someone deliberately bound (HOST=192.168.1.5) is fine
// under that name too. A wildcard bind (0.0.0.0, ::) opened the port to the
// network, so the machine is reached by its LAN address — an IP literal, or a
// .local mDNS name — but still never by an arbitrary DNS name.
function allowedRequest(
  host: string | undefined,
  origin: string | undefined,
  bindHost: string,
): { ok: true } | { ok: false; reason: string } {
  const wildcard = bindHost === '0.0.0.0' || bindHost === '::';
  const hostname = hostnameOf(host || '');
  const hostOk = isLoopback(hostname) || hostname === hostnameOf(bindHost)
    || (wildcard && (IP_LITERAL.test(hostname) || hostname.endsWith('.local')));
  if (!hostOk) return { ok: false, reason: `Host "${host || ''}" is not this machine` };

  if (origin === undefined) return { ok: true }; // not a browser page: curl, MCP, a test
  let originHost: string;
  try {
    originHost = new URL(origin).host;
  } catch {
    // "null" (a sandboxed frame, a file:// page) and anything unparseable.
    return { ok: false, reason: `Origin "${origin}" is not allowed` };
  }
  const oh = hostnameOf(originHost);
  if (isLoopback(oh) || oh === hostname) return { ok: true };
  return { ok: false, reason: `Origin "${origin}" is not allowed` };
}

export { allowedRequest, hostnameOf, isLoopback };
