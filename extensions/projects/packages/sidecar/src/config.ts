/* oxlint-disable effecttsgo/node-builtin-import -- standalone non-Effect sidecar config and runtime discovery */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

export const DEFAULT_SIDECAR_PORT = 43118;
export const SIDECAR_HOST = "127.0.0.1";
export const SIDECAR_VERSION = "0.1.0";

export const REQUIRED_T3_SCOPES = [
  "orchestration:read",
  "orchestration:operate",
  "settings:write",
  "providers:manage",
] as const;

export interface PersistedSidecarConfig {
  readonly port?: number;
  readonly t3Origin?: string;
  readonly t3Token?: string;
  readonly t3StateFile?: string;
}

export interface DiscoveredT3RuntimeState {
  readonly version: number;
  readonly pid: number;
  readonly port: number;
  readonly origin: string;
  readonly startedAt?: string;
}

export interface SidecarConfig {
  readonly dataDir: string;
  readonly dbPath: string;
  readonly runtimeFile: string;
  readonly configFile: string;
  readonly tokenFile: string;
  readonly coordinatorsRootDir: string;
  readonly webDistDir: string;
  readonly stdioBridgeEntryPath: string;
  readonly host: string;
  readonly port: number;
  readonly explicitT3Origin: string | null;
  readonly t3Origin: string | null;
  readonly t3Token: string | null;
  readonly t3StateFile: string;
  readonly t3StateCandidates: readonly string[];
  readonly internalSecret: string;
  readonly uiToken: string | null;
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
}

