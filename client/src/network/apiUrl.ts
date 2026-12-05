const ABSOLUTE_URL_PATTERN = /^https?:\/\//i;

function isApiRelativePath(path: string): boolean {
  return (
    path === '/api' ||
    path.startsWith('/api/') ||
    path.startsWith('/api?')
  );
}

/**
 * Normalizes optional base URL from VITE_API_URL.
 * When unset or blank, returns empty string so API calls use same-origin relative `/api` paths.
 */
export function getApiBaseUrl(overrideBaseUrl?: string): string {
  const raw =
    overrideBaseUrl !== undefined
      ? overrideBaseUrl
      : import.meta.env.VITE_API_URL;
  if (!raw) {
    return '';
  }
  return raw.trim().replace(/\/+$/, '');
}

/**
 * Resolves a backend API path against VITE_API_URL when configured,
 * defaulting cleanly to relative `/api/...` paths on the same origin.
 */
export function resolveApiUrl(path: string, overrideBaseUrl?: string): string {
  if (ABSOLUTE_URL_PATTERN.test(path)) {
    return path;
  }

  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  const base = getApiBaseUrl(overrideBaseUrl);
  if (!base) {
    return normalizedPath;
  }

  if (
    base.endsWith('/api') &&
    (normalizedPath === '/api' || normalizedPath.startsWith('/api/'))
  ) {
    const suffix = normalizedPath.slice(4);
    return `${base}${suffix}`;
  }

  return `${base}${normalizedPath}`;
}

/**
 * Resolves `fetch` inputs targeting `/api` endpoints without altering non-API static asset paths.
 */
export function resolveApiFetchInput(
  input: RequestInfo | URL,
  overrideBaseUrl?: string,
): RequestInfo | URL {
  if (typeof input === 'string' && isApiRelativePath(input)) {
    return resolveApiUrl(input, overrideBaseUrl);
  }
  return input;
}
