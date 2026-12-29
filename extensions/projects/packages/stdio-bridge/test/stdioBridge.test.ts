/* oxlint-disable effecttsgo/node-builtin-import -- standalone node:test spawned-process test for stdio-bridge */
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";

const BRIDGE_ENTRY = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "..",
  "src",
  "index.ts",
);

interface RecordedCall {
  readonly method: string;
  readonly url: string;
  readonly auth: string;
  readonly threadId: string;
  readonly role: string;
  readonly body: unknown;
}

async function startMockSidecarInternal(secret: string): Promise<{
  readonly port: number;
  readonly calls: readonly RecordedCall[];
  readonly close: () => Promise<void>;
}> {
  const calls: RecordedCall[] = [];
  const server = NodeHttp.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? (JSON.parse(raw) as unknown) : null;
      const auth = String(req.headers.authorization ?? "");
      const threadId = String(req.headers["x-t3-thread-id"] ?? "");
      const role = String(req.headers["x-hearthbot-role"] ?? "");
      calls.push({
        method: req.method ?? "GET",
        url: req.url ?? "",
        auth,
        threadId,
        role,
        body,
      });

      if (auth !== `Bearer ${secret}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
        return;
      }

      if (req.url?.startsWith("/internal/mcp/tools")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            tools: [
              {
                name: "post_message",
                description: "Post a message",
                inputSchema: { type: "object", properties: { content: { type: "string" } } },
              },
            ],
          }),
        );
        return;
      }

      if (req.url === "/internal/mcp/call") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({ ok: true, result: { echoedThreadId: threadId, echoedRole: role } }),
        );
        return;
      }

      res.writeHead(404);
      res.end();
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    port,
    calls,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function createLineReader(
  child: NodeChildProcess.ChildProcessWithoutNullStreams,
): () => Promise<Record<string, unknown>> {
  const queue: Record<string, unknown>[] = [];
  const waiters: ((msg: Record<string, unknown>) => void)[] = [];
  let partial = "";

  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    const lines = chunk.split("\n");
    lines[0] = partial + lines[0];
    partial = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const waiter = waiters.shift();
      if (waiter) waiter(parsed);
      else queue.push(parsed);
    }
  });

  return () => {
    const existing = queue.shift();
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve) => waiters.push(resolve));
  };
}

NodeTest.describe("hearthbot stdio-bridge", () => {
  NodeTest.it(
    "handles initialize, ping, tools/list, and tools/call over ndjson with T3CODE_THREAD_ID",
    async () => {
      const secret = "bridge_test_secret";
      const mockSidecar = await startMockSidecarInternal(secret);
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-projects-bridge-"));
      const runtimeFile = NodePath.join(tmpDir, "runtime.json");
      NodeFS.writeFileSync(runtimeFile, JSON.stringify({ port: mockSidecar.port, secret }), "utf8");

      const child = NodeChildProcess.spawn(
        process.execPath,
        [BRIDGE_ENTRY, "--role=coordinator", `--runtime-file=${runtimeFile}`],
        {
          env: { ...process.env, T3CODE_THREAD_ID: "t3_thread_xyz" },
          stdio: ["pipe", "pipe", "pipe"],
        },
      );

      try {
        const nextMsg = createLineReader(child);

        // 1) server/discover returns -32601 so T3 StdioMcp falls back cleanly to initialize.
        child.stdin.write(
          `${JSON.stringify({ jsonrpc: "2.0", id: 0, method: "server/discover" })}\n`,
        );
        const discoverRes = await nextMsg();
        NodeAssert.equal((discoverRes.error as { readonly code: number }).code, -32601);

        // 2) initialize + notifications/initialized
        child.stdin.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: "2025-03-26" },
          })}\n`,
        );
        const initRes = await nextMsg();
        NodeAssert.equal(
          (initRes.result as { readonly serverInfo: { readonly name: string } }).serverInfo.name,
          "hearthbot-coord",
        );
        child.stdin.write(
          `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
        );

        // 3) ping
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" })}\n`);
        const pingRes = await nextMsg();
        NodeAssert.deepEqual(pingRes.result, {});

        // 4) tools/list forwarded to sidecar
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" })}\n`);
        const listRes = await nextMsg();
        const tools = (listRes.result as { readonly tools: readonly { readonly name: string }[] })
          .tools;
        NodeAssert.equal(tools[0]?.name, "post_message");

        // 5) tools/call forwarded with Bearer secret + T3CODE_THREAD_ID + role
        child.stdin.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: { name: "post_message", arguments: { content: "Hi", last_message: true } },
          })}\n`,
        );
        const callRes = await nextMsg();
        const callResult = callRes.result as {
          readonly isError: boolean;
          readonly content: readonly { readonly text: string }[];
        };
        NodeAssert.equal(callResult.isError, false);
        const parsedText = JSON.parse(callResult.content[0]!.text) as {
          readonly echoedThreadId: string;
          readonly echoedRole: string;
        };
        NodeAssert.equal(parsedText.echoedThreadId, "t3_thread_xyz");
        NodeAssert.equal(parsedText.echoedRole, "coordinator");
        NodeAssert.equal(mockSidecar.calls.length, 2);
        NodeAssert.equal(mockSidecar.calls[1]?.auth, `Bearer ${secret}`);
      } finally {
        child.kill();
        await mockSidecar.close();
        NodeFS.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  NodeTest.it("also supports Content-Length framed MCP messages", async () => {
    const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-projects-bridge-cl-"));
    const runtimeFile = NodePath.join(tmpDir, "missing-runtime.json");

    const child = NodeChildProcess.spawn(
      process.execPath,
      [BRIDGE_ENTRY, "--role=worker", `--runtime-file=${runtimeFile}`],
      {
        env: { ...process.env, T3CODE_THREAD_ID: "t3_worker_1" },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );

    try {
      const payload = JSON.stringify({ jsonrpc: "2.0", id: 9, method: "ping" });
      child.stdin.write(`Content-Length: ${Buffer.byteLength(payload, "utf8")}\r\n\r\n${payload}`);

      const rawResponse = await new Promise<string>((resolve) => {
        let acc = "";
        child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
          acc += chunk;
          if (acc.includes("\r\n\r\n") && acc.includes('"id":9')) {
            resolve(acc);
          }
        });
      });
      NodeAssert.match(rawResponse, /^Content-Length: \d+\r\n\r\n/);
      const body = JSON.parse(rawResponse.split("\r\n\r\n")[1]!) as {
        readonly id: number;
        readonly result: Record<string, unknown>;
      };
      NodeAssert.equal(body.id, 9);
      NodeAssert.deepEqual(body.result, {});
    } finally {
      child.kill();
      NodeFS.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
