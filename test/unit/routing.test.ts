import { describe, expect, it } from "vitest";
import type { Nitro, NitroEventHandler } from "nitro/types";

import { initNitroRouting, Router } from "../../src/routing.ts";

type Match = { data: unknown; params?: Record<string, string> } | undefined;

function compile(baseURL: string, routes: { route: string; data: unknown }[]) {
  const router = new Router<unknown>(baseURL);
  router._update(
    routes.map((r) => ({ ...r, method: "" })),
    { merge: true }
  );
  const code = router.compileToString({ serialize: (data) => JSON.stringify(data) });
  return new Function(`return ${code}`)() as (method: string, path: string) => Match;
}

describe("Router.compileToString", () => {
  it("resolves a single catch-all route relative to baseURL", () => {
    const findRoute = compile("/foo/", [{ route: "/**", data: "catchall" }]);

    expect(findRoute("GET", "/")).toBeUndefined();
    expect(findRoute("GET", "/foobar")).toBeUndefined();
    expect(findRoute("GET", "/foo")).toMatchObject({ params: {} });
    expect(findRoute("GET", "/foo/")).toMatchObject({ params: {} });
    expect(findRoute("GET", "/foo/bar/baz")).toMatchObject({ params: { 0: "bar/baz" } });
  });

  it.each(["", "/foo/"])("matches rou3 for a catch-all route (baseURL: %j)", (baseURL) => {
    const singleCatchAll = compile(baseURL, [{ route: "/**", data: "catchall" }]);
    const rou3 = compile(baseURL, [
      { route: "/**", data: "catchall" },
      { route: "/other", data: "other" },
    ]);

    for (const path of ["/", "/foo", "/foo/", "/foo/bar", "/foo/bar/", "/foo/bar/baz", "/foobar"]) {
      expect(singleCatchAll("GET", path), path).toEqual(rou3("GET", path));
    }
  });

  it("merges multiple catch-all handlers with a baseURL", () => {
    const findRoute = compile("/foo/", [
      { route: "/**", data: "a" },
      { route: "/**", data: "b" },
      { route: "/other", data: "other" },
    ]);

    expect(findRoute("GET", "/foo/bar")?.data).toEqual(["a", "b"]);
  });

  it("only merges method-agnostic base-level catch-all entries", () => {
    const router = new Router<string>("/b");
    router._update(
      [
        { route: "/foo/**", method: "", data: "x" },
        { route: "/foo/**", method: "", data: "y" },
        { route: "/**", method: "GET", data: "g1" },
        { route: "/**", method: "GET", data: "g2" },
      ],
      { merge: true, headFromGet: true }
    );
    // Neither nested catch-alls nor method-specific routes are merged into an array
    expect(router.routes.map((r) => [r.route, r.method, r.data])).toEqual([
      ["/foo/**", "", "x"],
      ["/foo/**", "", "y"],
      ["/**", "GET", "g1"],
      ["/**", "GET", "g2"],
    ]);
  });

  it("merges catch-all handlers without a baseURL too", () => {
    const router = new Router<string>("");
    router._update(
      [
        { route: "/**", method: "", data: "a" },
        { route: "/**", method: "", data: "b" },
      ],
      { merge: true }
    );
    expect(router.routes).toHaveLength(1);
    expect(router.routes[0].data).toEqual(["a", "b"]);
    expect(router.match("GET", "/x")).toEqual(["a", "b"]);
  });

  it("merges catch-all handlers once, in the routes list as well as the compiled matcher", () => {
    const router = new Router<unknown>("/foo/");
    router._update(
      [
        { route: "/**", method: "", data: "a" },
        { route: "/**", method: "", data: "b" },
        { route: "/other", method: "", data: "other" },
      ],
      { merge: true }
    );

    // A single entry with the merged handler array — not two serialized entries
    const catchAll = router.routes.filter((r) => r.route === "/**");
    expect(catchAll).toHaveLength(1);
    expect(catchAll[0].data).toEqual(["a", "b"]);

    const code = router.compileToString({ serialize: (data) => JSON.stringify(data) });
    const findRoute = new Function(`return ${code}`)() as (method: string, path: string) => Match;
    expect(findRoute("GET", "/foo/bar")?.data).toEqual(["a", "b"]);
  });

  it("compiles a single catch-all through the trie with identical params with and without a trailing slash", () => {
    const router = new Router<unknown>("/console/");
    router._update([{ route: "/**", method: "", data: "catchall" }], { merge: true });
    const code = router.compileToString({ serialize: (data) => JSON.stringify(data) });
    const findRoute = new Function(`return ${code}`)() as (method: string, path: string) => Match;

    expect(findRoute("GET", "/console")).toMatchObject({ params: {} });
    expect(findRoute("GET", "/console/")).toMatchObject({ params: {} });
    expect(findRoute("GET", "/console/bar/baz")).toMatchObject({
      params: { 0: "bar/baz", _: "bar/baz" },
    });
    expect(findRoute("GET", "/console/bar/baz/")).toMatchObject({
      params: { 0: "bar/baz", _: "bar/baz" },
    });
  });

  it.each(["/console", "/console/"])(
    "guards the baseURL and resolves the catch-all the same with and without a trailing slash (base: %j)",
    (baseURL) => {
      const router = new Router<unknown>(baseURL);
      router._update([{ route: "/**", method: "", data: "catchall" }], { merge: true });
      const code = router.compileToString({ serialize: (data) => JSON.stringify(data) });
      const findRoute = new Function(`return ${code}`)() as (method: string, path: string) => Match;

      expect(findRoute("GET", "/")).toBeUndefined();
      expect(findRoute("GET", "/consoler")).toBeUndefined();
      expect(findRoute("GET", "/other/x")).toBeUndefined();
      expect(findRoute("GET", "/console")).toMatchObject({ data: "catchall", params: {} });
      expect(findRoute("GET", "/console/")).toMatchObject({ data: "catchall", params: {} });
    }
  );
});

