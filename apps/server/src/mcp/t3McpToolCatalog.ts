import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { AgentFeedbackMode } from "@t3tools/contracts/settings";
import { CODEX_DIRECT_ONLY_T3_TOOL_SET } from "@t3tools/provider-core/server/mcpSession";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Context from "effect/Context";

import { advertisedJsonSchema } from "./advertisedJsonSchema.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolExposure from "./McpToolExposure.ts";
import { AttachmentToolkit } from "./toolkits/attachment/tools.ts";
import { DeviceScreenshotTool, DeviceStandardToolkit } from "./toolkits/device/tools.ts";
import { EnvironmentToolkit } from "./toolkits/environment/tools.ts";
import { FeedbackToolkit } from "./toolkits/feedback/tools.ts";
import { HtmlPreviewTool, HtmlRenderToolkit } from "./toolkits/html/tools.ts";
import { IssuesToolkit } from "./toolkits/issues/tools.ts";
import { MessageToolkit } from "./toolkits/message/tools.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import { PreviewSnapshotTool, PreviewStandardToolkit } from "./toolkits/preview/tools.ts";
import { PreviewControlsToolkit } from "./toolkits/previewControls/tools.ts";
import { ProjectToolkit } from "./toolkits/project/tools.ts";
import { PullRequestsToolkit } from "./toolkits/pullRequests/tools.ts";
import { ThemeToolkit } from "./toolkits/theme/tools.ts";
import { ThreadToolkit } from "./toolkits/thread/tools.ts";
import { ToolSearchToolkit } from "./toolkits/toolSearch/tools.ts";
import { WorkflowToolkit } from "./toolkits/workflow/tools.ts";
import { WorktreeToolkit } from "./toolkits/worktree/tools.ts";

export interface T3McpAdvertisedTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
  readonly alwaysLoad: boolean;
  readonly enabledWhen: unknown;
}

const TOOL_CALL_ENTRY: T3McpAdvertisedTool = {
  name: McpToolExposure.TOOL_CALL,
  description: "Invoke any T3 Code MCP tool by exact name (find schemas with tool_search first).",
  inputSchema: {
    type: "object",
    properties: {
      name: { type: "string", description: "Exact T3 MCP tool name." },
      arguments: { type: "object", description: "Arguments object for that tool." },
    },
    required: ["name"],
  },
  alwaysLoad: false,
  enabledWhen: McpInvocationContext.hiddenFromOutsideClients,
};

function toolToAdvertised(tool: Tool.Any): T3McpAdvertisedTool {
  const meta = Context.getOrUndefined(tool.annotations, Tool.Meta) as
    | Readonly<Record<string, unknown>>
    | undefined;
  return {
    name: tool.name,
    description: Tool.getDescription(tool) ?? "",
    inputSchema: advertisedJsonSchema(tool),
    alwaysLoad: meta?.["anthropic/alwaysLoad"] === true,
    enabledWhen: Context.getOrUndefined(tool.annotations, McpSchema.EnabledWhen),
  };
}

let cachedCatalog: ReadonlyArray<T3McpAdvertisedTool> | undefined;

function getT3McpToolCatalog(): ReadonlyArray<T3McpAdvertisedTool> {
  if (cachedCatalog !== undefined) return cachedCatalog;
  const toolkits: ReadonlyArray<{ readonly tools: Record<string, Tool.Any> }> = [
    PreviewStandardToolkit,
    OrchestratorToolkit,
    ThreadToolkit,
    WorkflowToolkit,
    AttachmentToolkit,
    ProjectToolkit,
    FeedbackToolkit,
    EnvironmentToolkit,
    ThemeToolkit,
    PreviewControlsToolkit,
    WorktreeToolkit,
    PullRequestsToolkit,
    IssuesToolkit,
    DeviceStandardToolkit,
    HtmlRenderToolkit,
    MessageToolkit,
    ToolSearchToolkit,
  ];
  const standaloneTools: ReadonlyArray<Tool.Any> = [
    PreviewSnapshotTool,
    DeviceScreenshotTool,
    HtmlPreviewTool,
  ];
  const byName = new Map<string, T3McpAdvertisedTool>();
  for (const toolkit of toolkits) {
    for (const tool of Object.values(toolkit.tools)) {
      byName.set(tool.name, toolToAdvertised(tool));
    }
  }
  for (const tool of standaloneTools) {
    byName.set(tool.name, toolToAdvertised(tool));
  }
  byName.set(TOOL_CALL_ENTRY.name, TOOL_CALL_ENTRY);
  cachedCatalog = [...byName.values()];
  return cachedCatalog;
}

