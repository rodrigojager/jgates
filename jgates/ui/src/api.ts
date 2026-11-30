// Client of the local server: same-origin cookie session plus the CSRF header the server hands out in GET /api/session.

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly fix: string | null,
    readonly body: Record<string, any>,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export class SessionLostError extends ApiError {
  constructor(error: ApiError, readonly renewable: boolean) {
    super(error.status, "SESSION_LOST", error.message, error.fix, error.body);
    this.name = "SessionLostError";
  }
}

type Csrf = { header: string; token: string };
let csrf: Csrf | null = null;

async function readSession(): Promise<Csrf> {
  const response = await fetch("/api/session", { credentials: "same-origin", headers: { Accept: "application/json" } });
  const json = await response.json().catch(() => ({}));
  if (!response.ok) throw new ApiError(response.status, json.code ?? "SESSION", json.message ?? "session", json.fix ?? null, json);
  if (typeof json.csrfHeader !== "string" || !json.csrfHeader || typeof json.csrfToken !== "string" || !json.csrfToken) {
    throw new ApiError(response.status, "SESSION", "session", null, json);
  }
  return { header: json.csrfHeader, token: json.csrfToken };
}

function isSessionRequired(error: ApiError): boolean {
  return error.status === 401 && error.code === "SESSION_REQUIRED";
}

async function ensureCsrf(): Promise<Csrf> {
  try {
    return csrf ?? (csrf = await readSession());
  } catch (error) {
    if (error instanceof ApiError && isSessionRequired(error)) throw new SessionLostError(error, false);
    throw error;
  }
}

export async function renewSession(): Promise<boolean> {
  csrf = null;
  try {
    csrf = await readSession();
    return true;
  } catch {
    return false;
  }
}

/** Event fired after every write the server accepted, so the frame reads what an action may have changed (Git state). */
export const CHANGED_EVENT = "jgates:changed";

/**
 * The rejection of a request that was aborted on purpose (the screen that asked was left, or asked again with another
 * key): never an error to show, and never a sign that the server stopped.
 */
export function isAbortError(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { name?: unknown }).name === "AbortError";
}

/**
 * One request to the local server. `signal` aborts it (useAsync hands its loader one that fires when the key changes or
 * the screen is left); the rejection is then an AbortError, which `isAbortError` recognises.
 */
export async function api<T = any>(method: "GET" | "POST" | "PUT" | "DELETE", path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const headers: Record<string, string> = { Accept: "application/json" };
  const token = method === "GET" ? null : await ensureCsrf();
  if (token) headers[token.header] = token.token;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(path, {
    method,
    signal,
    credentials: "same-origin",
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const json = (await response.json().catch(() => ({}))) as Record<string, any>;
  if (!response.ok) {
    const error = new ApiError(response.status, String(json.code ?? "ERROR"), String(json.message ?? response.statusText), (json.fix as string | null) ?? null, json);
    if (token && (isSessionRequired(error) || (error.status === 403 && error.code === "CSRF_INVALID"))) {
      if (csrf === token) csrf = null;
      // Probe without accepting a replacement token until the user chooses to renew.
      const renewable = await readSession().then(() => true, () => false);
      throw new SessionLostError(error, renewable);
    }
    throw error;
  }
  if (method !== "GET" && typeof window !== "undefined") window.dispatchEvent(new Event(CHANGED_EVENT));
  return json as T;
}

export const documentPath = (instance: string, binding: string, suffix = ""): string =>
  `/api/documents/${encodeURIComponent(instance)}/${encodeURIComponent(binding)}${suffix}`;

export const entryQuery = (entry: string | null): string => (entry ? `?entry=${encodeURIComponent(entry)}` : "");
