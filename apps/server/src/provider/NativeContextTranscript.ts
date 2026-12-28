import type {
  ProviderDriverKind,
  ProviderInstanceConfig,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import { ClaudeSettings, CodexSettings, type ServerSettings } from "@t3tools/contracts/settings";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  makeAntigravityContextTranscriptReader,
  statAntigravityContextTranscript,
} from "./acp/AntigravityContextTranscript.ts";
import { resolveAntigravityInstanceDirectories } from "./antigravityAuthSupport.ts";
import {
  type ClaudeContextTranscriptTarget,
  makeClaudeContextTranscriptReader,
} from "./ClaudeContextTranscript.ts";
import {
  type CodexContextTranscriptTarget,
  makeCodexContextTranscriptReader,
} from "./CodexContextTranscript.ts";
import type {
  MeasuredTranscriptContext,
  MeasuredTranscriptFingerprint,
} from "./ContextTranscriptShared.ts";
import { resolveCodexHomeLayout } from "./Drivers/CodexHomeLayout.ts";

const decodeClaudeSettings = Schema.decodeUnknownOption(ClaudeSettings);
const decodeCodexSettings = Schema.decodeUnknownOption(CodexSettings);

type NativeContextTranscriptTarget =
  | {
      readonly driver: "antigravity";
      readonly profileDirectory: string;
      readonly sessionId: string;
    }
  | ({ readonly driver: "claudeAgent" } & ClaudeContextTranscriptTarget)
  | ({ readonly driver: "codex" } & CodexContextTranscriptTarget);

interface ResolvedNativeContextTranscript {
  readonly target: NativeContextTranscriptTarget;
  readonly fingerprint: MeasuredTranscriptFingerprint;
}

interface NativeContextTranscriptResolveInput {
  readonly driver: ProviderDriverKind;
  readonly providerInstanceId: ProviderInstanceId;
  readonly sessionId: string;
  readonly cwd: string | null;
  readonly createdAtMs?: number;
  readonly settings: ServerSettings;
  readonly stateDir: string;
}

function readInstanceEnvVariable(
  instance: ProviderInstanceConfig | undefined,
  hostEnvironment: NodeJS.ProcessEnv,
  name: "CLAUDE_CONFIG_DIR" | "CODEX_HOME",
): string | undefined {
  const configured = instance?.environment?.findLast((entry) => entry.name === name)?.value;
  return typeof configured === "string" ? configured : hostEnvironment[name];
}

function resolveClaudeConfigDir(input: {
  readonly pathApi: Path.Path;
  readonly homeDir: string;
  readonly instance: ProviderInstanceConfig | undefined;
  readonly hostEnvironment: NodeJS.ProcessEnv;
}): string {
  const decoded = decodeClaudeSettings(input.instance?.config ?? {});
  const configuredHome = Option.isSome(decoded) ? decoded.value.homePath.trim() : "";
  if (configuredHome.length > 0) {
    return input.pathApi.resolve(expandHomePath(configuredHome, input.homeDir));
  }
  const fromEnv =
    readInstanceEnvVariable(input.instance, input.hostEnvironment, "CLAUDE_CONFIG_DIR")?.trim() ??
    "";
  if (fromEnv.length > 0) {
    return input.pathApi.resolve(expandHomePath(fromEnv, input.homeDir));
  }
  return input.pathApi.join(input.homeDir, ".claude");
}

interface NativeContextTranscriptReader {
  readonly resolve: (
    input: NativeContextTranscriptResolveInput,
  ) => Effect.Effect<ResolvedNativeContextTranscript | undefined, never, Digest.Digest | Path.Path>;
  readonly read: (
    resolved: ResolvedNativeContextTranscript,
  ) => Effect.Effect<MeasuredTranscriptContext | undefined>;
}

/**
 * Provider-agnostic dispatcher over the native transcript readers (Antigravity, Claude, Codex).
 * Owns per-service incremental parse caches and resolves provider config roots from T3 settings.
 */
export function makeNativeContextTranscriptReader(): NativeContextTranscriptReader {
  const antigravityReader = makeAntigravityContextTranscriptReader();
  const claudeReader = makeClaudeContextTranscriptReader();
  const codexReader = makeCodexContextTranscriptReader();

  const resolve = Effect.fn("NativeContextTranscriptReader.resolve")(function* (
    input: NativeContextTranscriptResolveInput,
  ): Effect.fn.Return<
    ResolvedNativeContextTranscript | undefined,
    never,
    Digest.Digest | Path.Path
  > {
    if (input.driver === "antigravity") {
      const dirs = yield* resolveAntigravityInstanceDirectories(
        input.stateDir,
        input.providerInstanceId,
      );
      const fingerprint = yield* statAntigravityContextTranscript({
        profileDirectory: dirs.profile,
        sessionId: input.sessionId,
      });
      if (fingerprint === undefined) return undefined;
      return {
        target: {
          driver: "antigravity",
          profileDirectory: dirs.profile,
          sessionId: input.sessionId,
        },
        fingerprint,
      };
    }

    const pathApi = yield* Path.Path;
    const homeDir = yield* HostProcess.HomeDirectory;
    const hostEnvironment = yield* HostProcess.Environment;
    const instance = input.settings.providerInstances[input.providerInstanceId];

    if (input.driver === "claudeAgent") {
      const configDir = resolveClaudeConfigDir({
        pathApi,
        homeDir,
        instance,
        hostEnvironment,
      });
      const target: ClaudeContextTranscriptTarget = {
        configDir,
        sessionId: input.sessionId,
        cwd: input.cwd,
      };
      const fingerprint = yield* claudeReader.stat(target);
      if (fingerprint === undefined) return undefined;
      return {
        target: { driver: "claudeAgent", ...target },
        fingerprint,
      };
    }

    if (input.driver === "codex") {
      const decoded = decodeCodexSettings(instance?.config ?? {});
      if (Option.isNone(decoded)) return undefined;
      const envHome = readInstanceEnvVariable(instance, hostEnvironment, "CODEX_HOME")?.trim();
      const codexSettings =
        decoded.value.homePath.trim().length === 0 &&
        decoded.value.shadowHomePath.trim().length === 0 &&
        envHome &&
        envHome.length > 0
          ? { ...decoded.value, homePath: envHome }
          : decoded.value;
      const layout = yield* resolveCodexHomeLayout(codexSettings);
      const target: CodexContextTranscriptTarget = {
        codexHome: layout.sharedHomePath,
        threadId: input.sessionId,
        ...(input.createdAtMs === undefined ? {} : { createdAtMs: input.createdAtMs }),
      };
      const fingerprint = yield* codexReader.stat(target);
      if (fingerprint === undefined) return undefined;
      return {
        target: { driver: "codex", ...target },
        fingerprint,
      };
    }

    return undefined;
  });

  const read = Effect.fn("NativeContextTranscriptReader.read")(function* (
    resolved: ResolvedNativeContextTranscript,
  ): Effect.fn.Return<MeasuredTranscriptContext | undefined> {
    const { target, fingerprint } = resolved;
    switch (target.driver) {
      case "antigravity":
        return yield* antigravityReader.read(
          { profileDirectory: target.profileDirectory, sessionId: target.sessionId },
          fingerprint,
        );
      case "claudeAgent":
        return yield* claudeReader.read(target, fingerprint);
      case "codex":
        return yield* codexReader.read(target, fingerprint);
    }
  });

  return { resolve, read };
}
