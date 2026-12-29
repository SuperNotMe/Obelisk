import type {
  ChannelUsageBreakdown,
  ChannelUsageResponse,
  ChannelUsageRow,
  ProjectMessage,
} from "@t3-projects/contracts";

import type { ProjectsDb } from "./db.ts";
import { HttpError } from "./httpError.ts";
import type { T3BackendClient, T3ProviderTurnSummary } from "./t3Client.ts";

const IN_PROGRESS_TURN_STATUSES: ReadonlySet<string> = new Set(["pending", "running"]);

interface TurnAccumulation {
  tokens: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  uncachedInput: number;
  inputWithCacheWrite: number;
  countedTurns: number;
  missingTurns: number;
  partialTurns: number;
  allHaveCacheRead: boolean;
  allHaveCacheWrite: boolean;
}

function makeAccumulation(): TurnAccumulation {
  return {
    tokens: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    uncachedInput: 0,
    inputWithCacheWrite: 0,
    countedTurns: 0,
    missingTurns: 0,
    partialTurns: 0,
    allHaveCacheRead: true,
    allHaveCacheWrite: true,
  };
}

function accumulateProviderTurns(
  acc: TurnAccumulation,
  turns: readonly T3ProviderTurnSummary[],
): void {
  for (const turn of turns) {
    if (IN_PROGRESS_TURN_STATUSES.has(turn.status)) continue;

    const usage = turn.turnTokenUsage;
    if (usage?.localCommand === true) continue;

    if (!usage || usage.usageStatus === "unavailable") {
      acc.missingTurns += 1;
      continue;
    }

    if (usage.usageStatus === "partial") {
      acc.partialTurns += 1;
      if (usage.inputTokens === undefined && usage.outputTokens === undefined) {
        acc.missingTurns += 1;
        continue;
      }
    }

    const inputTokens = Math.max(0, usage.inputTokens ?? 0);
    const outputTokens = Math.max(0, usage.outputTokens ?? 0);
    const hasCacheRead = typeof usage.cachedInputTokens === "number";
    const hasCacheWrite = typeof usage.cacheCreationTokens === "number";

    const cacheRead = hasCacheRead
      ? Math.min(inputTokens, Math.max(0, usage.cachedInputTokens!))
      : 0;
    const cacheWrite = hasCacheWrite
      ? Math.min(Math.max(0, inputTokens - cacheRead), Math.max(0, usage.cacheCreationTokens!))
      : 0;
    const uncachedInput = Math.max(0, inputTokens - cacheRead - cacheWrite);
    const inputWithCacheWrite = Math.max(0, inputTokens - cacheRead);

    acc.countedTurns += 1;
    acc.input += inputTokens;
    acc.output += outputTokens;
    acc.tokens += inputTokens + outputTokens;
    acc.cacheRead += cacheRead;
    acc.cacheWrite += cacheWrite;
    acc.uncachedInput += uncachedInput;
    acc.inputWithCacheWrite += inputWithCacheWrite;
    if (!hasCacheRead) acc.allHaveCacheRead = false;
    if (!hasCacheWrite) acc.allHaveCacheWrite = false;
  }
}

function mergeAccumulation(target: TurnAccumulation, source: TurnAccumulation): void {
  if (source.countedTurns > 0) {
    if (!source.allHaveCacheRead) target.allHaveCacheRead = false;
    if (!source.allHaveCacheWrite) target.allHaveCacheWrite = false;
  }
  target.tokens += source.tokens;
  target.input += source.input;
  target.output += source.output;
  target.cacheRead += source.cacheRead;
  target.cacheWrite += source.cacheWrite;
  target.uncachedInput += source.uncachedInput;
  target.inputWithCacheWrite += source.inputWithCacheWrite;
  target.countedTurns += source.countedTurns;
  target.missingTurns += source.missingTurns;
  target.partialTurns += source.partialTurns;
}

function buildBreakdown(acc: TurnAccumulation): ChannelUsageBreakdown {
  if (acc.countedTurns === 0 || acc.tokens === 0) {
    return { mode: "none" };
  }
  if (acc.allHaveCacheRead && acc.allHaveCacheWrite) {
    return {
      mode: "four",
      uncachedInput: acc.uncachedInput,
      cacheWrite: acc.cacheWrite,
      cacheRead: acc.cacheRead,
      output: acc.output,
    };
  }
  if (acc.allHaveCacheRead) {
    return {
      mode: "three",
      inputWithCacheWrite: acc.inputWithCacheWrite,
      cacheRead: acc.cacheRead,
      output: acc.output,
    };
  }
  return {
    mode: "two",
    input: acc.input,
    output: acc.output,
  };
}

