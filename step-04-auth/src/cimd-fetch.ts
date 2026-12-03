import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";

/**
 * Exact metadata documents and key sets fetched from the published client
 * documents. This is an allowlist, not a pinned connection: Workers cannot
 * connect to a checked IP and still verify the certificate name.
 *
 * Claude web and desktop:
 * https://claude.ai/oauth/mcp-oauth-client-metadata
 * Claude's confidential document (the public URL plus /confidential_client):
 * https://claude.ai/oauth/mcp-oauth-client-metadata/confidential_client
 * Its jwks_uri: https://claude.ai/v1/mcp/jwks
 * ChatGPT: https://chatgpt.com/oauth/client.json
 * Its jwks_uri: https://chatgpt.com/oauth/jwks.json
 */
const ALLOWED_METADATA_URLS = [
  "https://claude.ai/oauth/mcp-oauth-client-metadata",
  "https://claude.ai/oauth/mcp-oauth-client-metadata/confidential_client",
  "https://chatgpt.com/oauth/client.json",
] as const;

const ALLOWED_JWKS_URLS = [
  "https://claude.ai/v1/mcp/jwks",
  "https://chatgpt.com/oauth/jwks.json",
] as const;

const ALLOWED_URLS = new Set<string>([...ALLOWED_METADATA_URLS, ...ALLOWED_JWKS_URLS]);

/** Redirects we refuse to follow. 304 is not a redirect and is returned as-is. */
const REDIRECT_STATUSES = new Set([300, 301, 302, 303, 307, 308]);

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") {
    return input;
  }
  if (input instanceof URL) {
    return input.href;
  }
  return input.url;
}

/**
 * Returns one of the five approved URL strings, or undefined.
 * Comparison is exact: a trailing slash, an empty query, or an empty fragment
 * is a different string and is refused.
 */
export function approvedClientMetadataUrl(input: RequestInfo | URL): string | undefined {
  const value = requestUrl(input);
  for (const allowed of ALLOWED_URLS) {
    if (value === allowed) {
      return allowed;
    }
  }
  return undefined;
}

export function isAllowedMetadataDocumentUrl(value: string): boolean {
  return ALLOWED_METADATA_URLS.some((allowed) => allowed === value);
}

/**
 * Fetches one allowlisted HTTPS URL and never follows a redirect.
 * The request target is the approved string, not the caller's original input.
 * A 300, 301, 302, 303, 307, or 308 is returned with its status and without a
 * Location. A 304 is returned unchanged so a conditional revalidation can succeed.
 */
export const fetchClientMetadataResource: ClientMetadataResourceFetch = async (input, init) => {
  const target = approvedClientMetadataUrl(input);
  if (target === undefined) {
    throw new Error("Refused a client metadata URL that is not on the allowlist.");
  }

  const method = init?.method ?? (input instanceof Request ? input.method : "GET");
  const headers = init?.headers ?? (input instanceof Request ? input.headers : undefined);
  const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
  const response = await fetch(target, {
    method,
    headers,
    signal,
    redirect: "manual",
  });

  if (response.redirected) {
    throw new Error("Refused to follow a redirect from a client metadata URL.");
  }
  if (!REDIRECT_STATUSES.has(response.status)) {
    return response;
  }

  await response.body?.cancel();
  const responseHeaders = new Headers(response.headers);
  responseHeaders.delete("location");
  return new Response(null, {
    status: response.status,
    statusText: response.statusText,
    headers: responseHeaders,
  });
};
