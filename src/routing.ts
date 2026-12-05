import type { Nitro, NitroEventHandler, NormalizedRouteRules } from "nitro/types";
import type { RouterContext } from "rou3";
import type { CompileRouterToStringOptions } from "rou3/compiler";

import { join } from "pathe";
import { runtimeDir } from "#nitro/meta";
import { normalizeRoute } from "h3";
import { addRoute, createRouter, findRoute, findAllRoutes } from "rou3";
import { compileRouterToString } from "rou3/compiler";
import { joinURL } from "ufo";
import { hash } from "./utils/hash.ts";

const isGlobalMiddleware = (h: NitroEventHandler) => !h.method && (!h.route || h.route === "/**");

export function initNitroRouting(nitro: Nitro) {
  const envConditions = new Set(
    [
      nitro.options.dev ? "dev" : "prod",
      nitro.options.preset,
      nitro.options.preset === "nitro-prerender" ? "prerender" : undefined,
    ].filter(Boolean) as string[]
  );
  const matchesEnv = (h: NitroEventHandler) => {
    const hEnv = Array.isArray(h.env) ? h.env : [h.env];
    const envs = hEnv.filter(Boolean) as string[];
    return envs.length === 0 || envs.some((env) => envConditions.has(env));
  };

  type MaybeArray<T> = T | T[];
  const routes = new Router<MaybeArray<NitroEventHandler & { _importHash: string }>>(
    nitro.options.baseURL
  );

  // Matched with route *patterns* at build time (presets), never with a request
  // path — the runtime rules matcher is compiled from `options.routeRules` by
  // `h3/rules` itself.
  const routeRules = new Router<NormalizedRouteRules & { _route: string }>(nitro.options.baseURL, {
    normalize: false,
  });

  // Matched for WebSocket upgrade requests only, before `routes`
  const webSocketRoutes = new Router<NitroEventHandler & { _importHash: string }>(
    nitro.options.baseURL
  );

  const globalMiddleware: (NitroEventHandler & { _importHash: string })[] = [];

  const routedMiddleware = new Router<NitroEventHandler & { _importHash: string }>(
    nitro.options.baseURL
  );

  const sync = () => {
    // Update route rules
    routeRules._update(
      Object.entries(nitro.options.routeRules).map(([route, data]) => ({
        route,
        method: "",
        data: {
          ...data,
          _route: route,
        },
      }))
    );

    // Update routes
    const _routes = [
      ...Object.entries(nitro.options.routes).flatMap(([route, handler]) => {
        if (typeof handler === "string") {
          handler = { handler };
        }
        return { ...handler, route, middleware: false };
      }),
      ...nitro.options.handlers,
      ...nitro.scannedHandlers,
    ].filter((h) => h && !h.middleware && matchesEnv(h));
    if (nitro.options.serverEntry && nitro.options.serverEntry.handler) {
      _routes.push({
        route: "/**",
        lazy: false,
        format: nitro.options.serverEntry.format,
        handler: nitro.options.serverEntry.handler,
      });
    }
    if (nitro.options.renderer?.handler) {
      _routes.push({
        route: "/**",
        lazy: true,
        handler: nitro.options.renderer?.handler,
      });
    }
    routes._update(
      _routes
        .filter((h) => !h.ws)
        .map((h) => ({
          ...h,
          method: h.method || "",
          data: handlerWithImportHash(h),
        })),
      { merge: true, headFromGet: true }
    );
    webSocketRoutes._update(
      _routes.filter((h) => h.ws).map((h) => ({ ...h, method: "", data: handlerWithImportHash(h) }))
    );

    // Update middleware
    const _middleware = [...nitro.scannedHandlers, ...nitro.options.handlers].filter(
      (h) => h && h.middleware && matchesEnv(h)
    );
    if (nitro.options.serveStatic) {
      _middleware.unshift({
        route: "/**",
        middleware: true,
        handler: join(runtimeDir, "internal/static"),
      });
    } else {
      for (const asset of nitro.options.publicAssets) {
        if (asset.fallthrough || !asset.baseURL || asset.baseURL === "/") {
          continue;
        }
        _middleware.unshift({
          route: joinURL(asset.baseURL, ":path+"),
          method: "GET",
          middleware: true,
          handler: join(runtimeDir, "internal/static-missing"),
        });
      }
    }
    globalMiddleware.splice(
      0,
      globalMiddleware.length,
      ..._middleware.filter((h) => isGlobalMiddleware(h)).map((m) => handlerWithImportHash(m))
    );
    routedMiddleware._update(
      _middleware
        .filter((h) => !isGlobalMiddleware(h))
        .map((h) => ({ ...h, method: h.method || "", data: handlerWithImportHash(h) })),
      // `HEAD` requests are served by `GET` routes, so they run `GET` middleware too
      { headFromGet: true }
    );
  };

  nitro.routing = Object.freeze({
    sync,
    routes,
    webSocketRoutes,
    routeRules,
    globalMiddleware,
    routedMiddleware,
  });
}

