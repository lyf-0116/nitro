import { HTTPError, getRequestURL } from "h3";
import type { H3Event, HTTPEvent } from "h3";
import type { NitroErrorHandler } from "nitro/types";

export function defineErrorHandler(handler: NitroErrorHandler): NitroErrorHandler {
  return handler;
}

export type ErrorHandlerOptions = {
  silent?: boolean;
  json?: boolean;
};

export type InternalHandlerResponse = {
  status?: number;
  statusText?: string | undefined;
  headers?: HeadersInit;
  body?: string | Record<string, any>;
};

/**
 * Facts about an error response resolved in one place so the dev and
 * production handlers agree on `unhandled`, `status`/`statusText` and the
 * 404-to-`baseURL` redirect `Location`. Rendering (HTML page, stack traces,
 * JSON shape and console output) stays with each handler.
 */
export type ResolvedError = {
  unhandled: boolean;
  status: number;
  statusText: string;
  url: URL;
  redirect?: {
    status: 302;
    statusText: "Found";
    location: string;
  };
};

export function resolveErrorDecision(
  error: HTTPError,
  event: HTTPEvent,
  options: { baseURL?: string } = {}
): ResolvedError {
  const unhandled = error.unhandled ?? !HTTPError.isError(error);
  const { status = 500, statusText = "" } = unhandled ? {} : error;
  const url = getRequestURL(event, { xForwardedHost: true, xForwardedProto: true });

  let redirect: ResolvedError["redirect"];
  if (status === 404) {
    const baseURL = options.baseURL || import.meta.baseURL || "/";
    if (/^\/[^/]/.test(baseURL) && !url.pathname.startsWith(baseURL)) {
      redirect = {
        status: 302,
        statusText: "Found",
        location: `${baseURL}${url.pathname.slice(1)}${url.search}`,
      };
    }
  }

  return { unhandled, status, statusText, url, redirect };
}

/**
 * Create error response headers from `error.headers` (for handled errors)
 * merged with headers staged in `event.res.errHeaders` (cookies, CORS, ...).
 */
export function createErrorHeaders(
  error: HTTPError,
  event: HTTPEvent,
  unhandled?: boolean
): Headers {
  const headers = new Headers(unhandled ? {} : error.headers);
  const errHeaders = (event as H3Event).res?.errHeaders;
  if (errHeaders) {
    for (const [name, value] of errHeaders) {
      if (name === "set-cookie") {
        headers.append(name, value);
      } else {
        headers.set(name, value);
      }
    }
  }
  return headers;
}

/**
 * Build the early 302 response for a 404 whose path is outside of `baseURL`.
 * Error headers and staged `errHeaders` (e.g. a session `set-cookie`) are
 * merged before the redirect is returned.
 */
export function createErrorRedirectResponse(
  error: HTTPError,
  event: HTTPEvent,
  decision: ResolvedError
): InternalHandlerResponse {
  const redirect = decision.redirect!;
  const headers = createErrorHeaders(error, event, decision.unhandled);
  headers.set("location", redirect.location);
  return {
    status: redirect.status,
    statusText: redirect.statusText,
    headers,
    body: "Redirecting...",
  };
}
