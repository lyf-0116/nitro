import { HTTPError, type HTTPEvent } from "h3";
import {
  createErrorHeaders,
  createErrorRedirectResponse,
  resolveErrorDecision,
  type ErrorHandlerOptions,
  type InternalHandlerResponse,
} from "./utils.ts";
import { FastResponse } from "srvx";
import type { NitroErrorHandler } from "nitro/types";

const errorHandler: NitroErrorHandler = (error, event) => {
  const res = defaultHandler(error, event);
  return new FastResponse(
    typeof res.body === "string" ? res.body : JSON.stringify(res.body, null, 2),
    res
  );
};

export default errorHandler;

export function defaultHandler(
  error: HTTPError,
  event: HTTPEvent,
  // Production always responds with JSON; the options are accepted for
  // parity with the dev default handler (`{ json: true }` from custom handlers).
  _opts?: ErrorHandlerOptions
): InternalHandlerResponse {
  const decision = resolveErrorDecision(error, event);
  const { unhandled, status, statusText } = decision;

  if (decision.redirect) {
    return createErrorRedirectResponse(error, event, decision);
  }

  const headers = createErrorHeaders(error, event, unhandled);
  headers.set("content-type", "application/json; charset=utf-8");

  const jsonBody = unhandled
    ? { status, unhandled: true }
    : typeof error.toJSON === "function"
      ? error.toJSON()
      : { status, statusText, message: error.message };

  return {
    status,
    statusText,
    headers,
    body: {
      error: true,
      ...jsonBody,
    },
  };
}