function handlerWithImportHash(h: NitroEventHandler) {
  // Handlers registered after options are resolved may still use windows separators
  const handler = h.handler.replace(/\\/g, "/");
  const id = (h.lazy ? "_lazy_" : "_") + hash(handler);
  return { ...h, handler, _importHash: id };
}

// --- Router ---

export interface Route<T = unknown> {
  route: string;
  method: string;
  data: T;
  /** Set to `false` to not also match `HEAD` requests with this `GET` route (see `headFromGet`). */
  head?: boolean;
}

export interface RouterOptions {
  /**
   * Normalize each pattern into the shape of the `event.url.pathname` it will be
   * matched against (percent-encoding, needless-escape decoding, dot segments),
   * mirroring what h3 does in its own `on()`.
   *
   * Turn this off for a router that is matched with another *pattern* rather
   * than with a request path — the two sides would otherwise normalize
   * differently and stop matching.
   *
   * @default true
   */
  normalize?: boolean;
}

export class Router<T> {
  _routes?: Route<T>[];
  _router?: RouterContext<T>;
  /**
   * Trie used by {@link matchAll}. Its `HEAD` fallback copies point at the original
   * `GET` route data (never at duplicated entries), so a `HEAD` request runs every
   * eligible `GET` middleware exactly once while {@link routes} stays free of copies.
   */
  _matchAllRouter?: RouterContext<T>;
  /**
   * Cached output of {@link compileToString}, invalidated by {@link _update}.
   *
   * Only one result is cached: each Router instance must always be compiled with
   * the same `opts` (including `matchAll`). Compiling one instance with differing
   * `opts` would silently return the first result, since `opts` holds a `serialize`
   * closure and is therefore not hashable into a cache key.
   */
  _compiled?: string;
  _baseURL: string;
  _normalize: boolean;

  constructor(baseURL?: string, opts?: RouterOptions) {
    this._normalize = opts?.normalize !== false;
    this._baseURL = baseURL ? (this._normalize ? normalizeRoute(baseURL) : baseURL) : "";
    if (this._baseURL.endsWith("/")) {
      this._baseURL = this._baseURL.slice(0, -1);
    }
    this._update([]);
  }

  get routes() {
    return this._routes!;
  }

  /**
   * @param opts.merge Merge the method-agnostic catch-all handlers of the base URL into a
   *   single route entry whose `data` is an array. Both {@link routes} and the tries share
   *   that one merged entry, so there is a single source of truth to serialize.
   * @param opts.headFromGet Also match `HEAD` requests with `GET` routes, unless a `HEAD`
   *   route has the same pattern or the (first) `GET` route of the pattern sets `head: false`.
   *   The `HEAD` copies exist only in the matching tries: {@link routes} stays as registered.
   */
  _update(routes: Route<T>[], opts?: { merge?: boolean; headFromGet?: boolean }) {
    this._compiled = undefined;
    const baseURL = this._baseURL;
    const normalized = routes.map((route) => ({
      route,
      pattern: this._normalize ? normalizeRoute(route.route) : route.route,
    }));

    const merged = opts?.merge ? mergeCatchAllRoutes(normalized) : normalized;
    this._routes = merged.map((entry) => entry.route);

    this._router = createRouter<T>();
    for (const { route, pattern } of merged) {
      addRoute(this._router, route.method, baseURL + pattern, route.data);
    }
    if (opts?.headFromGet) {
      addHeadFallback(this._router, merged, baseURL);
    }

    this._matchAllRouter = createRouter<T>();
    for (const { route, pattern } of merged) {
      addRoute(this._matchAllRouter, route.method, baseURL + pattern, route.data);
    }
    if (opts?.headFromGet) {
      addHeadFallback(this._matchAllRouter, merged, baseURL);
    }
  }

