#!/usr/bin/env node
/* oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch -- standalone non-Effect MCP stdio bridge */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { listToolsForRole, type ThreadRole } from "@t3-projects/contracts";

export interface SidecarRuntimeInfo {
  readonly port: number;
  readonly secret: string;
}

interface JsonRpcRequest {
  readonly jsonrpc?: string;
  readonly id?: string | number;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  readonly jsonrpc: "2.0";
  readonly id: string | number;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown };
}

type FramingMode = "ndjson" | "content-length";

export interface StdioBridgeOptions {
  readonly role: ThreadRole;
  readonly runtimeFile: string;
  readonly threadId: string;
  readonly input: NodeJS.ReadableStream;
  readonly output: NodeJS.WritableStream;
}

export function parseBridgeArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
): { readonly role: ThreadRole; readonly runtimeFile: string; readonly threadId: string } {
  let role: ThreadRole = "worker";
  let runtimeFile =
    env.T3_PROJECTS_RUNTIME_FILE ??
    NodePath.join(
      env.T3_PROJECTS_DATA_DIR ?? NodePath.join(NodeOS.homedir(), ".t3-projects"),
      "runtime.json",
    );

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg.startsWith("--role=")) {
      const value = arg.slice("--role=".length);
      if (value === "coordinator" || value === "worker") role = value;
    } else if (arg === "--role" && argv[i + 1]) {
      const value = argv[i + 1];
      if (value === "coordinator" || value === "worker") role = value;
      i += 1;
    } else if (arg.startsWith("--runtime-file=")) {
      runtimeFile = arg.slice("--runtime-file=".length);
    } else if (arg === "--runtime-file" && argv[i + 1]) {
      runtimeFile = argv[i + 1] ?? runtimeFile;
      i += 1;
    }
  }

  return {
    role,
    runtimeFile,
    threadId: env.T3CODE_THREAD_ID ?? "",
  };
}

export function readRuntimeInfo(runtimeFile: string): SidecarRuntimeInfo | null {
  try {
    const raw = NodeFS.readFileSync(runtimeFile, "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      typeof parsed.port === "number" &&
      Number.isInteger(parsed.port) &&
      parsed.port > 0 &&
      typeof parsed.secret === "string" &&
      parsed.secret.length > 0
    ) {
      return { port: parsed.port, secret: parsed.secret };
    }
    return null;
  } catch {
    return null;
  }
}

function encodeFrame(message: JsonRpcResponse, mode: FramingMode): string {
  const json = JSON.stringify(message);
  if (mode === "content-length") {
    const byteLength = Buffer.byteLength(json, "utf8");
    return `Content-Length: ${byteLength}\r\n\r\n${json}`;
  }
  return `${json}\n`;
}

async function fetchSidecarTools(
  runtime: SidecarRuntimeInfo,
  role: ThreadRole,
  threadId: string,
): Promise<
  readonly {
    readonly name: string;
    readonly description: string;
    readonly inputSchema: Record<string, unknown>;
  }[]
> {
  const response = await fetch(
    `http://127.0.0.1:${runtime.port}/internal/mcp/tools?role=${encodeURIComponent(role)}`,
    {
      method: "GET",
      headers: {
        authorization: `Bearer ${runtime.secret}`,
        "x-t3-thread-id": threadId,
        "x-hearthbot-role": role,
      },
    },
  );
  if (!response.ok) {
    throw new Error(`Sidecar tools/list failed with HTTP ${response.status}.`);
  }
  const body = (await response.json()) as {
    readonly tools?: readonly {
      readonly name: string;
      readonly description: string;
      readonly inputSchema: Record<string, unknown>;
    }[];
  };
  return body.tools ?? [];
}

