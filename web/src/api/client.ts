/**
 * The consumer app's API client. Same origin as the server, so the session
 * cookie rides along; every failure becomes an ApiError with the server's
 * message and code, so pages can show what went wrong.
 */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string | null;
  readonly body: unknown;

  constructor(message: string, status: number, code: string | null, body: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

function errorFromBody(status: number, body: unknown, fallback: string): ApiError {
  const record = body && typeof body === "object" ? body as Record<string, unknown> : {};
  const message = typeof record.error === "string" ? record.error
    : typeof record.message === "string" ? record.message
    : fallback;
  const code = typeof record.code === "string" ? record.code : null;
  return new ApiError(message, status, code, body);
}

export async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      credentials: "include",
      cache: "no-store",
      headers: {
        Accept: "application/json",
        // A FormData body sets its own multipart content type, with the boundary.
        ...(body !== undefined && !(body instanceof FormData) ? { "Content-Type": "application/json" } : {}),
      },
      body: body instanceof FormData ? body : body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError("Can't reach Orqestra. Check your connection and try again.", 0, "network", null);
  }
  const text = await res.text();
  let payload: unknown = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
  }
  if (!res.ok) throw errorFromBody(res.status, payload, `Request failed (${res.status})`);
  return payload as T;
}

const BASE = "/api";

export const api = {
  get: <T>(path: string) => request<T>("GET", `${BASE}${path}`),
  post: <T>(path: string, body: unknown = {}) => request<T>("POST", `${BASE}${path}`, body),
  put: <T>(path: string, body: unknown) => request<T>("PUT", `${BASE}${path}`, body),
  patch: <T>(path: string, body: unknown) => request<T>("PATCH", `${BASE}${path}`, body),
  delete: <T>(path: string) => request<T>("DELETE", `${BASE}${path}`),
};
