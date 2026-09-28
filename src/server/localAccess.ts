import type { FastifyRequest } from 'fastify';

/** Hostnames the daemon accepts in a Host or Origin header (URL and Host forms of IPv6). */
const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/** Addresses `listen` accepts for loopback; the bracketed form is only valid inside a URL. */
const LOOPBACK_BIND_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** The daemon has no authentication, so it must never listen beyond loopback. */
export function assertLoopbackBindHost(host: string): void {
  if (!LOOPBACK_BIND_HOSTS.has(host.trim().toLowerCase())) {
    throw new Error(
      `Refusing to bind Baymax to "${host}": the API has no authentication and only loopback ` +
        'addresses (127.0.0.1, ::1, localhost) are allowed. Use an authenticated tunnel for remote access.',
    );
  }
}

/** Hostname part of a Host header value (`localhost:4000`, `[::1]:4000`, `127.0.0.1`). */
function hostHeaderHostname(value: string): string {
  const trimmed = value.trim().toLowerCase();
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']');
    return end === -1 ? trimmed : trimmed.slice(0, end + 1);
  }
  const colon = trimmed.lastIndexOf(':');
  return colon === -1 ? trimmed : trimmed.slice(0, colon);
}

/** A DNS-rebinding page reaches the daemon under its own hostname; only loopback names pass. */
export function isLoopbackHost(value: string | undefined): boolean {
  return value !== undefined && LOOPBACK_HOSTNAMES.has(hostHeaderHostname(value));
}

/** True when `origin` is the daemon's own origin: http, a loopback hostname, and its port. */
export function isDaemonOrigin(origin: string, port: number | undefined): boolean {
  if (port === undefined || port <= 0) return false;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  return (
    url.protocol === 'http:' &&
    LOOPBACK_HOSTNAMES.has(url.hostname.toLowerCase()) &&
    (url.port || '80') === String(port)
  );
}

/**
 * Returns a rejection reason, or null when the request may proceed. Browsers always send
 * Origin on cross-origin writes and WebSocket upgrades; clients that send none (curl, tests)
 * are not browsers and cannot be driven by another site.
 */
export function localAccessViolation(
  request: FastifyRequest,
  fallbackPort: number | undefined,
): string | null {
  if (!isLoopbackHost(request.headers.host)) {
    return 'Requests must address the daemon by a loopback hostname';
  }
  const origin = request.headers.origin;
  const isUpgrade = request.headers.upgrade?.toLowerCase() === 'websocket';
  if (origin && (isUpgrade || !SAFE_METHODS.has(request.method))) {
    const port = request.socket?.localPort ?? fallbackPort;
    if (!isDaemonOrigin(origin, port)) {
      return `Origin ${origin} may not control the daemon`;
    }
  }
  return null;
}

/**
 * Origin the Vite dev proxy forwards to the daemon. Only the dev server's own loopback origin
 * (on the port the request arrived at) is presented as the daemon's origin; any other origin,
 * including a rebinding or cross-site page, passes through unchanged so the daemon rejects it.
 */
export function devProxyOrigin(
  origin: string | undefined,
  devServerPort: number | undefined,
  daemonOrigin: string,
): string | undefined {
  return origin !== undefined && isDaemonOrigin(origin, devServerPort) ? daemonOrigin : origin;
}
