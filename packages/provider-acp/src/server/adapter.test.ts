import { describe, expect, it } from "vite-plus/test";

import { McpServerName } from "@t3tools/contracts/agentTools";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

import {
  acpMcpContext,
  acpMergePerTurnContextUsage,
  acpPerTurnPromptUsage,
  acpPerTurnTokenUsageSnapshot,
  acpUnnamedTextEndsInsideCode,
} from "./adapter.ts";

describe("acpMcpContext", () => {
  it("reaches gateway-routed servers over the stdio bridge when the agent takes no HTTP", () => {
    const endpoint = "http://127.0.0.1:3773/mcp";
    const context = acpMcpContext(
      {
        environmentId: EnvironmentId.make("environment"),
        threadId: ThreadId.make("thread"),
        providerSessionId: "session",
        providerInstanceId: ProviderInstanceId.make("fx"),
        endpoint,
        authorizationHeader: "Bearer session",
        browserToolsAvailable: false,
        tools: {
          servers: [
            {
              name: McpServerName.make("notes"),
              transport: {
                type: "http",
                url: `${endpoint}/up/notes`,
                headers: [{ name: "Authorization", value: "Bearer session", sensitive: true }],
              },
            },
          ],
          disabledSkills: [],
          fingerprint: "",
        },
      },
      { command: "/usr/bin/t3", entrypoint: undefined },
      true,
      undefined,
      undefined,
    );
    const bridged = context.servers.find((server) => server.name === "notes");
    expect(bridged).toMatchObject({
      command: "/usr/bin/t3",
      env: expect.arrayContaining([
        { name: "T3_ACP_MCP_ENDPOINT", value: `${endpoint}/up/notes` },
        { name: "T3_ACP_MCP_AUTHORIZATION", value: "Bearer session" },
      ]),
    });
    // An agent that takes HTTP gets the gateway address directly.
    expect(context.httpServers.find((server) => server.name === "notes")).toMatchObject({
      type: "http",
      url: `${endpoint}/up/notes`,
    });
  });
});

describe("acpUnnamedTextEndsInsideCode", () => {
  it("treats closed code and plain text as safe to split", () => {
    expect(acpUnnamedTextEndsInsideCode("Let me check `config.json`.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Use \\`escaped\\` ticks.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Here is the script:\n```bash\necho ok\n```\n")).toBe(
      false,
    );
    expect(acpUnnamedTextEndsInsideCode("I'll search **/*.ts for usages.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Checking")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("")).toBe(false);
  });
});

describe("acp per-turn usage backfill", () => {
  it("backfills PromptResponse cache metrics while preserving usage_update usedTokens", () => {
    const usageUpdate = { usedTokens: 12_000, maxTokens: 1_048_576 };
    // Multi-step turn billed 36k input (24k cached + 12k new) across tool steps,
    // while actual context window occupancy from usage_update is 12k.
    const turnUsage = acpPerTurnPromptUsage(
      {
        totalTokens: 36_600,
        inputTokens: 12_000,
        cachedReadTokens: 24_000,
        outputTokens: 600,
        thoughtTokens: 150,
      },
      false,
      "completed",
      true,
    );
    expect(turnUsage).toEqual({
      usageScope: "main_agent",
      usageStatus: "complete",
      hasSubagents: false,
      inputTokens: 36_000,
      cachedInputTokens: 24_000,
      outputTokens: 600,
      reasoningTokens: 150,
    });

    const mergedContextUsage = acpMergePerTurnContextUsage(usageUpdate, turnUsage);
    expect(mergedContextUsage).toEqual({
      usedTokens: 12_000,
      maxTokens: 1_048_576,
      inputTokens: 36_000,
      cachedInputTokens: 24_000,
      outputTokens: 600,
      reasoningOutputTokens: 150,
    });

    const turnSnapshot = acpPerTurnTokenUsageSnapshot(
      mergedContextUsage,
      turnUsage,
      "2026-12-13T10:00:00.000Z",
    );
    expect(turnSnapshot).toEqual({
      usedTokens: 12_000,
      maxTokens: 1_048_576,
      inputTokens: 36_000,
      cachedInputTokens: 24_000,
      outputTokens: 600,
      reasoningOutputTokens: 150,
      updatedAt: "2026-12-13T10:00:00.000Z",
    });

    // Without usage_update, PromptResponse totals must not be fabricated into usedTokens.
    expect(
      acpPerTurnTokenUsageSnapshot(null, turnUsage, "2026-12-13T10:00:00.000Z"),
    ).toBeUndefined();

    // A later turn without cachedInputTokens clears the previous turn's stale cache fields.
    const nextTurnUsage = acpPerTurnPromptUsage(
      { inputTokens: 8_000, outputTokens: 200, totalTokens: 8_200 },
      false,
      "completed",
      true,
    );
    expect(acpMergePerTurnContextUsage(mergedContextUsage, nextTurnUsage)).toEqual({
      usedTokens: 12_000,
      maxTokens: 1_048_576,
      inputTokens: 8_000,
      outputTokens: 200,
    });
  });
});
