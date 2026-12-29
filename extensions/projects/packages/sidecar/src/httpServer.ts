/* oxlint-disable effecttsgo/node-builtin-import -- standalone non-Effect localhost HTTP/WS server */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";

import {
  validateCreateChannelRequest,
  validatePostMessageBody,
  validateRespondDecisionRequest,
  validateSetThreadViewingRequest,
  validateThreadActionRequest,
  validateUpdateChannelRequest,
  type SidecarWsEvent,
  type ThreadRole,
} from "@t3-projects/contracts";
import { WebSocketServer, type WebSocket } from "ws";

import { HttpError } from "./httpError.ts";
import type { ProjectRuntime } from "./projectRuntime.ts";

const MAX_BODY_BYTES = 1_048_576;

const MIME_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".txt": "text/plain; charset=utf-8",
};

const PLACEHOLDER_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>T3 Code Projects</title>
  <style>
    :root { color-scheme: dark; }
    body { margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; background: #000; color: #e4e4e7; display: grid; place-items: center; min-height: 100vh; }
    main { max-width: 28rem; padding: 1.5rem; border: 1px solid rgba(255,255,255,0.08); border-radius: 10px; background: #09090b; }
    h1 { margin: 0 0 0.5rem; font-size: 1rem; font-weight: 600; }
    p { margin: 0; font-size: 0.875rem; color: #a1a1aa; line-height: 1.5; }
    code { color: #e4e4e7; }
  </style>
</head>
<body>
  <main>
    <h1>T3 Code Projects Sidecar Running</h1>
    <p>Web frontend build is not yet present at <code>extensions/projects/packages/web/dist</code>. Sidecar API is ready at <code>/api/health</code>.</p>
  </main>
</body>
</html>
`;

export interface SidecarHttpServer {
  readonly server: NodeHttp.Server;
  readonly wss: WebSocketServer;
  readonly getPort: () => number;
  readonly start: () => Promise<number>;
  readonly stop: () => Promise<void>;
}

function isAllowedHost(hostHeader: string | undefined, boundPort: number): boolean {
  if (!hostHeader) return false;
  const normalized = hostHeader.trim().toLowerCase();
  const allowed = new Set([
    `127.0.0.1:${boundPort}`,
    `localhost:${boundPort}`,
    `[::1]:${boundPort}`,
    ...(boundPort === 80 ? ["127.0.0.1", "localhost", "[::1]"] : []),
  ]);
  return allowed.has(normalized);
}

function isAllowedOrigin(
  originHeader: string | undefined,
  boundPort: number,
  requirePresent = false,
): boolean {
  if (!originHeader || originHeader.trim().length === 0) {
    return !requirePresent;
  }
  const normalized = originHeader.trim().toLowerCase();
  const allowed = new Set([
    `http://127.0.0.1:${boundPort}`,
    `http://localhost:${boundPort}`,
    `http://[::1]:${boundPort}`,
    ...(boundPort === 80 ? ["http://127.0.0.1", "http://localhost", "http://[::1]"] : []),
  ]);
  return allowed.has(normalized);
}

function isAllowedFetchSite(header: string | string[] | undefined): boolean {
  if (header === undefined) return true;
  const value = (Array.isArray(header) ? header[0] : header)?.trim().toLowerCase();
  return value === "same-origin" || value === "none";
}

function isJsonContentType(contentTypeHeader: string | undefined): boolean {
  if (!contentTypeHeader) return false;
  const mediaType = contentTypeHeader.split(";", 1)[0]?.trim().toLowerCase();
  return mediaType === "application/json";
}

function hasUiHeader(header: string | string[] | undefined): boolean {
  const value = Array.isArray(header) ? header[0] : header;
  return value?.trim() === "1";
}

function timingSafeEquals(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return NodeCrypto.timingSafeEqual(a, b);
}

function verifyBearerSecret(authHeader: string | undefined, expectedSecret: string): boolean {
  if (!authHeader || !authHeader.startsWith("Bearer ")) return false;
  const provided = authHeader.slice("Bearer ".length).trim();
  return timingSafeEquals(provided, expectedSecret);
}

function parseRequestUrl(rawUrl: string | undefined, host: string, port: number): URL | null {
  try {
    return new URL(rawUrl ?? "/", `http://${host}:${port}`);
  } catch {
    return null;
  }
}

function sendJson(res: NodeHttp.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  });
  res.end(body);
}

