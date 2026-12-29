#!/usr/bin/env node
/* oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- standalone non-Effect sidecar CLI entrypoint */
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import {
  discoverLiveT3Origin,
  mintT3TokenViaCli,
  removeSidecarRuntimeFile,
  resolveSidecarConfig,
  saveSidecarToken,
  writeSidecarRuntimeFile,
  type SidecarConfig,
} from "./config.ts";
import { ProjectsDb } from "./db.ts";
import { createSidecarHttpServer, type SidecarHttpServer } from "./httpServer.ts";
import { ProjectRuntime } from "./projectRuntime.ts";
import { T3WsRpcClient, type T3BackendClient } from "./t3Client.ts";

export * from "./config.ts";
export * from "./coordinatorWorkspace.ts";
export * from "./db.ts";
export * from "./filePreview.ts";
export * from "./hearthbotMcp.ts";
export * from "./httpError.ts";
export * from "./httpServer.ts";
export * from "./projectRuntime.ts";
export * from "./relayAndApprovals.ts";
export * from "./t3Client.ts";
export * from "./usage.ts";
export * from "./wakeEngine.ts";

export interface RunningSidecar {
  readonly config: SidecarConfig;
  readonly port: number;
  readonly db: ProjectsDb;
  readonly t3: T3BackendClient;
  readonly runtime: ProjectRuntime;
  readonly httpServer: SidecarHttpServer;
  readonly stop: () => Promise<void>;
}

function createOfflineT3Client(origin: string | null, reason: string): T3BackendClient {
  return {
    isConnected: () => false,
    getOrigin: () => origin,
    getLastError: () => reason,
    onConnectionChange: () => () => {},
    connect: () => Promise.reject(new Error(reason)),
    close: () => {},
    getConfig: () => Promise.reject(new Error(reason)),
    setProjectMcpServer: () => Promise.reject(new Error(reason)),
    createProject: () => Promise.reject(new Error(reason)),
    dispatchCommand: () => Promise.reject(new Error(reason)),
    launchThread: () => Promise.reject(new Error(reason)),
    getThreadProjection: () => Promise.reject(new Error(reason)),
    subscribeShell: () => ({ close: () => {} }),
    subscribeThread: () => ({ close: () => {} }),
  };
}

export async function startSidecar(options?: {
  readonly config?: SidecarConfig;
  readonly t3Client?: T3BackendClient;
  readonly nowMs?: () => number;
  readonly schedulerIntervalMs?: number;
}): Promise<RunningSidecar> {
  const config = options?.config ?? resolveSidecarConfig();
  const db = new ProjectsDb(config.dbPath);

  const t3: T3BackendClient =
    options?.t3Client ??
    (config.t3Token
      ? new T3WsRpcClient({
          origin: config.t3Origin,
          originResolver: () => discoverLiveT3Origin(config),
          token: config.t3Token,
        })
      : createOfflineT3Client(
          config.t3Origin,
          "T3 Code bearer token missing. Run `mint-token` or set T3_SERVER_TOKEN.",
        ));

  const runtime = new ProjectRuntime({
    config,
    db,
    t3,
    ...(options?.nowMs ? { nowMs: options.nowMs } : {}),
    ...(options?.schedulerIntervalMs !== undefined
      ? { schedulerIntervalMs: options.schedulerIntervalMs }
      : {}),
  });

  const httpServer = createSidecarHttpServer(runtime);
  const port = await httpServer.start();

  writeSidecarRuntimeFile(config.runtimeFile, {
    port,
    secret: config.internalSecret,
    pid: process.pid,
  });

  runtime.start();
  if (!options?.t3Client && config.t3Token) {
    void t3.connect().catch(() => {
      // Auto-reconnect dynamically re-discovers T3 server origin on startup/restart.
    });
  }

  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    runtime.stop();
    t3.close();
    await httpServer.stop();
    db.close();
    removeSidecarRuntimeFile(config.runtimeFile);
  };

  return {
    config,
    port,
    db,
    t3,
    runtime,
    httpServer,
    stop,
  };
}

async function runCli(): Promise<void> {
  const args = process.argv.slice(2);
  if (args[0] === "mint-token") {
    const config = resolveSidecarConfig(args.slice(1));
    let baseDir: string | undefined;
    let t3BinEntry: string | undefined;
    for (let i = 1; i < args.length; i += 1) {
      if (args[i] === "--base-dir" && args[i + 1]) {
        baseDir = args[i + 1];
        i += 1;
      } else if (args[i] === "--t3-bin" && args[i + 1]) {
        t3BinEntry = args[i + 1];
        i += 1;
      }
    }
    const token = mintT3TokenViaCli({ baseDir, t3BinEntry });
    const savedPath = saveSidecarToken(config.dataDir, token);
    console.log(`Saved T3 Projects sidecar token to ${savedPath}`);
    return;
  }

  const running = await startSidecar();
  console.log(
    `[t3-projects-sidecar] Listening on http://${running.config.host}:${running.port} (dataDir=${running.config.dataDir})`,
  );

  const shutdown = () => {
    void running.stop().finally(() => {
      process.exit(0);
    });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

const isMain =
  process.argv[1] !== undefined &&
  NodePath.resolve(process.argv[1]) === NodePath.resolve(NodeURL.fileURLToPath(import.meta.url));

if (isMain) {
  void runCli();
}
