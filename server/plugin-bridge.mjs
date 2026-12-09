import fs from "node:fs";
import moduleApi, { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getThreadContextWindow, resolveDefaultStateDbPath } from "./context-store.mjs";

export const PLUGIN_URL_PREFIX = "/__t3_plugins";
export const PLUGIN_VERSION = "1.0.0";

const BRIDGE_GUARD_SYMBOL = Symbol.for("t3code.contextPluginBridgeInstalled.v1");
const SERVER_WRAPPED_SYMBOL = Symbol.for("t3code.contextPluginServerWrapped.v1");

const MIME_TYPES = new Map([
  [".js", "text/javascript; charset=utf-8"],
  [".mjs", "text/javascript; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".svg", "image/svg+xml"],
  [".html", "text/html; charset=utf-8"],
  [".map", "application/json; charset=utf-8"],
]);

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    ...CORS_HEADERS,
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

function sendText(res, statusCode, message) {
  res.writeHead(statusCode, {
    ...CORS_HEADERS,
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(message);
}

/**
 * Create a standalone HTTP request handler for `/__t3_plugins/*` routes.
 * Returns `true` if the request was handled (or rejected under the prefix),
 * or `false` if the request belongs to T3 Code and should pass through untouched.
 *
 * @param {{ pluginRoot?: string, dbPath?: string }} [options]
 */
export function createPluginRequestHandler(options = {}) {
  const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const pluginRoot = path.resolve(options.pluginRoot || defaultRoot);
  const staticRoot = path.resolve(pluginRoot, "plugin");
  const staticRootWithSep = staticRoot.endsWith(path.sep)
    ? staticRoot
    : `${staticRoot}${path.sep}`;

  return function handlePluginRequest(req, res) {
    const rawUrl = req.url || "/";
    if (
      rawUrl !== PLUGIN_URL_PREFIX &&
      !rawUrl.startsWith(`${PLUGIN_URL_PREFIX}/`) &&
      !rawUrl.startsWith(`${PLUGIN_URL_PREFIX}?`)
    ) {
      return false;
    }

    try {
      // Reject raw traversal attempts before URL dot-segment normalization
      const rawPathOnly = rawUrl.split("?")[0];
      if (/(?:^|\/)\.\.(?:\/|$)|%2e%2e|%5c|\\/i.test(rawPathOnly)) {
        sendText(res, 403, "Forbidden path");
        return true;
      }

      const parsed = new URL(rawUrl, "http://127.0.0.1");
      const pathname = parsed.pathname;
      if (pathname !== PLUGIN_URL_PREFIX && !pathname.startsWith(`${PLUGIN_URL_PREFIX}/`)) {
        sendText(res, 403, "Forbidden path");
        return true;
      }
      const method = (req.method || "GET").toUpperCase();

      if (method === "OPTIONS") {
        res.writeHead(204, CORS_HEADERS);
        res.end();
        return true;
      }

      if (method !== "GET" && method !== "HEAD") {
        sendText(res, 405, "Method Not Allowed");
        return true;
      }

      if (pathname === `${PLUGIN_URL_PREFIX}/api/health`) {
        const dbPath = options.dbPath || resolveDefaultStateDbPath();
        sendJson(res, 200, {
          ok: true,
          plugin: "context-window",
          version: PLUGIN_VERSION,
          dbAvailable: fs.existsSync(dbPath),
        });
        return true;
      }

      if (pathname === `${PLUGIN_URL_PREFIX}/api/context-window`) {
        const threadId = parsed.searchParams.get("threadId") || "";
        if (!threadId.trim()) {
          sendJson(res, 400, { ok: false, error: "missing_thread_id" });
          return true;
        }
        const snapshot = getThreadContextWindow(threadId, { dbPath: options.dbPath });
        const status = snapshot.ok ? 200 : snapshot.error === "invalid_thread_id" ? 400 : 503;
        sendJson(res, status, snapshot);
        return true;
      }

      // Static plugin assets under /__t3_plugins/<relPath>
      const rawSubpath = pathname.slice(PLUGIN_URL_PREFIX.length).replace(/^\/+/, "");
      let decodedSubpath;
      try {
        decodedSubpath = decodeURIComponent(rawSubpath);
      } catch {
        sendText(res, 400, "Malformed URL encoding");
        return true;
      }

      if (
        !decodedSubpath ||
        decodedSubpath.includes("\0") ||
        decodedSubpath.includes("\\") ||
        decodedSubpath.split("/").some((seg) => seg === ".." || seg === ".") ||
        /^[a-zA-Z]:/.test(decodedSubpath)
      ) {
        sendText(res, 403, "Forbidden path");
        return true;
      }

      const targetPath = path.resolve(staticRoot, decodedSubpath);
      if (targetPath !== staticRoot && !targetPath.startsWith(staticRootWithSep)) {
        sendText(res, 403, "Forbidden path");
        return true;
      }

      let stat;
      try {
        stat = fs.statSync(targetPath);
      } catch {
        sendText(res, 404, "Plugin asset not found");
        return true;
      }

      if (!stat.isFile()) {
        sendText(res, 403, "Forbidden");
        return true;
      }

      const ext = path.extname(targetPath).toLowerCase();
      const contentType = MIME_TYPES.get(ext) || "application/octet-stream";
      const content = method === "HEAD" ? null : fs.readFileSync(targetPath);

      res.writeHead(200, {
        ...CORS_HEADERS,
        "Content-Type": contentType,
        "Content-Length": stat.size,
        "Cache-Control": "no-cache",
        "X-Content-Type-Options": "nosniff",
      });
      if (method === "HEAD") {
        res.end();
      } else {
        res.end(content);
      }
      return true;
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 500, {
          ok: false,
          error: "plugin_internal_error",
          message: err instanceof Error ? err.message : String(err),
        });
      }
      return true;
    }
  };
}

/**
 * Wrap an http.Server instance so `/__t3_plugins/*` requests are intercepted
 * before any T3 Code request listener (even listeners attached later via `.on('request')`
 * or `.prependListener('request')`), while keeping WebSocket `upgrade` and all
 * other routes 100% untouched.
 *
 * @param {import('node:http').Server} server
 * @param {(req: any, res: any) => boolean} handler
 */
export function attachPluginInterceptorToServer(server, handler) {
  if (!server || typeof server.emit !== "function") return server;
  if (server[SERVER_WRAPPED_SYMBOL]) return server;

  const originalEmit = server.emit;
  server.emit = function patchedEmit(eventName, ...args) {
    if (eventName === "request" && args.length >= 2) {
      const [req, res] = args;
      try {
        if (handler(req, res)) {
          return true;
        }
      } catch {
        // Fail open so T3 Code never crashes on a plugin issue
      }
    }
    return originalEmit.apply(this, [eventName, ...args]);
  };
  server[SERVER_WRAPPED_SYMBOL] = true;
  return server;
}

/**
 * Install the T3 Code HTTP server hook by wrapping `node:http.createServer`
 * and synchronizing Node's ESM builtin namespace (`module.syncBuiltinESMExports()`).
 * Idempotent and safe to call multiple times.
 *
 * @param {{ pluginRoot?: string, dbPath?: string }} [options]
 */
export function installT3PluginBridge(options = {}) {
  const existing = globalThis[BRIDGE_GUARD_SYMBOL];
  if (existing) {
    existing.handler = createPluginRequestHandler(options);
    return existing;
  }

  const req = createRequire(import.meta.url);
  const httpMod = req("node:http");
  const originalCreateServer = httpMod.createServer;

  const state = {
    version: PLUGIN_VERSION,
    handler: createPluginRequestHandler(options),
    uninstall() {
      httpMod.createServer = originalCreateServer;
      if (typeof moduleApi.syncBuiltinESMExports === "function") {
        moduleApi.syncBuiltinESMExports();
      }
      delete globalThis[BRIDGE_GUARD_SYMBOL];
    },
  };

  httpMod.createServer = function patchedCreateServer(...args) {
    const server = originalCreateServer.apply(this, args);
    return attachPluginInterceptorToServer(server, (r, s) => state.handler(r, s));
  };

  if (typeof moduleApi.syncBuiltinESMExports === "function") {
    moduleApi.syncBuiltinESMExports();
  }

  globalThis[BRIDGE_GUARD_SYMBOL] = state;
  return state;
}
