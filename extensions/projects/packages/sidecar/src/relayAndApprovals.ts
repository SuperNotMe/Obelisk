/* oxlint-disable effecttsgo/global-date -- standalone non-Effect relay and runtime approval router */
import * as NodeCrypto from "node:crypto";

import type {
  DecisionCard,
  DecisionOption,
  DecisionQuestion,
  RespondDecisionRequest,
  ThreadRole,
} from "@t3-projects/contracts";

import { generateId, type ProjectsDb } from "./db.ts";
import { HttpError } from "./httpError.ts";
import type { T3BackendClient } from "./t3Client.ts";
import type { WakeEngine } from "./wakeEngine.ts";

export interface IncomingRuntimeRequest {
  readonly t3ThreadId: string;
  readonly requestId: string;
  readonly kind: string;
  /** True only when populated from a real waiting approval_request / user_input_request turn item. */
  readonly hasStructuredItem?: boolean;
  readonly supportsFeedback?: boolean;
  readonly userOnly?: boolean;
  readonly appName?: string | null;
  readonly prompt?: string | null;
  readonly reason?: string | null;
  readonly options?: readonly DecisionOption[];
  readonly questions?: readonly DecisionQuestion[];
}

export interface RelayAndApprovalsOptions {
  readonly db: ProjectsDb;
  readonly t3: T3BackendClient;
  readonly wakeEngine: WakeEngine;
  readonly nowMs?: () => number;
  readonly onChannelChanged?: (channelId: string, reason: string) => void;
}

const HEARTHBOT_COORD_SERVER = "hearthbot-coord";
const HEARTHBOT_WORKER_SERVER = "hearthbot-worker";
const VALID_APPROVAL_DECISIONS: ReadonlySet<string> = new Set([
  "accept",
  "acceptForSession",
  "acceptAlways",
  "decline",
  "cancel",
]);

/**
 * Match strictly on structured T3 approval_request turn item fields (`requestKind === "mcp-elicitation"`
 * and exact `appName`). Never match prompt substrings, which attackers or shell commands can forge.
 */
export function isAutoApprovedHearthbotRequest(
  role: ThreadRole,
  request: IncomingRuntimeRequest,
): boolean {
  if (request.hasStructuredItem !== true) return false;
  if (request.kind !== "mcp-elicitation") return false;
  const expectedApp = role === "coordinator" ? HEARTHBOT_COORD_SERVER : HEARTHBOT_WORKER_SERVER;
  return request.appName === expectedApp;
}

export class RelayAndApprovalsRouter {
  private readonly db: ProjectsDb;
  private readonly t3: T3BackendClient;
  private readonly wakeEngine: WakeEngine;
  private readonly nowMs: () => number;
  private readonly onChannelChanged?: (channelId: string, reason: string) => void;
  private readonly viewingThreads = new Set<string>();
  private readonly autoRespondedRequests = new Set<string>();
  private readonly supportsFeedbackByRequestId = new Map<string, boolean>();

  constructor(options: RelayAndApprovalsOptions) {
    this.db = options.db;
    this.t3 = options.t3;
    this.wakeEngine = options.wakeEngine;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.onChannelChanged = options.onChannelChanged;
  }

  private nowIso(): string {
    return new Date(this.nowMs()).toISOString();
  }

  setThreadViewing(threadId: string, viewing: boolean): void {
    if (viewing) {
      this.viewingThreads.add(threadId);
    } else {
      this.viewingThreads.delete(threadId);
    }
  }

  isUserViewingThread(threadId: string): boolean {
    return this.viewingThreads.has(threadId);
  }

  private async dispatchAutoApproval(
    request: IncomingRuntimeRequest,
    decision: "accept" | "decline",
    feedback?: string,
  ): Promise<void> {
    if (this.autoRespondedRequests.has(request.requestId)) return;
    this.autoRespondedRequests.add(request.requestId);
    const canSendFeedback =
      decision === "decline" &&
      Boolean(feedback?.trim()) &&
      (request.supportsFeedback === true ||
        this.supportsFeedbackByRequestId.get(request.requestId) === true);
    try {
      await this.t3.dispatchCommand({
        type: "runtime-request.respond",
        commandId: `rt:${request.requestId}:${NodeCrypto.randomUUID()}`,
        threadId: request.t3ThreadId,
        requestId: request.requestId,
        decision,
        ...(canSendFeedback && feedback ? { feedback } : {}),
      });
    } catch (error) {
      // Allow retry on reconnect if sending the response failed.
      this.autoRespondedRequests.delete(request.requestId);
      throw error;
    }
  }