async function readJsonBody(req: NodeHttp.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new Error("Request body exceeds maximum allowed size.");
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  return JSON.parse(raw) as unknown;
}

const STATIC_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "content-security-policy":
    "frame-ancestors 'self' http://localhost:* http://127.0.0.1:* t3code: t3code-dev:; object-src 'none'; base-uri 'self'",
};

function serveStaticFile(webDistDir: string, pathname: string, res: NodeHttp.ServerResponse): void {
  const indexHtml = NodePath.join(webDistDir, "index.html");
  if (!NodeFS.existsSync(indexHtml)) {
    res.writeHead(200, {
      ...STATIC_SECURITY_HEADERS,
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
    });
    res.end(PLACEHOLDER_HTML);
    return;
  }

  const normalized = pathname === "/" ? "/index.html" : pathname;
  const resolvedRoot = NodePath.resolve(webDistDir);
  const candidate = NodePath.resolve(resolvedRoot, `.${normalized}`);

  if (
    candidate.startsWith(`${resolvedRoot}${NodePath.sep}`) &&
    NodeFS.existsSync(candidate) &&
    NodeFS.statSync(candidate).isFile()
  ) {
    const ext = NodePath.extname(candidate).toLowerCase();
    res.writeHead(200, {
      ...(ext === ".html"
        ? STATIC_SECURITY_HEADERS
        : { "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" }),
      "content-type": MIME_TYPES[ext] ?? "application/octet-stream",
      "cache-control": ext === ".html" ? "no-store" : "public, max-age=31536000, immutable",
    });
    NodeFS.createReadStream(candidate).pipe(res);
    return;
  }

  res.writeHead(200, {
    ...STATIC_SECURITY_HEADERS,
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
  });
  NodeFS.createReadStream(indexHtml).pipe(res);
}