export function readLiveT3RuntimeState(stateFile: string): DiscoveredT3RuntimeState | null {
  try {
    const raw = NodeFS.readFileSync(stateFile, "utf8").trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      typeof parsed.pid === "number" &&
      typeof parsed.port === "number" &&
      typeof parsed.origin === "string" &&
      isProcessAlive(parsed.pid)
    ) {
      return {
        version: typeof parsed.version === "number" ? parsed.version : 1,
        pid: parsed.pid,
        port: parsed.port,
        origin: parsed.origin,
        ...(typeof parsed.startedAt === "string" ? { startedAt: parsed.startedAt } : {}),
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function resolveT3StateCandidates(
  env: NodeJS.ProcessEnv,
  persistedStateFile?: string,
): readonly string[] {
  const candidates: string[] = [];
  const pushUnique = (filePath: string) => {
    const resolved = NodePath.resolve(filePath);
    if (!candidates.includes(resolved)) candidates.push(resolved);
  };

  if (env.T3_SERVER_STATE_FILE?.trim()) {
    pushUnique(env.T3_SERVER_STATE_FILE.trim());
  }
  if (persistedStateFile?.trim()) {
    pushUnique(persistedStateFile.trim());
  }
  if (env.T3CODE_HOME?.trim()) {
    const t3Home = env.T3CODE_HOME.trim();
    pushUnique(NodePath.join(t3Home, "userdata", "server-runtime.json"));
    pushUnique(NodePath.join(t3Home, "dev", "server-runtime.json"));
  }
  const defaultT3Home = NodePath.join(NodeOS.homedir(), ".t3");
  pushUnique(NodePath.join(defaultT3Home, "userdata", "server-runtime.json"));
  pushUnique(NodePath.join(defaultT3Home, "dev", "server-runtime.json"));
  return candidates;
}

export function discoverLiveT3Origin(
  config: Pick<SidecarConfig, "explicitT3Origin" | "t3StateCandidates">,
): string | null {
  if (config.explicitT3Origin) return config.explicitT3Origin;
  for (const stateFile of config.t3StateCandidates) {
    const live = readLiveT3RuntimeState(stateFile);
    if (live) return live.origin;
  }
  return null;
}

function readJsonFileSafe<T>(filePath: string): T | null {
  try {
    const raw = NodeFS.readFileSync(filePath, "utf8").trim();
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function readTextFileSafe(filePath: string): string | null {
  try {
    const raw = NodeFS.readFileSync(filePath, "utf8").trim();
    return raw.length > 0 ? raw : null;
  } catch {
    return null;
  }
}

export function saveSidecarToken(dataDir: string, token: string): string {
  NodeFS.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const tokenFile = NodePath.join(dataDir, "token");
  NodeFS.writeFileSync(tokenFile, `${token.trim()}\n`, { encoding: "utf8", mode: 0o600 });
  return tokenFile;
}

export function writeSidecarRuntimeFile(
  runtimeFile: string,
  payload: { readonly port: number; readonly secret: string; readonly pid: number },
): void {
  NodeFS.mkdirSync(NodePath.dirname(runtimeFile), { recursive: true, mode: 0o700 });
  NodeFS.writeFileSync(runtimeFile, `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
}

export function removeSidecarRuntimeFile(runtimeFile: string): void {
  try {
    NodeFS.rmSync(runtimeFile, { force: true });
  } catch {
    // Ignore cleanup errors during shutdown.
  }
}

export function buildT3TokenMintArgs(baseDir?: string): readonly string[] {
  return [
    "auth",
    "session",
    "issue",
    "--token-only",
    "--label",
    "t3-projects-sidecar",
    ...REQUIRED_T3_SCOPES.flatMap((scope) => ["--scope", scope]),
    ...(baseDir ? ["--base-dir", baseDir] : []),
  ];
}

export function mintT3TokenViaCli(options: {
  readonly t3BinEntry?: string;
  readonly baseDir?: string;
}): string {
  const args = buildT3TokenMintArgs(options.baseDir);
  const command = options.t3BinEntry ? process.execPath : "t3";
  const fullArgs = options.t3BinEntry ? [options.t3BinEntry, ...args] : [...args];
  const stdout = NodeChildProcess.execFileSync(command, fullArgs, {
    encoding: "utf8",
    timeout: 15_000,
  }).trim();
  if (!stdout) {
    throw new Error("T3 auth CLI returned an empty token.");
  }
  return stdout;
}

export function resolveSidecarConfig(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
): SidecarConfig {
  let cliPort: number | undefined;
  let cliDataDir: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg.startsWith("--port=")) {
      const parsed = Number.parseInt(arg.slice("--port=".length), 10);
      if (Number.isInteger(parsed) && parsed >= 0) cliPort = parsed;
    } else if (arg === "--port" && argv[i + 1]) {
      const parsed = Number.parseInt(argv[i + 1] ?? "", 10);
      if (Number.isInteger(parsed) && parsed >= 0) cliPort = parsed;
      i += 1;
    } else if (arg.startsWith("--data-dir=")) {
      cliDataDir = arg.slice("--data-dir=".length);
    } else if (arg === "--data-dir" && argv[i + 1]) {
      cliDataDir = argv[i + 1];
      i += 1;
    }
  }

  const dataDir = NodePath.resolve(
    cliDataDir ?? env.T3_PROJECTS_DATA_DIR ?? NodePath.join(NodeOS.homedir(), ".t3-projects"),
  );
  const configFile = NodePath.join(dataDir, "config.json");
  const tokenFile = NodePath.join(dataDir, "token");
  const persisted = readJsonFileSafe<PersistedSidecarConfig>(configFile) ?? {};

  const envPort = env.T3_PROJECTS_PORT ? Number.parseInt(env.T3_PROJECTS_PORT, 10) : undefined;
  const port =
    cliPort ??
    (envPort !== undefined && Number.isInteger(envPort) && envPort >= 0 ? envPort : undefined) ??
    (typeof persisted.port === "number" && Number.isInteger(persisted.port) && persisted.port >= 0
      ? persisted.port
      : DEFAULT_SIDECAR_PORT);

  const t3StateCandidates = resolveT3StateCandidates(env, persisted.t3StateFile);
  const t3StateFile = t3StateCandidates[0]!;
  const explicitT3Origin = env.T3_SERVER_ORIGIN?.trim() || persisted.t3Origin?.trim() || null;
  const t3Origin = discoverLiveT3Origin({ explicitT3Origin, t3StateCandidates });
  const t3Token = env.T3_SERVER_TOKEN ?? readTextFileSafe(tokenFile) ?? persisted.t3Token ?? null;
  const uiToken = env.T3_PROJECTS_UI_TOKEN?.trim() || null;

  const currentFileDir = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
  const packagesDir = NodePath.resolve(currentFileDir, "..", "..");
  const webDistDir = NodePath.resolve(
    env.T3_PROJECTS_WEB_DIST_DIR ?? NodePath.join(packagesDir, "web", "dist"),
  );
  const stdioBridgeEntryPath = NodePath.resolve(packagesDir, "stdio-bridge", "src", "index.ts");

  return {
    dataDir,
    dbPath: NodePath.join(dataDir, "projects.sqlite"),
    runtimeFile: NodePath.join(dataDir, "runtime.json"),
    configFile,
    tokenFile,
    coordinatorsRootDir: NodePath.join(dataDir, "coordinators"),
    webDistDir,
    stdioBridgeEntryPath,
    host: SIDECAR_HOST,
    port,
    explicitT3Origin,
    t3Origin,
    t3Token,
    t3StateFile,
    t3StateCandidates,
    internalSecret: NodeCrypto.randomBytes(24).toString("hex"),
    uiToken,
  };
}