describe("Router headFromGet", () => {
  type R = { route: string; method: string; data: string; head?: boolean };

  function createRouter(routes: R[]) {
    const router = new Router<string>("");
    router._update(routes, { headFromGet: true });
    const code = router.compileToString({ serialize: (data) => JSON.stringify(data) });
    const compiled = new Function(`return ${code}`)() as (method: string, path: string) => Match;
    return { router, compiled };
  }

  function expectHeadMatch(routes: R[], path: string, expected: string | undefined) {
    const { router, compiled } = createRouter(routes);
    expect(router.match("HEAD", path), path).toBe(expected);
    expect(compiled("HEAD", path)?.data, path).toBe(expected);
  }

  it("matches `HEAD` requests with `GET` routes", () => {
    expectHeadMatch([{ route: "/a", method: "GET", data: "get" }], "/a", "get");
    expectHeadMatch([{ route: "/a/:id", method: "get", data: "get" }], "/a/1", "get");
  });

  it("prefers a `GET` route over a method-agnostic catch-all", () => {
    const routes = [
      { route: "/**", method: "", data: "catchall" },
      { route: "/a", method: "GET", data: "get" },
    ];
    expectHeadMatch(routes, "/a", "get");
    expectHeadMatch(routes, "/b", "catchall");
  });

  it("prefers a `HEAD` route with the same pattern", () => {
    const routes = [
      { route: "/a", method: "GET", data: "get" },
      { route: "/a", method: "HEAD", data: "head" },
    ];
    expectHeadMatch(routes, "/a", "head");
    expectHeadMatch([...routes].reverse(), "/a", "head");
  });

  it("prefers the most specific route", () => {
    const routes = [
      { route: "/a/**", method: "HEAD", data: "head" },
      { route: "/a/:id", method: "GET", data: "get" },
    ];
    expectHeadMatch(routes, "/a/1", "get");
    expectHeadMatch(routes, "/a/1/2", "head");
  });

  it("does not match `HEAD` requests with `head: false` routes", () => {
    expectHeadMatch([{ route: "/a", method: "GET", data: "get", head: false }], "/a", undefined);
    expectHeadMatch(
      [
        { route: "/**", method: "", data: "catchall" },
        { route: "/a", method: "GET", data: "get", head: false },
      ],
      "/a",
      "catchall"
    );
  });

  it("follows the first `GET` route of a pattern", () => {
    expectHeadMatch(
      [
        { route: "/a", method: "GET", data: "first", head: false },
        { route: "/a", method: "GET", data: "second" },
      ],
      "/a",
      undefined
    );
    expectHeadMatch(
      [
        { route: "/a", method: "GET", data: "first" },
        { route: "/a", method: "GET", data: "second", head: false },
      ],
      "/a",
      "first"
    );
  });

  it("keeps the registered routes as is", () => {
    const routes = [{ route: "/a", method: "GET", data: "get" }];
    expect(createRouter(routes).router.routes).toEqual(routes);
  });

  it("never adds `HEAD` copies to the routes list", () => {
    const routes = [
      { route: "/a", method: "GET", data: "get" },
      { route: "/b", method: "GET", data: "b", head: false },
      { route: "/c", method: "HEAD", data: "head" },
    ];
    const { router, compiled } = createRouter(routes as R[]);
    expect(router.routes.map((r) => [r.method, r.route])).toEqual([
      ["GET", "/a"],
      ["GET", "/b"],
      ["HEAD", "/c"],
    ]);
    // `HEAD` is still served by the `GET` route through trie-level fallback
    expect(router.match("HEAD", "/a")).toBe("get");
    expect(compiled("HEAD", "/a")?.data).toBe("get");
    expect(router.match("HEAD", "/b")).toBeUndefined();
  });

  it("excludes `HEAD` fallback matches from matchAll", () => {
    const router = new Router<string>("/base/");
    router._update(
      [
        { route: "/**", method: "", data: "any" },
        { route: "/a", method: "GET", data: "get" },
        { route: "/a", method: "GET", data: "get-2" },
      ],
      { headFromGet: true }
    );

    // GET middleware runs once on GET, and once (not twice) on HEAD
    expect(router.matchAll("GET", "/base/a")).toEqual(["any", "get", "get-2"]);
    expect(router.matchAll("HEAD", "/base/a")).toEqual(["any", "get", "get-2"]);

    const code = router.compileToString({
      serialize: (data) => JSON.stringify(data),
      matchAll: true,
    });
    const compiled = new Function(`return ${code}`)() as (
      method: string,
      path: string
    ) => { data: string }[];
    expect(compiled("GET", "/base/a").map((m) => m.data)).toEqual(["any", "get", "get-2"]);
    expect(compiled("HEAD", "/base/a").map((m) => m.data)).toEqual(["any", "get", "get-2"]);
  });

  it("serves the first `GET` route for a single HEAD match but every GET route in matchAll", () => {
    const router = new Router<string>("");
    router._update(
      [
        { route: "/a", method: "GET", data: "first" },
        { route: "/a", method: "GET", data: "second" },
      ],
      { headFromGet: true }
    );

    expect(router.match("HEAD", "/a")).toBe("first");
    expect(router.matchAll("HEAD", "/a")).toEqual(["first", "second"]);
    expect(router.matchAll("GET", "/a")).toEqual(["first", "second"]);
  });

  it("a first `GET` route with `head: false` disables HEAD fallback for the whole pattern", () => {
    const router = new Router<string>("");
    router._update(
      [
        { route: "/a", method: "GET", data: "first", head: false },
        { route: "/a", method: "GET", data: "second" },
      ],
      { headFromGet: true }
    );
    expect(router.match("HEAD", "/a")).toBeUndefined();
    expect(router.matchAll("HEAD", "/a")).toEqual([]);
    expect(router.matchAll("GET", "/a")).toEqual(["first", "second"]);
  });

  it("an explicit HEAD route wins without being duplicated in matchAll", () => {
    const router = new Router<string>("");
    router._update(
      [
        { route: "/a", method: "GET", data: "get" },
        { route: "/a", method: "HEAD", data: "head" },
      ],
      { headFromGet: true }
    );
    expect(router.match("HEAD", "/a")).toBe("head");
    expect(router.matchAll("HEAD", "/a")).toEqual(["head"]);
  });

  it("does not add `HEAD` copies without the option", () => {
    const router = new Router<string>("");
    router._update([{ route: "/a", method: "GET", data: "get" }]);
    expect(router.match("HEAD", "/a")).toBeUndefined();
  });
});

