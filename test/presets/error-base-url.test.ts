import { resolve } from "pathe";
import { describe, expect, it } from "vitest";
import { setupTest, startServer } from "../tests.ts";

// Regression for the 404 -> baseURL 302 branch returning before merging
// `event.res.errHeaders`: a `set-cookie` staged by middleware (e.g. an auth
// session) was dropped, leaving the client unauthenticated after redirect.
describe("nitro:error:base-url redirect headers (node-middleware)", async () => {
  const ctx = await setupTest("node-middleware", {
    outDirSuffix: "-base-url-error",
    config: { baseURL: "/app/" },
  });

  it("merges errHeaders into the baseURL 302", async () => {
    const entryPath = resolve(ctx.outDir, "server/index.mjs");
    const { middleware } = await import(entryPath);
    await startServer(ctx, middleware);

    const res = await ctx.fetch("/base-cookie-404", { redirect: "manual" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/app/base-cookie-404");
    expect(res.headers.getSetCookie()).toContain("base_session=auth-token; Path=/");

    const control = await ctx.fetch("/plain-missing", { redirect: "manual" });
    expect(control.status).toBe(302);
    expect(control.headers.get("location")).toBe("/app/plain-missing");
    expect(control.headers.getSetCookie()).toEqual([]);
  }, 120_000);
});

describe("nitro:error:base-url redirect headers (nitro-dev)", async () => {
  const ctx = await setupTest("nitro-dev", {
    outDirSuffix: "-base-url-error",
    config: { baseURL: "/app/" },
  });

  it("merges errHeaders into the baseURL 302", async () => {
    const res = await ctx.fetch("/base-cookie-404", { redirect: "manual" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/app/base-cookie-404");
    expect(res.headers.getSetCookie()).toContain("base_session=auth-token; Path=/");

    const control = await ctx.fetch("/plain-missing", { redirect: "manual" });
    expect(control.status).toBe(302);
    expect(control.headers.get("location")).toBe("/app/plain-missing");
    expect(control.headers.getSetCookie()).toEqual([]);
  }, 120_000);
});
