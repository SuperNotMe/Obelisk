/* oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch -- standalone node:test integration suite with mock T3 WS RPC server */
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import WebSocket, { WebSocketServer } from "ws";

import {
  buildT3TokenMintArgs,
  resolveSidecarConfig,
  resolveT3StateCandidates,
} from "../src/config.ts";
import { startSidecar } from "../src/index.ts";
import { T3WsRpcClient } from "../src/t3Client.ts";

interface MockT3Server {
  readonly origin: string;
  readonly receivedFrames: readonly Record<string, unknown>[];
  readonly dispatchedCommands: readonly Record<string, unknown>[];
  readonly launchThreadCalls: readonly Record<string, unknown>[];
  readonly settingsPatches: readonly Record<string, unknown>[];
  readonly authHeaders: readonly string[];
  readonly requestPaths: readonly string[];
  readonly ackRequestIds: readonly (string | number)[];
  readonly waitForFirstAck: Promise<void>;
  readonly pushThreadEvent: (t3ThreadId: string, event: Record<string, unknown>) => void;
  readonly pushThreadSnapshot: (t3ThreadId: string, projection: Record<string, unknown>) => void;
  readonly close: () => Promise<void>;
}

async function startMockT3Server(): Promise<MockT3Server> {
  const receivedFrames: Record<string, unknown>[] = [];
  const dispatchedCommands: Record<string, unknown>[] = [];
  const launchThreadCalls: Record<string, unknown>[] = [];
  const settingsPatches: Record<string, unknown>[] = [];
  const authHeaders: string[] = [];
  const requestPaths: string[] = [];
  const ackRequestIds: (string | number)[] = [];
  let resolveFirstAck: (() => void) | null = null;
  const waitForFirstAck = new Promise<void>((resolve) => {
    resolveFirstAck = resolve;
  });
  const threadStreams = new Map<
    string,
    { readonly ws: WebSocket; readonly requestId: string | number }
  >();

  const httpServer = NodeHttp.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  const wss = new WebSocketServer({ server: httpServer });

  wss.on("connection", (ws, req) => {
    authHeaders.push(String(req.headers.authorization ?? ""));
    requestPaths.push(String(req.url ?? ""));

    ws.on("message", (raw) => {
      const frame = JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8")) as Record<
        string,
        unknown
      >;
      receivedFrames.push(frame);

      if (frame._tag === "Ping") {
        ws.send(JSON.stringify({ _tag: "Pong" }));
        return;
      }
      if (frame._tag === "Ack") {
        ackRequestIds.push(frame.requestId as string | number);
        resolveFirstAck?.();
        resolveFirstAck = null;
        return;
      }
      if (frame._tag !== "Request") return;

      const requestId = frame.id as string | number;
      const tag = String(frame.tag);
      const payload = (frame.payload ?? {}) as Record<string, unknown>;

      if (tag === "server.getConfig") {
        ws.send(
          JSON.stringify({
            _tag: "Exit",
            requestId,
            exit: {
              _tag: "Success",
              value: {
                providers: [
                  {
                    instanceId: "claude",
                    driver: "claude",
                    displayName: "Claude",
                    availability: "available",
                    models: [{ slug: "claude-sonnet", name: "Claude Sonnet" }],
                    supportedRuntimeModes: ["approval-required", "full-access"],
                  },
                ],
                settings: {},
              },
            },
          }),
        );
        return;
      }

      if (tag === "server.updateSettings") {
        settingsPatches.push(payload);
        ws.send(JSON.stringify({ _tag: "Exit", requestId, exit: { _tag: "Success", value: {} } }));
        return;
      }

      if (tag === "projects.mutate") {
        ws.send(
          JSON.stringify({
            _tag: "Exit",
            requestId,
            exit: {
              _tag: "Success",
              value: {
                id: payload.projectId,
                title: payload.title,
                workspaceRoot: payload.workspaceRoot,
              },
            },
          }),
        );
        return;
      }

      if (tag === "orchestration.dispatchCommand") {
        dispatchedCommands.push(payload);
        ws.send(
          JSON.stringify({
            _tag: "Exit",
            requestId,
            exit: { _tag: "Success", value: { ok: true } },
          }),
        );
        return;
      }

      if (tag === "orchestration.launchThread") {
        launchThreadCalls.push(payload);
        ws.send(
          JSON.stringify({
            _tag: "Exit",
            requestId,
            exit: { _tag: "Success", value: { threadId: payload.threadId, resumed: true } },
          }),
        );
        return;
      }

      if (tag === "orchestration.getThreadProjection") {
        ws.send(
          JSON.stringify({
            _tag: "Exit",
            requestId,
            exit: {
              _tag: "Success",
              value: {
                thread: { id: payload.threadId, projectId: "proj_repo", title: "Thread" },
                runs: [],
                runtimeRequests: [],
                turnItems: [],
              },
            },
          }),
        );
        return;
      }

      if (tag === "orchestration.subscribeShell") {
        ws.send(
          JSON.stringify([
            {
              _tag: "Chunk",
              requestId,
              values: [
                {
                  kind: "snapshot",
                  snapshot: {
                    projects: [{ id: "proj_repo", title: "Acme App", workspaceRoot: "/repo/acme" }],
                    threads: [],
                  },
                },
              ],
            },
          ]),
        );
        return;
      }

      if (tag === "orchestration.subscribeThread") {
        const threadId = String(payload.threadId);
        threadStreams.set(threadId, { ws, requestId });
        ws.send(
          JSON.stringify({
            _tag: "Chunk",
            requestId,
            values: [{ kind: "synchronized" }],
          }),
        );
      }
    });
  });

  await new Promise<void>((resolve) => {
    httpServer.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = httpServer.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  return {
    origin: `http://127.0.0.1:${port}`,
    receivedFrames,
    dispatchedCommands,
    launchThreadCalls,
    settingsPatches,
    authHeaders,
    requestPaths,
    ackRequestIds,
    waitForFirstAck,
    pushThreadEvent: (t3ThreadId, event) => {
      const sub = threadStreams.get(t3ThreadId);
      if (!sub) return;
      sub.ws.send(
        JSON.stringify({
          _tag: "Chunk",
          requestId: sub.requestId,
          values: [{ kind: "event", sequence: 1, event }],
        }),
      );
    },
    pushThreadSnapshot: (t3ThreadId, projection) => {
      const sub = threadStreams.get(t3ThreadId);
      if (!sub) return;
      sub.ws.send(
        JSON.stringify({
          _tag: "Chunk",
          requestId: sub.requestId,
          values: [{ kind: "snapshot", snapshotSequence: 1, projection }],
        }),
      );
    },
    close: async () => {
      await new Promise<void>((resolve) => {
        wss.close(() => {
          httpServer.close(() => resolve());
        });
      });
    },
  };
}

function sendRawHttpRequest(port: number, rawRequest: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = NodeNet.createConnection({ host: "127.0.0.1", port }, () => {
      socket.write(rawRequest);
    });
    let response = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      response += chunk;
    });
    socket.on("end", () => resolve(response));
    socket.on("error", reject);
  });
}

