import { HTTPError } from "h3";
import { describe, expect, it } from "vitest";
import {
  createErrorRedirectResponse,
  resolveErrorDecision,
} from "../../src/runtime/internal/error/utils.ts";
import { defaultHandler as prodDefaultHandler } from "../../src/runtime/internal/error/prod.ts";
import { defaultHandler as devDefaultHandler } from "../../src/runtime/internal/error/dev.ts";

function createMockEvent(
  path = "/missing",
  options: { accept?: string; errHeaders?: Headers } = {}
) {
  const url = new URL(`http://localhost${path}`);
  const headers = new Headers({ host: "localhost" });
  if (options.accept) {
    headers.set("accept", options.accept);
  }
  return {
    url,
    req: { method: "GET", url: url.toString(), headers },
    res: { errHeaders: options.errHeaders ?? new Headers() },
  } as any;
}

describe("shared error decision", () => {
  it("detects unhandled plain errors and defaults to 500", () => {
    const decision = resolveErrorDecision(
      new Error("boom") as unknown as HTTPError,
      createMockEvent()
    );
    expect(decision.unhandled).toBe(true);
    expect(decision.status).toBe(500);
    expect(decision.statusText).toBe("");
    expect(decision.redirect).toBeUndefined();
  });

  it("reads status and statusText from handled HTTPErrors", () => {
    const error = new HTTPError({ status: 403, statusText: "Forbidden", message: "nope" });
    const decision = resolveErrorDecision(error, createMockEvent("/forbidden"));
    expect(decision.unhandled).toBe(false);
    expect(decision.status).toBe(403);
    expect(decision.statusText).toBe("Forbidden");
  });

  it("builds the baseURL redirect Location once for a 404 outside baseURL", () => {
    const decision = resolveErrorDecision(
      new HTTPError({ status: 404 }),
      createMockEvent("/missing?x=1"),
      { baseURL: "/app/" }
    );
    expect(decision.redirect).toEqual({
      status: 302,
      statusText: "Found",
      location: "/app/missing?x=1",
    });
  });

  it("does not redirect when the path already starts with baseURL", () => {
    const decision = resolveErrorDecision(
      new HTTPError({ status: 404 }),
      createMockEvent("/app/missing"),
      { baseURL: "/app/" }
    );
    expect(decision.redirect).toBeUndefined();
  });

  it("does not redirect for the root baseURL", () => {
    const decision = resolveErrorDecision(
      new HTTPError({ status: 404 }),
      createMockEvent("/missing"),
      { baseURL: "/" }
    );
    expect(decision.redirect).toBeUndefined();
  });

  it("merges error and errHeaders before returning the redirect", () => {
    const errHeaders = new Headers();
    errHeaders.set("x-err-header", "err-value");
    errHeaders.append("set-cookie", "base_session=abc; Path=/");
    const event = createMockEvent("/missing", { errHeaders });
    const error = new HTTPError({
      status: 404,
      headers: { "x-custom-error": "custom-value" },
    });
    const decision = resolveErrorDecision(error, event, { baseURL: "/app/" });
    const response = createErrorRedirectResponse(error, event, decision);

    expect(response.status).toBe(302);
    const headers = response.headers as Headers;
    expect(headers.get("location")).toBe("/app/missing");
    expect(headers.get("x-custom-error")).toBe("custom-value");
    expect(headers.get("x-err-header")).toBe("err-value");
    expect(headers.getSetCookie()).toContain("base_session=abc; Path=/");
  });
});

describe("defaultHandler options parity", () => {
  it("prod accepts { json: true } and returns the sanitized JSON body", () => {
    const response = prodDefaultHandler(
      new Error("Unhandled error") as unknown as HTTPError,
      createMockEvent("/errors/throw?unhandled"),
      { json: true }
    );
    expect(response.status).toBe(500);
    expect(response.body).toEqual({ error: true, status: 500, unhandled: true });
    expect((response.headers as Headers).get("content-type")).toBe(
      "application/json; charset=utf-8"
    );
  });

  it("prod merges staged errHeaders on the JSON error path", () => {
    const errHeaders = new Headers();
    errHeaders.set("x-err-header", "err-value");
    errHeaders.append("set-cookie", "err=1; Path=/");
    const event = createMockEvent("/errors/err-headers?handled", { errHeaders });
    const response = prodDefaultHandler(
      new HTTPError({ status: 403, message: "Forbidden" }),
      event,
      { json: true }
    );
    const headers = response.headers as Headers;
    expect(response.status).toBe(403);
    expect(headers.get("x-err-header")).toBe("err-value");
    expect(headers.getSetCookie()).toEqual(["err=1; Path=/"]);
  });

  it("dev honors { json: true } over an HTML Accept header and includes stack", async () => {
    const error = new HTTPError({ status: 503, statusText: "Custom", message: "Handled" });
    const response = await devDefaultHandler(
      error,
      createMockEvent("/errors/throw?handled", { accept: "text/html" }),
      { json: true, silent: true }
    );
    expect(response.status).toBe(503);
    const headers = response.headers as Headers;
    expect(headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(response.body).toMatchObject({
      error: true,
      status: 503,
      message: "Handled",
      stack: expect.any(Array),
    });
  });

  it("dev honors { json: false } and renders HTML for a JSON Accept header", async () => {
    const error = new HTTPError({ status: 500, message: "Html please" });
    const response = await devDefaultHandler(
      error,
      createMockEvent("/errors/throw", { accept: "application/json" }),
      { json: false, silent: true }
    );
    const headers = response.headers as Headers;
    expect(headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(typeof response.body).toBe("string");
    expect(response.body).toContain("Html please");
  });
});