export function createSidecarHttpServer(runtime: ProjectRuntime): SidecarHttpServer {
  let boundPort = runtime.config.port;
  const wss = new WebSocketServer({ noServer: true });
  const clients = new Set<WebSocket>();

  const broadcast = (event: SidecarWsEvent) => {
    const payload = JSON.stringify(event);
    for (const client of clients) {
      if (client.readyState === client.OPEN) {
        client.send(payload);
      }
    }
  };

  const unsubscribeEvents = runtime.subscribeEvents(broadcast);

  wss.on("connection", (ws) => {
    clients.add(ws);
    ws.on("close", () => {
      clients.delete(ws);
    });
  });

  const handleRequest = async (req: NodeHttp.IncomingMessage, res: NodeHttp.ServerResponse) => {
    const method = req.method ?? "GET";
    if (!isAllowedHost(req.headers.host, boundPort)) {
      sendJson(res, 403, { error: "Forbidden host." });
      return;
    }

    const url = parseRequestUrl(req.url, runtime.config.host, boundPort);
    if (!url) {
      sendJson(res, 400, { error: "Malformed request URL." });
      return;
    }
    const pathname = url.pathname;

    try {
      // ── Internal MCP Routes (Bearer-gated) ──────────────────────────
      if (pathname.startsWith("/internal/mcp/")) {
        if (!verifyBearerSecret(req.headers.authorization, runtime.config.internalSecret)) {
          sendJson(res, 401, { ok: false, error: "Unauthorized internal MCP request." });
          return;
        }
        const roleHeader = req.headers["x-hearthbot-role"];
        const role: ThreadRole =
          roleHeader === "coordinator" || url.searchParams.get("role") === "coordinator"
            ? "coordinator"
            : "worker";

        if (method === "GET" && pathname === "/internal/mcp/tools") {
          sendJson(res, 200, { ok: true, tools: runtime.mcp.listTools(role) });
          return;
        }

        if (method === "POST" && pathname === "/internal/mcp/call") {
          const body = (await readJsonBody(req)) as Record<string, unknown>;
          const toolName = typeof body.name === "string" ? body.name : "";
          const t3ThreadId =
            typeof req.headers["x-t3-thread-id"] === "string" ? req.headers["x-t3-thread-id"] : "";
          const callResult = await runtime.mcp.callTool(
            { t3ThreadId, role },
            toolName,
            body.arguments,
          );
          sendJson(res, callResult.ok ? 200 : 400, callResult);
          return;
        }

        sendJson(res, 404, { ok: false, error: "Internal MCP route not found." });
        return;
      }

      // ── Hardening on Localhost UI REST API ──────────────────────────
      if (pathname.startsWith("/api/")) {
        if (
          !isAllowedOrigin(req.headers.origin, boundPort, false) ||
          !isAllowedFetchSite(req.headers["sec-fetch-site"])
        ) {
          sendJson(res, 403, { error: "Forbidden cross-origin API request." });
          return;
        }
        if (
          runtime.config.uiToken !== null &&
          !verifyBearerSecret(req.headers.authorization, runtime.config.uiToken)
        ) {
          sendJson(res, 401, { error: "Unauthorized API request." });
          return;
        }
        if (method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE") {
          if (!hasUiHeader(req.headers["x-t3-projects-ui"])) {
            sendJson(res, 403, { error: "Missing required x-t3-projects-ui: 1 header." });
            return;
          }
          if (!isJsonContentType(req.headers["content-type"])) {
            sendJson(res, 415, { error: "Content-Type must be application/json." });
            return;
          }
        }
      }

      // ── Public Localhost UI REST API ────────────────────────────────
      if (pathname === "/api/health" && method === "GET") {
        sendJson(res, 200, runtime.getHealthStatus(boundPort));
        return;
      }

      if (pathname === "/api/t3/meta" && method === "GET") {
        sendJson(res, 200, runtime.getT3Meta());
        return;
      }

      if (pathname === "/api/channels" && method === "GET") {
        const includeArchivedParam = url.searchParams.get("includeArchived");
        const includeArchived = includeArchivedParam === "1" || includeArchivedParam === "true";
        sendJson(res, 200, { channels: runtime.listChannels({ includeArchived }) });
        return;
      }

      if (pathname === "/api/channels" && method === "POST") {
        const body = await readJsonBody(req);
        const parsed = validateCreateChannelRequest(body);
        if (!parsed.ok) {
          sendJson(res, 400, { error: parsed.error });
          return;
        }
        const created = await runtime.createChannel(parsed.value);
        sendJson(res, 201, created);
        return;
      }

      const channelPatchMatch = /^\/api\/channels\/([^/]+)$/.exec(pathname);
      if (channelPatchMatch && method === "PATCH") {
        const channelId = decodeURIComponent(channelPatchMatch[1]!);
        const body = await readJsonBody(req);
        const parsed = validateUpdateChannelRequest(body);
        if (!parsed.ok) {
          sendJson(res, 400, { error: parsed.error });
          return;
        }
        const updated = await runtime.updateChannel(channelId, parsed.value);
        sendJson(res, 200, updated);
        return;
      }

      const channelPauseMatch = /^\/api\/channels\/([^/]+)\/pause$/.exec(pathname);
      if (channelPauseMatch && method === "POST") {
        const channelId = decodeURIComponent(channelPauseMatch[1]!);
        const result = await runtime.pauseChannel(channelId);
        sendJson(res, 200, result);
        return;
      }

      const channelResumeMatch = /^\/api\/channels\/([^/]+)\/resume$/.exec(pathname);
      if (channelResumeMatch && method === "POST") {
        const channelId = decodeURIComponent(channelResumeMatch[1]!);
        const result = await runtime.resumeChannel(channelId);
        sendJson(res, 200, result);
        return;
      }

      const restartCoordMatch = /^\/api\/channels\/([^/]+)\/restart-coordinator$/.exec(pathname);
      if (restartCoordMatch && method === "POST") {
        const channelId = decodeURIComponent(restartCoordMatch[1]!);
        const result = await runtime.restartCoordinator(channelId);
        sendJson(res, 200, result);
        return;
      }

      const channelArchiveMatch = /^\/api\/channels\/([^/]+)\/archive$/.exec(pathname);
      if (channelArchiveMatch && method === "POST") {
        const channelId = decodeURIComponent(channelArchiveMatch[1]!);
        const result = await runtime.archiveChannel(channelId);
        sendJson(res, 200, result);
        return;
      }

      const channelUnarchiveMatch = /^\/api\/channels\/([^/]+)\/unarchive$/.exec(pathname);
      if (channelUnarchiveMatch && method === "POST") {
        const channelId = decodeURIComponent(channelUnarchiveMatch[1]!);
        const result = await runtime.unarchiveChannel(channelId);
        sendJson(res, 200, result);
        return;
      }

      const channelUsageMatch = /^\/api\/channels\/([^/]+)\/usage$/.exec(pathname);
      if (channelUsageMatch && method === "GET") {
        const channelId = decodeURIComponent(channelUsageMatch[1]!);
        const usage = await runtime.getChannelUsage(channelId);
        sendJson(res, 200, usage);
        return;
      }

      const outputContentMatch = /^\/api\/messages\/([^/]+)\/outputs\/([^/]+)\/content$/.exec(
        pathname,
      );
      if (outputContentMatch && method === "GET") {
        // P0-5: Even GET file preview MUST require x-t3-projects-ui: 1 header.
        if (!hasUiHeader(req.headers["x-t3-projects-ui"])) {
          sendJson(res, 403, { error: "Missing required x-t3-projects-ui: 1 header." });
          return;
        }
        const messageId = decodeURIComponent(outputContentMatch[1]!);
        const rawIndex = decodeURIComponent(outputContentMatch[2]!);
        if (!/^\d+$/.test(rawIndex)) {
          sendJson(res, 400, { error: "Output index must be a non-negative integer." });
          return;
        }
        const content = runtime.getOutputFileContent(messageId, Number.parseInt(rawIndex, 10));
        sendJson(res, 200, content);
        return;
      }

      const channelStateMatch = /^\/api\/channels\/([^/]+)\/state$/.exec(pathname);
      if (channelStateMatch && method === "GET") {
        const channelId = decodeURIComponent(channelStateMatch[1]!);
        const state = runtime.getChannelState(channelId);
        if (!state) {
          sendJson(res, 404, { error: `Channel ${channelId} not found.` });
          return;
        }
        sendJson(res, 200, state);
        return;
      }

      const channelMsgMatch = /^\/api\/channels\/([^/]+)\/messages$/.exec(pathname);
      if (channelMsgMatch && method === "POST") {
        const channelId = decodeURIComponent(channelMsgMatch[1]!);
        const body = await readJsonBody(req);
        const parsed = validatePostMessageBody(body);
        if (!parsed.ok) {
          sendJson(res, 400, { error: parsed.error });
          return;
        }
        const result = await runtime.postChannelMessage(channelId, parsed.value.content);
        sendJson(res, 201, result);
        return;
      }

      const flushMatch = /^\/api\/channels\/([^/]+)\/flush-held$/.exec(pathname);
      if (flushMatch && method === "POST") {
        const channelId = decodeURIComponent(flushMatch[1]!);
        const wakeId = await runtime.wakeEngine.handleFlushHeld(channelId);
        sendJson(res, 200, { ok: true, wakeId });
        return;
      }

      const retryCoordMatch = /^\/api\/channels\/([^/]+)\/retry-coordinator$/.exec(pathname);
      if (retryCoordMatch && method === "POST") {
        const channelId = decodeURIComponent(retryCoordMatch[1]!);
        const wakeId = await runtime.wakeEngine.handleRetryCoordinator(channelId);
        sendJson(res, 200, { ok: true, wakeId });
        return;
      }

      const returnMatch = /^\/api\/channels\/([^/]+)\/presence\/return$/.exec(pathname);
      if (returnMatch && method === "POST") {
        const channelId = decodeURIComponent(returnMatch[1]!);
        const result = await runtime.wakeEngine.handlePresenceReturn(channelId);
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      const threadMsgMatch = /^\/api\/channels\/([^/]+)\/threads\/([^/]+)\/messages$/.exec(
        pathname,
      );
      if (threadMsgMatch && method === "POST") {
        const channelId = decodeURIComponent(threadMsgMatch[1]!);
        const threadId = decodeURIComponent(threadMsgMatch[2]!);
        const body = await readJsonBody(req);
        const parsed = validatePostMessageBody(body);
        if (!parsed.ok) {
          sendJson(res, 400, { error: parsed.error });
          return;
        }
        const result = await runtime.postThreadMessage(channelId, threadId, parsed.value.content);
        sendJson(res, 201, result);
        return;
      }

      const threadViewMatch = /^\/api\/channels\/([^/]+)\/threads\/([^/]+)\/viewing$/.exec(
        pathname,
      );
      if (threadViewMatch && method === "POST") {
        const threadId = decodeURIComponent(threadViewMatch[2]!);
        const body = await readJsonBody(req);
        const parsed = validateSetThreadViewingRequest(body);
        if (!parsed.ok) {
          sendJson(res, 400, { error: parsed.error });
          return;
        }
        runtime.relay.setThreadViewing(threadId, parsed.value.viewing);
        sendJson(res, 200, { ok: true });
        return;
      }

      const threadActionMatch = /^\/api\/channels\/([^/]+)\/threads\/([^/]+)\/actions$/.exec(
        pathname,
      );
      if (threadActionMatch && method === "POST") {
        const channelId = decodeURIComponent(threadActionMatch[1]!);
        const threadId = decodeURIComponent(threadActionMatch[2]!);
        const body = await readJsonBody(req);
        const parsed = validateThreadActionRequest(body);
        if (!parsed.ok) {
          sendJson(res, 400, { error: parsed.error });
          return;
        }
        const thread = await runtime.performThreadAction(channelId, threadId, parsed.value.action);
        sendJson(res, 200, { ok: true, thread });
        return;
      }

      const decisionMatch = /^\/api\/decisions\/([^/]+)\/respond$/.exec(pathname);
      if (decisionMatch && method === "POST") {
        const decisionId = decodeURIComponent(decisionMatch[1]!);
        const body = await readJsonBody(req);
        const parsed = validateRespondDecisionRequest(body);
        if (!parsed.ok) {
          sendJson(res, 400, { error: parsed.error });
          return;
        }
        const decision = await runtime.respondDecision(decisionId, parsed.value);
        sendJson(res, 200, { decision });
        return;
      }

      if (pathname.startsWith("/api/")) {
        sendJson(res, 404, { error: `API route not found: ${method} ${pathname}` });
        return;
      }

      // ── Same-Origin Static Frontend ─────────────────────────────────
      if (method === "GET" || method === "HEAD") {
        serveStaticFile(runtime.config.webDistDir, pathname, res);
        return;
      }

      sendJson(res, 405, { error: "Method not allowed." });
    } catch (error) {
      if (error instanceof HttpError) {
        sendJson(res, error.status, { error: error.message });
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      const status = message.includes("not found") ? 404 : 400;
      sendJson(res, status, { error: message });
    }
  };

  const server = NodeHttp.createServer((req, res) => {
    void handleRequest(req, res);
  });

  server.on("upgrade", (req, socket, head) => {
    const url = parseRequestUrl(req.url, runtime.config.host, boundPort);
    if (!url) {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    // Require exact localhost Origin on WS upgrades (reject missing Origin to stop anonymous local WS clients).
    if (
      url.pathname !== "/api/ws" ||
      !isAllowedHost(req.headers.host, boundPort) ||
      !isAllowedOrigin(req.headers.origin, boundPort, true) ||
      !isAllowedFetchSite(req.headers["sec-fetch-site"])
    ) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    if (runtime.config.uiToken !== null) {
      const providedToken = url.searchParams.get("token") ?? "";
      if (!timingSafeEquals(providedToken, runtime.config.uiToken)) {
        socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });

  return {
    server,
    wss,
    getPort: () => boundPort,
    start: () =>
      new Promise<number>((resolve, reject) => {
        server.once("error", reject);
        server.listen(runtime.config.port, runtime.config.host, () => {
          server.off("error", reject);
          const addr = server.address();
          boundPort = typeof addr === "object" && addr ? addr.port : runtime.config.port;
          resolve(boundPort);
        });
      }),
    stop: async () => {
      unsubscribeEvents();
      for (const client of clients) {
        try {
          client.close(1001, "sidecar shutdown");
        } catch {
          // Ignore close errors.
        }
      }
      clients.clear();
      await new Promise<void>((resolve) => {
        wss.close(() => {
          server.close(() => resolve());
        });
      });
    },
  };
}