NodeTest.describe("T3 WS RPC + Sidecar HTTP/WS integration", () => {
  NodeTest.it("resolves T3CODE_HOME runtime state candidates and builds --scope mint args", () => {
    const candidates = resolveT3StateCandidates({ T3CODE_HOME: "/custom/t3-home" });
    NodeAssert.equal(candidates[0], "/custom/t3-home/userdata/server-runtime.json");
    NodeAssert.equal(candidates[1], "/custom/t3-home/dev/server-runtime.json");
    const mintArgs = buildT3TokenMintArgs("/custom/t3-home");
    NodeAssert.equal(mintArgs.includes("--scopes"), false);
    NodeAssert.equal(mintArgs.filter((arg) => arg === "--scope").length, 4);
    NodeAssert.equal(mintArgs.includes("providers:manage"), true);
  });

  NodeTest.it(
    "connects via Effect-RPC JSON wire protocol, uses launchThread for worktree workers, reconciles projection.runs, and enforces HTTP/WS security",
    async () => {
      const mockT3 = await startMockT3Server();
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-projects-int-"));
      let dynamicOrigin: string | null = null;
      const t3Client = new T3WsRpcClient({
        originResolver: () => dynamicOrigin,
        token: "test_bearer_token",
        pingIntervalMs: 60_000,
      });

      const baseConfig = resolveSidecarConfig(["--port=0", `--data-dir=${tmpDir}`], {
        T3_PROJECTS_DATA_DIR: tmpDir,
        T3_SERVER_ORIGIN: mockT3.origin,
        T3_SERVER_TOKEN: "test_bearer_token",
      });

      const sidecar = await startSidecar({
        config: baseConfig,
        t3Client,
        schedulerIntervalMs: 0,
      });

      const baseUrl = `http://127.0.0.1:${sidecar.port}`;
      const uiHeaders = {
        "content-type": "application/json",
        "x-t3-projects-ui": "1",
      };
      const wsEvents: Record<string, unknown>[] = [];
      let uiWs: WebSocket | null = null;

      try {
        // Dynamic origin discovery: connect fails while origin is null, then succeeds once discovered.
        await NodeAssert.rejects(() => t3Client.connect(), /not discovered/i);
        dynamicOrigin = mockT3.origin;
        await t3Client.connect();
        await sidecar.runtime.onT3Connected();
        await mockT3.waitForFirstAck;

        NodeAssert.equal(mockT3.authHeaders[0], "Bearer test_bearer_token");
        NodeAssert.equal(mockT3.requestPaths[0], "/ws?orchestrationProtocol=2");
        NodeAssert.ok(mockT3.ackRequestIds.length >= 1);

        // Verify placeholder HTML CSP omits invalid http://[::1]:* and includes object-src 'none'; base-uri 'self'.
        const htmlRes = await fetch(`${baseUrl}/`);
        NodeAssert.equal(htmlRes.status, 200);
        const csp = htmlRes.headers.get("content-security-policy") ?? "";
        NodeAssert.equal(csp.includes("[::1]"), false);
        NodeAssert.match(csp, /object-src 'none'/);
        NodeAssert.match(csp, /base-uri 'self'/);

        // P1 #5: Malformed URL does not crash server and returns 400.
        const malformedRes = await sendRawHttpRequest(
          sidecar.port,
          `GET http://[bad-url HTTP/1.1\r\nHost: 127.0.0.1:${sidecar.port}\r\nConnection: close\r\n\r\n`,
        );
        NodeAssert.match(malformedRes, /^HTTP\/1\.1 400 /);

        // P1 #7: POST without x-t3-projects-ui: 1 is rejected with 403.
        const missingHeaderRes = await fetch(`${baseUrl}/api/channels`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({}),
        });
        NodeAssert.equal(missingHeaderRes.status, 403);

        // P1 #7: WS upgrade without Origin is rejected with 403.
        await NodeAssert.rejects(
          () =>
            new Promise<void>((resolve, reject) => {
              const anonWs = new WebSocket(`ws://127.0.0.1:${sidecar.port}/api/ws`);
              anonWs.once("open", () => {
                anonWs.close();
                resolve();
              });
              anonWs.once("error", reject);
            }),
          /403/,
        );

        // WS upgrade WITH matching localhost Origin succeeds.
        uiWs = new WebSocket(`ws://127.0.0.1:${sidecar.port}/api/ws`, {
          headers: { origin: baseUrl },
        });
        await new Promise<void>((resolve, reject) => {
          uiWs!.once("open", () => resolve());
          uiWs!.once("error", reject);
        });
        const wsEventReady = new Promise<void>((resolve) => {
          uiWs!.on("message", (data) => {
            const parsed = JSON.parse(
              typeof data === "string" ? data : data.toString("utf8"),
            ) as Record<string, unknown>;
            wsEvents.push(parsed);
            if (parsed.type === "channel_updated") resolve();
          });
        });

        // Create channel -> verifies atomic setProjectMcpServer, thread.create, thread.tag.set.
        const createRes = await fetch(`${baseUrl}/api/channels`, {
          method: "POST",
          headers: uiHeaders,
          body: JSON.stringify({
            title: "Payments",
            targetT3ProjectId: "proj_repo",
            defaultModelSelection: { instanceId: "claude", model: "claude-sonnet" },
            defaultRuntimeMode: "full-access",
          }),
        });
        NodeAssert.equal(createRes.status, 201);
        const created = (await createRes.json()) as {
          readonly channel: { readonly id: string };
          readonly state: { readonly coordinator: { readonly t3ThreadId: string } };
        };
        await wsEventReady;
        NodeAssert.equal(
          wsEvents.some((e) => e.type === "channel_updated"),
          true,
        );

        // Send a user message through REST API.
        const msgRes = await fetch(`${baseUrl}/api/channels/${created.channel.id}/messages`, {
          method: "POST",
          headers: uiHeaders,
          body: JSON.stringify({ content: "Ship refund API" }),
        });
        NodeAssert.equal(msgRes.status, 201);
        const msgBody = (await msgRes.json()) as {
          readonly message: { readonly id: string };
          readonly wakeId: string | null;
        };
        NodeAssert.ok(msgBody.wakeId);

        // P0 #1: Coordinator starts a worktree Worker via Hearthbot -> MUST call orchestration.launchThread
        // with reuseExistingThread: true & workspaceStrategy: { type: "worktree" } (NOT defer_start!).
        const startWorkerRes = await fetch(`${baseUrl}/internal/mcp/call`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${sidecar.config.internalSecret}`,
            "x-hearthbot-role": "coordinator",
            "x-t3-thread-id": created.state.coordinator.t3ThreadId,
          },
          body: JSON.stringify({
            name: "start_thread",
            arguments: {
              title: "Refund endpoint",
              goal: "Implement POST /refunds",
              source_user_message_ids: [msgBody.message.id],
              workspace_mode: "worktree",
            },
          }),
        });
        NodeAssert.equal(startWorkerRes.status, 200);
        const startWorkerBody = (await startWorkerRes.json()) as {
          readonly ok: boolean;
          readonly result: { readonly threadId: string; readonly t3ThreadId: string };
        };
        NodeAssert.equal(startWorkerBody.ok, true);
        NodeAssert.equal(mockT3.launchThreadCalls.length, 1);
        const launchCall = mockT3.launchThreadCalls[0]!;
        NodeAssert.equal(launchCall.reuseExistingThread, true);
        NodeAssert.equal(launchCall.threadId, startWorkerBody.result.t3ThreadId);
        NodeAssert.deepEqual(launchCall.workspaceStrategy, { type: "worktree", baseRef: "HEAD" });
        const activeWorkerWake = sidecar.db.getActiveWakeByThread(startWorkerBody.result.threadId);
        NodeAssert.equal(
          (launchCall.initialMessage as { readonly messageId: string }).messageId,
          activeWorkerWake?.messageId,
        );

        // Verify NO message.dispatch used defer_start.
        NodeAssert.equal(
          mockT3.dispatchedCommands.some(
            (c) =>
              c.type === "message.dispatch" &&
              (c.dispatchMode as { readonly type?: string } | undefined)?.type === "defer_start",
          ),
          false,
        );

        // P0 #3 + P1 #9/#10: Reconnect reconciliation with realistic projection (no latestRunId/activeRunId on thread).
        // Also verifies non-waiting approval_request turn items are ignored, and failed latest run from projection.runs is reconciled.
        await sidecar.runtime.reconcileProjection(startWorkerBody.result.t3ThreadId, {
          thread: {
            id: startWorkerBody.result.t3ThreadId,
            projectId: "proj_repo",
            title: "Refund endpoint",
          },
          runs: [
            {
              id: "run_old",
              ordinal: 1,
              status: "completed",
              userMessageId: "old_msg",
            },
            {
              id: "run_latest",
              ordinal: 2,
              status: "failed",
              userMessageId: activeWorkerWake?.messageId ?? undefined,
              failure: { message: "Worktree script failed" },
            },
          ],
          runtimeRequests: [],
          turnItems: [
            {
              type: "approval_request",
              status: "completed",
              requestId: "req_ghost_completed",
              requestKind: "command",
              prompt: "Old completed approval",
            },
          ],
        });

        const reconciledWorker = sidecar.db.getThread(startWorkerBody.result.threadId);
        NodeAssert.equal(reconciledWorker?.status, "needs_you");
        NodeAssert.equal(reconciledWorker?.lastError, "Worktree script failed");
        // Ghost completed approval_request MUST NOT create a decision card!
        NodeAssert.equal(
          sidecar.db
            .listDecisionsForChannel(created.channel.id)
            .some((d) => d.runtimeRequestId === "req_ghost_completed"),
          false,
        );
      } finally {
        if (uiWs) uiWs.close();
        await sidecar.stop();
        await mockT3.close();
        NodeFS.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );
});