describe("initNitroRouting", () => {
  function createNitro(handlers: NitroEventHandler[]) {
    const nitro = {
      options: {
        dev: false,
        preset: "node-server",
        baseURL: "/",
        routeRules: {},
        routes: {},
        handlers,
        serveStatic: false,
        publicAssets: [],
      },
      scannedHandlers: [],
    } as unknown as Nitro;
    initNitroRouting(nitro);
    nitro.routing.sync();
    return nitro;
  }

  it("matches `HEAD` requests with `GET` routes unless `head: false`", () => {
    const nitro = createNitro([
      { route: "/a", method: "GET", handler: "./a.ts" },
      { route: "/b", method: "GET", handler: "./b.ts", head: false },
    ]);
    expect(nitro.routing.routes.match("HEAD", "/a")).toMatchObject({ handler: "./a.ts" });
    expect(nitro.routing.routes.match("HEAD", "/b")).toBeUndefined();
    expect(nitro.routing.routes.routes.map((r) => r.method)).toEqual(["GET", "GET"]);
  });

  it("runs `GET` middleware for `HEAD` requests unless `head: false`", () => {
    const nitro = createNitro([
      { route: "/a", method: "GET", handler: "./a.ts", middleware: true },
      { route: "/a", method: "GET", handler: "./b.ts", middleware: true, head: false },
    ]);
    const handlers = (method: string) =>
      nitro.routing.routedMiddleware.matchAll(method, "/a").map((h) => h.handler);
    expect(handlers("GET")).toEqual(["./a.ts", "./b.ts"]);
    expect(handlers("HEAD")).toEqual(["./a.ts"]);
  });

  it("keeps a single raw entry per route with a baseURL and serves HEAD from trie-only copies", () => {
    const nitro = {
      options: {
        dev: false,
        preset: "node-server",
        baseURL: "/console/",
        routeRules: {},
        routes: {},
        handlers: [
          { route: "/admin/**", method: "GET", handler: "./mw.ts", middleware: true },
          { route: "/admin", method: "GET", handler: "./page.ts" },
        ],
        serveStatic: false,
        publicAssets: [],
      },
      scannedHandlers: [],
    } as unknown as Nitro;
    initNitroRouting(nitro);
    nitro.routing.sync();

    // No method or HEAD copies leak into the raw routes lists
    expect(nitro.routing.routes.routes.map((r) => r.method)).toEqual(["GET"]);
    expect(nitro.routing.routedMiddleware.routes.map((r) => r.method)).toEqual(["GET"]);

    expect(nitro.routing.routes.match("HEAD", "/console/admin")).toMatchObject({
      handler: "./page.ts",
    });
    expect(
      nitro.routing.routedMiddleware.matchAll("HEAD", "/console/admin/x").map((h) => h.handler)
    ).toEqual(["./mw.ts"]);
  });

  it("merges the SSR and server-entry catch-all into one raw entry with an array of handlers", () => {
    const nitro = {
      options: {
        dev: false,
        preset: "node-server",
        baseURL: "/console",
        routeRules: {},
        routes: {},
        handlers: [
          { route: "/**", lazy: true, handler: "./renderer.ts" },
          { route: "/**", lazy: false, handler: "./entry.ts" },
          { route: "/other", method: "GET", handler: "./other.ts" },
        ],
        serveStatic: false,
        publicAssets: [],
      },
      scannedHandlers: [],
    } as unknown as Nitro;
    initNitroRouting(nitro);
    nitro.routing.sync();

    const catchAll = nitro.routing.routes.routes.filter((r) => r.route === "/**");
    expect(catchAll).toHaveLength(1);
    expect((catchAll[0].data as { handler: string }[]).map((h) => h.handler)).toEqual([
      "./renderer.ts",
      "./entry.ts",
    ]);
    // The merged trie entry behaves like a single catch-all match
    expect(
      (nitro.routing.routes.match("GET", "/console/anything") as { handler: string }[]).map(
        (h) => h.handler
      )
    ).toEqual(["./renderer.ts", "./entry.ts"]);
  });
});