  async handlePendingRuntimeRequest(request: IncomingRuntimeRequest): Promise<
    | { readonly action: "ignored" }
    | { readonly action: "waiting_for_item" }
    | {
        readonly action:
          | "coordinator_approved"
          | "coordinator_declined"
          | "worker_hearthbot_approved";
      }
    | { readonly action: "worker_decision_created"; readonly decision: DecisionCard }
    | { readonly action: "duplicate" }
  > {
    const thread = this.db.getThreadByT3ThreadId(request.t3ThreadId);
    if (!thread) return { action: "ignored" };
    if (request.supportsFeedback !== undefined) {
      this.supportsFeedbackByRequestId.set(request.requestId, request.supportsFeedback);
    }

    if (thread.role === "coordinator") {
      if (this.autoRespondedRequests.has(request.requestId)) {
        return { action: "duplicate" };
      }
      // Wait until the structured approval_request turn item arrives instead of blindly declining.
      if (request.hasStructuredItem !== true) {
        return { action: "waiting_for_item" };
      }
      const allowed = isAutoApprovedHearthbotRequest("coordinator", request);
      await this.dispatchAutoApproval(
        request,
        allowed ? "accept" : "decline",
        allowed
          ? undefined
          : "Coordinator operates in No-Hands mode. Only hearthbot-coord tools are permitted; delegate repository actions to a Worker thread.",
      );
      return { action: allowed ? "coordinator_approved" : "coordinator_declined" };
    }

    // Worker runtime request: auto-approve hearthbot-worker MCP elicitations so approval-required
    // workers do not spam users on every Hearthbot progress update.
    if (request.kind === "mcp-elicitation" && request.hasStructuredItem !== true) {
      return { action: "waiting_for_item" };
    }
    if (isAutoApprovedHearthbotRequest("worker", request)) {
      if (this.autoRespondedRequests.has(request.requestId)) {
        return { action: "duplicate" };
      }
      await this.dispatchAutoApproval(request, "accept");
      return { action: "worker_hearthbot_approved" };
    }

    // Wait for structured questions on user_input requests so answers map to real question IDs.
    if (request.kind === "user_input" && request.hasStructuredItem !== true) {
      return { action: "waiting_for_item" };
    }

    // Deduplicate by open runtime_request_id.
    const existing = this.db.getOpenDecisionByRuntimeRequestId(request.requestId);
    if (existing) return { action: "duplicate" };

    const nowIso = this.nowIso();
    const isUserInput = request.kind === "user_input";
    const questions =
      request.questions && request.questions.length > 0 ? request.questions : undefined;
    const firstQuestion = questions?.[0];

    const defaultOptions: readonly DecisionOption[] = isUserInput
      ? (firstQuestion?.options ?? [])
      : [
          { id: "accept", label: "Approve once", recommended: true },
          { id: "acceptForSession", label: "Approve for session" },
          { id: "decline", label: "Decline" },
        ];

    const title = isUserInput
      ? firstQuestion?.header?.trim() || `Input requested by ${thread.title}`
      : `Approval required (${request.kind})`;
    const question =
      firstQuestion?.question?.trim() ||
      request.prompt?.trim() ||
      request.reason?.trim() ||
      `Worker "${thread.title}" requires ${isUserInput ? "user input" : `${request.kind} approval`} to continue.`;

    const decision = this.db.createDecision({
      id: generateId("dec"),
      channelId: thread.channelId,
      threadId: thread.id,
      kind: "runtime_request",
      title,
      question,
      options: request.options?.length ? request.options : defaultOptions,
      ...(questions ? { questions } : {}),
      allowFreeform: true,
      blocking: true,
      runtimeRequestId: request.requestId,
      runtimeRequestKind: request.kind,
      userOnly: request.userOnly === true,
      nowIso,
    });

    this.db.updateThread(thread.id, {
      status: "needs_you",
      summaryLine: title,
      nowIso,
    });

    const channel = this.db.getChannel(thread.channelId);
    if (channel) {
      await this.wakeEngine.enqueueEvent({
        channelId: thread.channelId,
        targetThreadId: channel.coordinatorThreadId,
        eventType: "worker_runtime_request",
        payload: {
          threadId: thread.id,
          decisionId: decision.id,
          runtimeRequestId: request.requestId,
          requestKind: request.kind,
          userOnly: request.userOnly === true,
          userViewingThread: this.isUserViewingThread(thread.id),
          untrustedText: question,
        },
      });
    }

    this.onChannelChanged?.(thread.channelId, "runtime_request_created");
    return { action: "worker_decision_created", decision };
  }