function collectUniqueOutputTitles(messages: readonly ProjectMessage[]): readonly string[] {
  const seen = new Set<string>();
  const titles: string[] = [];
  for (const msg of messages) {
    for (const out of msg.outputs) {
      if (!seen.has(out.title)) {
        seen.add(out.title);
        titles.push(out.title);
      }
    }
  }
  return titles;
}

export async function computeChannelUsage(
  db: ProjectsDb,
  t3: T3BackendClient,
  channelId: string,
): Promise<ChannelUsageResponse> {
  const channel = db.getChannel(channelId);
  if (!channel) {
    throw new HttpError(404, `Channel ${channelId} not found.`);
  }
  const coordinator = db.getThread(channel.coordinatorThreadId);
  if (!coordinator) {
    throw new HttpError(404, `Coordinator thread for channel ${channelId} not found.`);
  }

  const workers = db.listThreadsForChannel(channelId, "worker");
  const retiredCoordT3Ids = db.listRetiredCoordinatorT3ThreadIds(channelId);
  const coordT3Ids = [...new Set([coordinator.t3ThreadId, ...retiredCoordT3Ids])];

  const allT3ThreadIds = [
    ...new Set([...coordT3Ids, ...workers.map((worker) => worker.t3ThreadId)]),
  ];

  const settled = await Promise.allSettled(
    allT3ThreadIds.map(async (t3ThreadId) => ({
      t3ThreadId,
      projection: await t3.getThreadProjection(t3ThreadId, { fields: ["providerTurns"] }),
    })),
  );

  const turnsByT3Id = new Map<string, readonly T3ProviderTurnSummary[]>();
  let anyFetchFailed = false;
  for (const result of settled) {
    if (result.status === "fulfilled") {
      turnsByT3Id.set(result.value.t3ThreadId, result.value.projection.providerTurns ?? []);
    } else {
      anyFetchFailed = true;
    }
  }

  if (allT3ThreadIds.length > 0 && turnsByT3Id.size === 0) {
    throw new HttpError(503, "Unable to fetch thread usage from T3 server.");
  }

  const totalAcc = makeAccumulation();
  const coordAcc = makeAccumulation();
  for (const t3Id of coordT3Ids) {
    const turns = turnsByT3Id.get(t3Id);
    if (turns) accumulateProviderTurns(coordAcc, turns);
  }
  mergeAccumulation(totalAcc, coordAcc);

  const coordMessages = db
    .listChannelMessages(channelId, 500)
    .filter((msg) => msg.author === "coordinator");

  const rawRows: {
    readonly kind: "coordinator" | "thread";
    readonly threadId: string | null;
    readonly title: string;
    readonly outputs: readonly string[];
    readonly tokens: number;
    readonly missingTurns: number;
    readonly partialTurns: number;
  }[] = [
    {
      kind: "coordinator",
      threadId: coordinator.id,
      title: "Coordinator",
      outputs: collectUniqueOutputTitles(coordMessages),
      tokens: coordAcc.tokens,
      missingTurns: coordAcc.missingTurns,
      partialTurns: coordAcc.partialTurns,
    },
  ];

  for (const worker of workers) {
    const workerAcc = makeAccumulation();
    const turns = turnsByT3Id.get(worker.t3ThreadId);
    if (turns) accumulateProviderTurns(workerAcc, turns);
    mergeAccumulation(totalAcc, workerAcc);
    rawRows.push({
      kind: "thread",
      threadId: worker.id,
      title: worker.title,
      outputs: collectUniqueOutputTitles(db.listThreadMessages(worker.id, 500)),
      tokens: workerAcc.tokens,
      missingTurns: workerAcc.missingTurns,
      partialTurns: workerAcc.partialTurns,
    });
  }

  const totalTokens = totalAcc.tokens;
  const rows: ChannelUsageRow[] = rawRows
    .map((row) => ({
      ...row,
      share: totalTokens > 0 ? row.tokens / totalTokens : 0,
    }))
    .sort((a, b) => {
      if (b.tokens !== a.tokens) return b.tokens - a.tokens;
      if (a.kind === "coordinator" && b.kind !== "coordinator") return -1;
      if (b.kind === "coordinator" && a.kind !== "coordinator") return 1;
      return a.title.localeCompare(b.title);
    });

  return {
    channelId,
    totalTokens,
    isAtLeast: totalAcc.partialTurns > 0 || anyFetchFailed,
    missingTurns: totalAcc.missingTurns,
    partialTurns: totalAcc.partialTurns,
    breakdown: buildBreakdown(totalAcc),
    rows,
  };
}