  hasRoutes() {
    return this._routes!.length > 0;
  }

  compileToString(opts?: CompileRouterToStringOptions<T>) {
    if (this._compiled) {
      return this._compiled;
    }
    const router = opts?.matchAll ? this._matchAllRouter! : this._router!;
    this._compiled = compileRouterToString(router, opts);
    return this._compiled;
  }

  match(method: string, path: string): undefined | T {
    return findRoute(this._router!, method, this._lookupPath(path))?.data;
  }

  matchAll(method: string, path: string): T[] {
    // Returns from less specific to more specific matches
    return findAllRoutes(this._matchAllRouter!, method, this._lookupPath(path)).map(
      (route) => route.data
    );
  }

  _lookupPath(path: string) {
    // rou3 percent-encodes the literal text of registered patterns, so a pattern
    // used as a lookup path needs the same encoding as a request pathname.
    return this._normalize ? path : encodePattern(path);
  }
}

/**
 * Merges the method-agnostic catch-all (`/**`) entries of the base URL into one entry with
 * an array `data`, mirroring the merge previously applied to the trie only. The returned
 * list keeps the registration order and shares every other entry by reference.
 */
function mergeCatchAllRoutes<T>(
  entries: { route: Route<T>; pattern: string }[]
): { route: Route<T>; pattern: string }[] {
  const catchAllPattern = "/**";
  const indexes = entries
    .map((entry, i) => (entry.route.method === "" && entry.pattern === catchAllPattern ? i : -1))
    .filter((i) => i !== -1);
  if (indexes.length < 2) {
    return entries;
  }
  const mergedData = indexes.map((i) => entries[i]!.route.data) as unknown as T;
  const first = entries[indexes[0]!]!;
  const mergedEntry = { ...first, route: { ...first.route, data: mergedData } };
  const skip = new Set(indexes.slice(1));
  const mergedEntries: { route: Route<T>; pattern: string }[] = [];
  for (let i = 0; i < entries.length; i++) {
    if (skip.has(i)) {
      continue;
    }
    mergedEntries.push(i === indexes[0] ? mergedEntry : entries[i]!);
  }
  return mergedEntries;
}

/**
 * Registers `HEAD` copies of `GET` routes into the trie only — the routes list keeps the
 * raw `GET` entries. A pattern with an explicit `HEAD` route is skipped entirely, and so is
 * a pattern whose first `GET` route opts out with `head: false`. Every other `GET` route of
 * the pattern gets a copy sharing its `data`, so `matchAll` runs each handler once while a
 * single-result `match` keeps serving the first `GET` route.
 */
function addHeadFallback<T>(
  router: RouterContext<T>,
  entries: { route: Route<T>; pattern: string }[],
  baseURL: string
) {
  const explicitHead = new Set(
    entries
      .filter((entry) => (entry.route.method || "").toUpperCase() === "HEAD")
      .map((entry) => entry.pattern)
  );
  const skipped = new Set<string>();
  for (const { route, pattern } of entries) {
    const method = (route.method || "").toUpperCase();
    if (method !== "GET" || explicitHead.has(pattern) || skipped.has(pattern)) {
      continue;
    }
    if (route.head !== false) {
      addRoute(router, "HEAD", baseURL + pattern, route.data);
    } else {
      skipped.add(pattern);
    }
  }
}

function encodePattern(pattern: string) {
  // Mirrors rou3's literal encoding, leaving its `?`, `{` and `}` syntax as is.
  // eslint-disable-next-line no-control-regex
  return pattern.replace(/[\0- "#<>^`\x7F-\uFFFC]+/g, (run) =>
    encodeURIComponent(run.replace(/[\uD800-\uDFFF]/gu, "\uFFFD"))
  );
}