  handleExternalRuntimeRequestResolution(
    t3ThreadId: string,
    requestId: string,
    externalStatus: "resolved" | "expired" | "cancelled",
  ): DecisionCard | null {
    this.autoRespondedRequests.delete(requestId);
    const existing = this.db.getOpenDecisionByRuntimeRequestId(requestId);
    if (!existing) return null;

    const nowIso = this.nowIso();
    const mappedStatus =
      externalStatus === "resolved"
        ? "answered"
        : externalStatus === "cancelled"
          ? "dismissed"
          : "expired";

    const resolved = this.db.resolveDecision(existing.id, {
      status: mappedStatus,
      nowIso,
    });

    const thread = existing.threadId
      ? this.db.getThread(existing.threadId)
      : this.db.getThreadByT3ThreadId(t3ThreadId);
    if (thread && thread.role === "worker" && thread.status === "needs_you") {
      const remaining = this.db.listOpenBlockingDecisionsForThread(thread.id);
      if (remaining.length === 0) {
        this.db.updateThread(thread.id, {
          status: "working",
          nowIso,
        });
      }
    }

    this.onChannelChanged?.(existing.channelId, `runtime_request_${externalStatus}`);
    return resolved;
  }

  private buildUserInputAnswers(
    decision: DecisionCard,
    input: RespondDecisionRequest,
  ): Record<string, string | readonly string[]> {
    const questions = decision.questions ?? [];

    if (input.answers !== undefined) {
      const entries = Object.entries(input.answers);
      if (entries.length === 0) {
        throw new Error("answers must include at least one question response.");
      }
      if (questions.length > 0) {
        const knownIds = new Set(questions.map((q) => q.id));
        for (const [key] of entries) {
          if (!knownIds.has(key)) {
            throw new Error(`Unknown question id "${key}" in answers.`);
          }
        }
      }
      return { ...input.answers };
    }

    if (questions.length === 1) {
      const onlyQuestion = questions[0]!;
      const value = input.text ?? input.optionId;
      if (value === undefined) {
        throw new Error(`Provide text, optionId, or answers["${onlyQuestion.id}"].`);
      }
      return {
        [onlyQuestion.id]: onlyQuestion.multiSelect ? [value] : value,
      };
    }

    if (questions.length > 1) {
      throw new Error(
        `Multi-question user_input request requires answers keyed by question ids: ${questions.map((q) => q.id).join(", ")}.`,
      );
    }

    throw new Error("user_input response requires answers keyed by real question id.");
  }