export interface ExposedT3McpCatalogResult {
  readonly directTools: ReadonlyArray<T3McpAdvertisedTool>;
  readonly deferredCount: number;
}

export function listExposedT3McpToolsForThread(input: {
  readonly driver: ProviderDriverKind;
  readonly isSubagent: boolean;
  readonly agentFeedback: AgentFeedbackMode;
  readonly linkedEnvironments?: boolean;
  readonly threadGroups?: boolean;
  readonly hasForge?: boolean;
}): ExposedT3McpCatalogResult {
  const catalog = getT3McpToolCatalog();
  const threadVisible = catalog.filter((tool) => {
    const enabledWhen = tool.enabledWhen;
    if (
      enabledWhen === McpInvocationContext.hiddenFromThreads ||
      enabledWhen === McpInvocationContext.linkedCallersOnly ||
      enabledWhen === McpInvocationContext.hiddenUnlessWorkflowEvents
    ) {
      return false;
    }
    if (enabledWhen === McpInvocationContext.hiddenFromSubagents && input.isSubagent) {
      return false;
    }
    if (
      enabledWhen === McpInvocationContext.hiddenWithoutBackgroundWait &&
      input.driver !== "claudeAgent"
    ) {
      return false;
    }
    if (
      enabledWhen === McpInvocationContext.hiddenWhileFeedbackOff &&
      input.agentFeedback === "off"
    ) {
      return false;
    }
    if (
      enabledWhen === McpInvocationContext.hiddenWhileLinksOff &&
      input.linkedEnvironments === false
    ) {
      return false;
    }
    if (
      enabledWhen === McpInvocationContext.hiddenWhileThreadGroupsOff &&
      input.threadGroups !== true
    ) {
      return false;
    }
    if (enabledWhen === McpInvocationContext.hiddenWithoutForge && input.hasForge === false) {
      return false;
    }
    return true;
  });

  if (input.driver === "antigravity") {
    const directTools = threadVisible.filter((tool) =>
      McpToolExposure.PROXY_DIRECT_TOOLS.has(tool.name),
    );
    const nonMetaVisible = threadVisible.filter(
      (tool) =>
        tool.name !== McpToolExposure.TOOL_SEARCH && tool.name !== McpToolExposure.TOOL_CALL,
    );
    return {
      directTools,
      deferredCount: Math.max(
        0,
        nonMetaVisible.length -
          directTools.filter(
            (tool) =>
              tool.name !== McpToolExposure.TOOL_SEARCH && tool.name !== McpToolExposure.TOOL_CALL,
          ).length,
      ),
    };
  }

  const standardVisible = threadVisible.filter(
    (tool) => tool.name !== McpToolExposure.TOOL_SEARCH && tool.name !== McpToolExposure.TOOL_CALL,
  );

  if (input.driver === "claudeAgent") {
    const directTools = standardVisible.filter((tool) => tool.alwaysLoad);
    return {
      directTools,
      deferredCount: Math.max(0, standardVisible.length - directTools.length),
    };
  }

  if (input.driver === "codex") {
    // Only `t3-code-direct` bypasses Codex's code_mode/deferred loading; the rest stay deferred.
    const directTools = standardVisible
      .filter((tool) => CODEX_DIRECT_ONLY_T3_TOOL_SET.has(tool.name))
      .map((tool) => ({
        ...tool,
        alwaysLoad: true,
      }));
    return {
      directTools,
      deferredCount: Math.max(0, standardVisible.length - directTools.length),
    };
  }

  return { directTools: [], deferredCount: 0 };
}