async function invokeSidecarTool(
  runtime: SidecarRuntimeInfo,
  role: ThreadRole,
  threadId: string,
  name: string,
  args: unknown,
): Promise<{
  readonly content: readonly { readonly type: "text"; readonly text: string }[];
  readonly isError: boolean;
}> {
  const response = await fetch(`http://127.0.0.1:${runtime.port}/internal/mcp/call`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${runtime.secret}`,
      "x-t3-thread-id": threadId,
      "x-hearthbot-role": role,
    },
    body: JSON.stringify({ name, arguments: args ?? {} }),
  });
  const text = await response.text();
  try {
    const parsed = JSON.parse(text) as {
      readonly ok?: boolean;
      readonly result?: unknown;
      readonly error?: string;
    };
    if (!response.ok || parsed.ok === false) {
      return {
        isError: true,
        content: [
          { type: "text", text: parsed.error ?? `Tool call failed (HTTP ${response.status}).` },
        ],
      };
    }
    return {
      isError: false,
      content: [
        {
          type: "text",
          text:
            typeof parsed.result === "string"
              ? parsed.result
              : JSON.stringify(parsed.result ?? { ok: true }),
        },
      ],
    };
  } catch {
    return {
      isError: true,
      content: [{ type: "text", text: text || `Sidecar returned HTTP ${response.status}.` }],
    };
  }
}

export function startStdioBridge(options: StdioBridgeOptions): { readonly stop: () => void } {
  let buffer: Buffer = Buffer.alloc(0);
  let framingMode: FramingMode = "ndjson";

  const writeResponse = (response: JsonRpcResponse) => {
    options.output.write(encodeFrame(response, framingMode));
  };

  const handleMessage = async (message: JsonRpcRequest) => {
    if (message.method === undefined) return;
    if (message.id === undefined) {
      return;
    }
    const id = message.id;

    switch (message.method) {
      case "server/discover": {
        writeResponse({
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: "Unsupported handshake" },
        });
        return;
      }
      case "initialize": {
        const protocolVersion =
          typeof message.params?.protocolVersion === "string"
            ? message.params.protocolVersion
            : "2025-03-26";
        writeResponse({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion,
            capabilities: { tools: {} },
            serverInfo: {
              name: options.role === "coordinator" ? "hearthbot-coord" : "hearthbot-worker",
              version: "0.1.0",
            },
          },
        });
        return;
      }
      case "ping": {
        writeResponse({ jsonrpc: "2.0", id, result: {} });
        return;
      }
      case "tools/list": {
        const runtime = readRuntimeInfo(options.runtimeFile);
        if (runtime) {
          try {
            const tools = await fetchSidecarTools(runtime, options.role, options.threadId);
            writeResponse({ jsonrpc: "2.0", id, result: { tools } });
            return;
          } catch {
            // Fall through to static schema list when sidecar is offline during catalog probe.
          }
        }
        const tools = listToolsForRole(options.role).map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
        }));
        writeResponse({ jsonrpc: "2.0", id, result: { tools } });
        return;
      }
      case "tools/call": {
        const name = typeof message.params?.name === "string" ? message.params.name : "";
        if (!name) {
          writeResponse({
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: "Missing tool name." },
          });
          return;
        }
        const runtime = readRuntimeInfo(options.runtimeFile);
        if (!runtime) {
          writeResponse({
            jsonrpc: "2.0",
            id,
            result: {
              isError: true,
              content: [
                {
                  type: "text",
                  text: `Projects Sidecar is offline (runtime file not available at ${options.runtimeFile}).`,
                },
              ],
            },
          });
          return;
        }
        try {
          const callResult = await invokeSidecarTool(
            runtime,
            options.role,
            options.threadId,
            name,
            message.params?.arguments,
          );
          writeResponse({ jsonrpc: "2.0", id, result: callResult });
        } catch (error) {
          writeResponse({
            jsonrpc: "2.0",
            id,
            result: {
              isError: true,
              content: [
                {
                  type: "text",
                  text: `Failed to reach Projects Sidecar: ${error instanceof Error ? error.message : String(error)}`,
                },
              ],
            },
          });
        }
        return;
      }
      default: {
        writeResponse({
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Method not found: ${message.method}` },
        });
      }
    }
  };

  const drainBuffer = () => {
    while (buffer.length > 0) {
      const textStart = buffer.subarray(0, Math.min(buffer.length, 32)).toString("utf8");
      if (/^content-length:/i.test(textStart.trimStart())) {
        framingMode = "content-length";
        const headerEnd = buffer.indexOf("\r\n\r\n");
        if (headerEnd === -1) return;
        const headerText = buffer.subarray(0, headerEnd).toString("utf8");
        const match = /content-length:\s*(\d+)/i.exec(headerText);
        if (!match?.[1]) {
          buffer = buffer.subarray(headerEnd + 4);
          continue;
        }
        const bodyLength = Number.parseInt(match[1], 10);
        const totalLength = headerEnd + 4 + bodyLength;
        if (buffer.length < totalLength) return;
        const payloadText = buffer.subarray(headerEnd + 4, totalLength).toString("utf8");
        buffer = buffer.subarray(totalLength);
        try {
          const parsed = JSON.parse(payloadText) as JsonRpcRequest;
          void handleMessage(parsed);
        } catch {
          // Ignore malformed JSON frames.
        }
        continue;
      }

      const newlineIdx = buffer.indexOf(0x0a);
      if (newlineIdx === -1) return;
      const line = buffer.subarray(0, newlineIdx).toString("utf8").trim();
      buffer = buffer.subarray(newlineIdx + 1);
      if (line.length === 0) continue;
      framingMode = "ndjson";
      try {
        const parsed = JSON.parse(line) as JsonRpcRequest;
        void handleMessage(parsed);
      } catch {
        // Ignore malformed JSON lines.
      }
    }
  };

  const onData = (chunk: Buffer | string) => {
    const next = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    buffer = buffer.length === 0 ? next : Buffer.concat([buffer, next]);
    drainBuffer();
  };

  options.input.on("data", onData);

  return {
    stop: () => {
      options.input.off("data", onData);
    },
  };
}

const isMain =
  process.argv[1] !== undefined &&
  NodePath.resolve(process.argv[1]) === NodePath.resolve(NodeURL.fileURLToPath(import.meta.url));

if (isMain) {
  const parsed = parseBridgeArgs(process.argv.slice(2), process.env);
  startStdioBridge({
    role: parsed.role,
    runtimeFile: parsed.runtimeFile,
    threadId: parsed.threadId,
    input: process.stdin,
    output: process.stdout,
  });
}