  async respondToDecision(
    decisionId: string,
    input: RespondDecisionRequest,
  ): Promise<DecisionCard> {
    const decision = this.db.getDecision(decisionId);
    if (!decision) {
      throw new HttpError(404, `Decision ${decisionId} not found.`);
    }

    const nowMs = this.nowMs();
    const nowIso = this.nowIso();
    const thread = decision.threadId ? this.db.getThread(decision.threadId) : null;

    if (input.dismiss === true) {
      if (decision.kind !== "agent_decision") {
        throw new HttpError(
          400,
          "Only agent_decision cards can be dismissed; runtime_request decisions must be approved or declined.",
        );
      }

      const resolved = this.db.runInTransaction(() => {
        const result = this.db.resolveDecisionIfOpen(decision.id, {
          status: "dismissed",
          selectedOptionId: null,
          answerText: null,
          nowIso,
        });
        if (!result.updated || !result.decision) {
          throw new HttpError(
            409,
            `Decision ${decisionId} is already ${result.decision?.status ?? "closed"}.`,
          );
        }

        const latestThread = decision.threadId ? this.db.getThread(decision.threadId) : null;
        if (latestThread && latestThread.role === "worker") {
          const remainingOpen = this.db.listOpenBlockingDecisionsForThread(latestThread.id);
          if (remainingOpen.length === 0 && latestThread.status === "needs_you") {
            this.db.updateThread(latestThread.id, {
              status: "working",
              nowIso,
            });
          }
        }

        this.db.updateChannelThreadUserActivity(decision.channelId, nowMs, nowIso);
        this.db.resetConsecutiveAutoWakes(decision.channelId, nowIso);
        return result.decision;
      });

      const targetThreadId =
        thread?.id ?? this.db.getChannel(decision.channelId)?.coordinatorThreadId ?? null;
      if (targetThreadId) {
        const target = this.db.getThread(targetThreadId);
        await this.wakeEngine.enqueueEvent({
          channelId: decision.channelId,
          targetThreadId,
          eventType: "decision_dismissed",
          isUserInitiated: target?.role === "coordinator",
          payload: {
            decisionId: resolved.id,
            title: resolved.title,
            question: resolved.question,
            guidance:
              "User dismissed this decision. Proceed using your own judgment and do not ask this question again. If you cannot continue, explain why using update_thread.",
          },
        });
      }

      this.onChannelChanged?.(decision.channelId, "decision_dismissed");
      return resolved;
    }

    if (decision.status !== "open") {
      throw new HttpError(409, `Decision ${decisionId} is already ${decision.status}.`);
    }

    let resolvedOptionId: string | null = input.optionId ?? input.decision ?? null;
    let resolvedAnswerText: string | null = input.text ?? null;

    if (decision.kind === "runtime_request" && decision.runtimeRequestId && thread) {
      const commandId = `rt-ans:${decision.id}:${NodeCrypto.randomUUID()}`;
      const isUserInput = decision.runtimeRequestKind === "user_input";

      if (isUserInput) {
        const answers = this.buildUserInputAnswers(decision, input);
        await this.t3.dispatchCommand({
          type: "runtime-request.respond",
          commandId,
          threadId: thread.t3ThreadId,
          requestId: decision.runtimeRequestId,
          answers,
        });
        if (resolvedAnswerText === null) {
          resolvedAnswerText = JSON.stringify(answers);
        }
      } else {
        const candidate = input.decision ?? input.optionId;
        if (!candidate || !VALID_APPROVAL_DECISIONS.has(candidate)) {
          throw new HttpError(
            400,
            "Invalid runtime approval response: specify a valid decision (accept, acceptForSession, decline, or cancel).",
          );
        }
        const canSendFeedback =
          candidate === "decline" &&
          Boolean(input.text?.trim()) &&
          this.supportsFeedbackByRequestId.get(decision.runtimeRequestId) === true;
        await this.t3.dispatchCommand({
          type: "runtime-request.respond",
          commandId,
          threadId: thread.t3ThreadId,
          requestId: decision.runtimeRequestId,
          decision: candidate,
          ...(canSendFeedback && input.text ? { feedback: input.text } : {}),
        });
        this.supportsFeedbackByRequestId.delete(decision.runtimeRequestId);
        resolvedOptionId = candidate;
      }
    }

    const resolved = this.db.runInTransaction(() => {
      const result = this.db.resolveDecisionIfOpen(decision.id, {
        status: "answered",
        selectedOptionId: resolvedOptionId,
        answerText: resolvedAnswerText,
        nowIso,
      });
      if (!result.updated || !result.decision) {
        throw new HttpError(
          409,
          `Decision ${decisionId} is already ${result.decision?.status ?? "closed"}.`,
        );
      }

      const latestThread = decision.threadId ? this.db.getThread(decision.threadId) : null;
      if (latestThread && latestThread.role === "worker") {
        const remainingOpen = this.db.listOpenBlockingDecisionsForThread(latestThread.id);
        if (remainingOpen.length === 0 && latestThread.status === "needs_you") {
          this.db.updateThread(latestThread.id, {
            status: "working",
            nowIso,
          });
        }
      }

      this.db.updateChannelThreadUserActivity(decision.channelId, nowMs, nowIso);
      this.db.resetConsecutiveAutoWakes(decision.channelId, nowIso);
      return result.decision;
    });

    if (decision.kind === "agent_decision") {
      const targetThreadId =
        thread?.id ?? this.db.getChannel(decision.channelId)?.coordinatorThreadId ?? null;
      if (targetThreadId) {
        const target = this.db.getThread(targetThreadId);
        await this.wakeEngine.enqueueEvent({
          channelId: decision.channelId,
          targetThreadId,
          eventType: "decision_answered",
          isUserInitiated: target?.role === "coordinator",
          payload: {
            decisionId: resolved.id,
            title: resolved.title,
            selectedOptionId: resolved.selectedOptionId,
            answerText: resolved.answerText,
          },
        });
      }
    }

    this.onChannelChanged?.(decision.channelId, "decision_answered");
    return resolved;
  }
}
