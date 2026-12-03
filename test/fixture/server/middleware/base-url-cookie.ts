import { defineMiddleware } from "nitro/h3";

// Stages a session cookie on a path that has no route, so the baseURL 404
// redirect in the default error handler must carry `event.res.errHeaders`.
export default defineMiddleware((event) => {
  if (event.url.pathname === "/base-cookie-404") {
    event.res.errHeaders.append("set-cookie", "base_session=auth-token; Path=/");
  }
});
