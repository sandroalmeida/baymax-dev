/** Shared by dispatch and the cockpit: saved endpoint aliases always use this precedence. */
export function effectiveHomeLabEndpoint(aliases?: {
  endpoint?: unknown;
  endpointUrl?: unknown;
  baseUrl?: unknown;
}): string | undefined {
  const value = aliases?.endpoint ?? aliases?.endpointUrl ?? aliases?.baseUrl;
  return value === undefined || value === null ? undefined : String(value);
}

/** Canonical HTTP(S) API root; no credentials, query or fragment may reach a local route. */
export function normalizeEndpointUrl(endpoint: string): string {
  if (!endpoint || typeof endpoint !== 'string') {
    throw new Error('Endpoint URL must be a non-empty string');
  }
  const parsed = new URL(endpoint.trim());
  if (
    !['http:', 'https:'].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  )
    throw new Error('Endpoint must be an HTTP(S) URL without credentials, query or fragment');
  const basePath = parsed.pathname.replace(/\/+$/, '');
  parsed.pathname = basePath.endsWith('/v1') ? basePath : `${basePath}/v1`;
  return parsed.toString().replace(/\/+$/, '');
}

/** Invalid or missing routes never compare equal; equivalent accepted URL spellings do. */
export function homeLabEndpointsMatch(left: unknown, right: unknown): boolean {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  try {
    return normalizeEndpointUrl(left) === normalizeEndpointUrl(right);
  } catch {
    return false;
  }
}
