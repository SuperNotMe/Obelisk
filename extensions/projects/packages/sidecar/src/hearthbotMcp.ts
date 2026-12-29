/* oxlint-disable effecttsgo/global-date -- standalone non-Effect Hearthbot 8-tool MCP service */
import {
  isToolAllowedForRole,
  listToolsForRole,
  validateAskDecisionInput,
  validateNoReplyNeededInput,
  validatePostMessageInput,
  validateReadChannelMessagesInput,
  validateReadThreadInput,
  validateSendToThreadInput,
  validateStartThreadInput,
  validateUpdateThreadInput,
  type ManagedThread,
  type MessageThreadLink,
  type ModelSelectionRef,
  type ThreadRole,
  type WorkspaceMode,
} from "@t3-projects/contracts";

import { generateId, type ProjectsDb } from "./db.ts";
import type { RelayAndApprovalsRouter } from "./relayAndApprovals.ts";
import type { WakeEngine } from "./wakeEngine.ts";

export interface StartWorkerThreadRequest {
  readonly channelId: string;
  readonly title: string;
  readonly goal: string;
  readonly sourceUserMessageIds: readonly string[];
  readonly workspaceMode: WorkspaceMode;
  readonly modelOverride?: ModelSelectionRef;
  readonly initialChecklist?: readonly {
    readonly id: string;
    readonly text: string;
    readonly done: boolean;
  }[];
}

export interface HearthbotMcpOptions {
  readonly db: ProjectsDb;
  readonly wakeEngine: WakeEngine;
  readonly relay: RelayAndApprovalsRouter;
  readonly nowMs?: () => number;
  readonly startWorkerThread: (input: StartWorkerThreadRequest) => Promise<ManagedThread>;
  readonly onChannelChanged?: (channelId: string, reason: string) => void;
}

export interface HearthbotToolCallContext {
  readonly t3ThreadId: string;
  readonly role: ThreadRole;
}

export type HearthbotToolCallResult =
  | { readonly ok: true; readonly result: unknown }
  | { readonly ok: false; readonly error: string };

export class HearthbotMcpService {
  private readonly db: ProjectsDb;
  private readonly wakeEngine: WakeEngine;
  private readonly relay: RelayAndApprovalsRouter;
  private readonly nowMs: () => number;
  private readonly startWorkerThread: HearthbotMcpOptions["startWorkerThread"];
  private readonly onChannelChanged?: (channelId: string, reason: string) => void;

  constructor(options: HearthbotMcpOptions) {
    this.db = options.db;
    this.wakeEngine = options.wakeEngine;
    this.relay = options.relay;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.startWorkerThread = options.startWorkerThread;
    this.onChannelChanged = options.onChannelChanged;
  }

  private nowIso(): string {
    return new Date(this.nowMs()).toISOString();
  }

  private inferReportedThreadIdsFromWake(
    channelId: string,
    payloadJson: string,
  ): readonly string[] {
    let parsed: unknown;
    try {
      parsed = JSON.parse(payloadJson);
    } catch {
      return [];
    }
    if (!parsed || typeof parsed !== "object") return [];
    const events = (parsed as { readonly events?: unknown }).events;
    if (!Array.isArray(events)) return [];

    const inferredIds: string[] = [];
    const seen = new Set<string>();
    for (const rawEvent of events) {
      if (!rawEvent || typeof rawEvent !== "object") continue;
      const ev = rawEvent as Record<string, unknown>;
      if (ev.type === "user_message") {
        return [];
      }
      if (typeof ev.threadId === "string" && ev.threadId.trim().length > 0) {
        const candidateId = ev.threadId.trim();
        if (seen.has(candidateId)) continue;
        const worker = this.db.getThread(candidateId);
        if (worker && worker.channelId === channelId && worker.role === "worker") {
          seen.add(candidateId);
          inferredIds.push(candidateId);
        }
      }
    }
    return inferredIds;
  }

  private resolveCoordinatorMessageLinks(
    coordThread: ManagedThread,
    aboutThreadIds: readonly string[] | undefined,
  ): {
    readonly threadLinks: readonly MessageThreadLink[];
    readonly usedInferredReported: boolean;
    readonly stripInferredMessageId: string | null;
  } {
    const activeWake = this.db.getActiveWakeByThread(coordThread.id);
    const links: MessageThreadLink[] = [];
    const seen = new Set<string>();
    const pushLink = (threadId: string, kind: "dispatched" | "reported") => {
      const key = `${kind}:${threadId}`;
      if (seen.has(key)) return;
      seen.add(key);
      links.push({ threadId, kind });
    };

    let usedInferredReported = false;
    let stripInferredMessageId: string | null = null;

    if (activeWake && activeWake.postedMessageCount >= 1 && activeWake.inferredReportedMessageId) {
      stripInferredMessageId = activeWake.inferredReportedMessageId;
    }

    if (aboutThreadIds !== undefined) {
      for (const rawId of aboutThreadIds) {
        const worker = this.db.getThread(rawId);
        if (worker && worker.channelId === coordThread.channelId && worker.role === "worker") {
          pushLink(worker.id, "reported");
        }
      }
    } else if (activeWake && activeWake.postedMessageCount === 0) {
      const inferred = this.inferReportedThreadIdsFromWake(
        coordThread.channelId,
        activeWake.payloadJson,
      );
      if (inferred.length > 0) {
        usedInferredReported = true;
        for (const workerId of inferred) {
          pushLink(workerId, "reported");
        }
      }
    }

    if (activeWake && activeWake.pendingDispatchedThreadIds.length > 0) {
      for (const workerId of activeWake.pendingDispatchedThreadIds) {
        pushLink(workerId, "dispatched");
      }
    }

    return {
      threadLinks: links,
      usedInferredReported,
      stripInferredMessageId,
    };
  }

  listTools(role: ThreadRole): readonly {
    readonly name: string;
    readonly description: string;
    readonly inputSchema: Record<string, unknown>;
  }[] {
    return listToolsForRole(role).map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    }));
  }

  async callTool(
    ctx: HearthbotToolCallContext,
    name: string,
    rawArgs: unknown,
  ): Promise<HearthbotToolCallResult> {
    if (!ctx.t3ThreadId) {
      return {
        ok: false,
        error: "Missing T3CODE_THREAD_ID header; cannot resolve calling thread.",
      };
    }

    const thread = this.db.getThreadByT3ThreadId(ctx.t3ThreadId);
    if (!thread) {
      return {
        ok: false,
        error: `Thread ${ctx.t3ThreadId} is not a managed T3 Projects thread.`,
      };
    }

    if (thread.role !== ctx.role) {
      return {
        ok: false,
        error: `Role mismatch: thread ${thread.id} has role '${thread.role}', not '${ctx.role}'.`,
      };
    }

    if (!isToolAllowedForRole(name, thread.role)) {
      return {
        ok: false,
        error: `Tool '${name}' is not permitted for role '${thread.role}'.`,
      };
    }

    const nowIso = this.nowIso();

    switch (name) {
      case "post_message": {
        const parsed = validatePostMessageInput(rawArgs);
        if (!parsed.ok) return { ok: false, error: parsed.error };
        const input = parsed.value;

        if (thread.role === "coordinator") {
          const linkResolution = this.resolveCoordinatorMessageLinks(
            thread,
            input.about_thread_ids,
          );
          if (linkResolution.stripInferredMessageId) {
            const prevMsg = this.db.getMessage(linkResolution.stripInferredMessageId);
            if (prevMsg?.threadLinks) {
              this.db.updateMessageThreadLinks(
                prevMsg.id,
                prevMsg.threadLinks.filter((link) => link.kind !== "reported"),
              );
            }
          }

          const message = this.db.addMessage({
            channelId: thread.channelId,
            scope: "channel",
            threadId: null,
            author: "coordinator",
            content: input.content,
            outputs: input.outputs ?? [],
            ...(linkResolution.threadLinks.length > 0
              ? { threadLinks: linkResolution.threadLinks }
              : {}),
            nowIso,
          });
          this.db.recordActiveWakePostedMessage(thread.id, message.id, {
            clearPendingDispatched: true,
            setInferredReportedMessageId: linkResolution.usedInferredReported ? message.id : null,
          });
          if (input.notify || (input.outputs && input.outputs.length > 0)) {
            this.db.setChannelUnreadDeliverable(thread.channelId, true, nowIso);
          }
          if (input.last_message) {
            this.wakeEngine.handlePostMessageClose(thread);
          }
          this.onChannelChanged?.(thread.channelId, "coordinator_message");
          return {
            ok: true,
            result: {
              messageId: message.id,
              closedWake: Boolean(input.last_message),
            },
          };
        }

        // Worker posting to its own thread wakes the Coordinator.
        const message = this.db.addMessage({
          channelId: thread.channelId,
          scope: "thread",
          threadId: thread.id,
          author: "worker",
          content: input.content,
          outputs: input.outputs ?? [],
          nowIso,
        });
        if (input.last_message) {
          this.wakeEngine.handlePostMessageClose(thread);
        }
        const channel = this.db.getChannel(thread.channelId);
        if (channel) {
          await this.wakeEngine.enqueueEvent({
            channelId: thread.channelId,
            targetThreadId: channel.coordinatorThreadId,
            eventType: "thread_message",
            payload: {
              threadId: thread.id,
              messageId: message.id,
              title: thread.title,
              userViewingThread: this.relay.isUserViewingThread(thread.id),
              notify: Boolean(input.notify),
              outputs: input.outputs ?? [],
              untrustedText: input.content,
            },
          });
        }
        this.onChannelChanged?.(thread.channelId, "worker_message");
        return {
          ok: true,
          result: {
            messageId: message.id,
            closedWake: Boolean(input.last_message),
          },
        };
      }

      case "no_reply_needed": {
        const parsed = validateNoReplyNeededInput(rawArgs);
        if (!parsed.ok) return { ok: false, error: parsed.error };
        const result = this.wakeEngine.handleNoReplyNeeded(thread, parsed.value.reason);
        if (!result.ok) {
          return { ok: false, error: result.error ?? "no_reply_needed rejected." };
        }
        return {
          ok: true,
          result: {
            closedWake: true,
            reason: parsed.value.reason,
            ...(result.quietScheduledAt !== undefined
              ? { quietScheduledAt: result.quietScheduledAt }
              : {}),
            ...(result.timeLimitScheduledAt !== undefined
              ? { timeLimitScheduledAt: result.timeLimitScheduledAt }
              : {}),
          },
        };
      }

      case "ask_decision": {
        const parsed = validateAskDecisionInput(rawArgs);
        if (!parsed.ok) return { ok: false, error: parsed.error };
        const input = parsed.value;

        const decision = this.db.createDecision({
          id: generateId("dec"),
          channelId: thread.channelId,
          threadId: thread.role === "worker" ? thread.id : null,
          kind: "agent_decision",
          title: input.title,
          question: input.question,
          options: input.options,
          allowFreeform: input.allow_freeform ?? true,
          blocking: input.blocking,
          nowIso,
        });

        if (input.blocking && thread.role === "worker") {
          this.db.updateThread(thread.id, {
            status: "needs_you",
            summaryLine: input.title,
            nowIso,
          });
        }

        if (thread.role === "worker") {
          const channel = this.db.getChannel(thread.channelId);
          if (channel) {
            await this.wakeEngine.enqueueEvent({
              channelId: thread.channelId,
              targetThreadId: channel.coordinatorThreadId,
              eventType: "worker_decision",
              payload: {
                threadId: thread.id,
                decisionId: decision.id,
                title: input.title,
                blocking: input.blocking,
                userViewingThread: this.relay.isUserViewingThread(thread.id),
                untrustedText: input.question,
              },
            });
          }
        }

        this.onChannelChanged?.(thread.channelId, "decision_created");
        return {
          ok: true,
          result: {
            decisionId: decision.id,
            status: decision.status,
            blocking: decision.blocking,
          },
        };
      }

      case "update_thread": {
        const parsed = validateUpdateThreadInput(rawArgs);
        if (!parsed.ok) return { ok: false, error: parsed.error };
        const input = parsed.value;

        let targetThreadId = thread.id;
        if (thread.role === "worker") {
          if (input.thread_id && input.thread_id !== thread.id) {
            return {
              ok: false,
              error: "Workers can only update their own thread.",
            };
          }
        } else {
          if (!input.thread_id) {
            return {
              ok: false,
              error: "Coordinator must specify thread_id when calling update_thread.",
            };
          }
          const target = this.db.getThread(input.thread_id);
          if (!target || target.channelId !== thread.channelId || target.role !== "worker") {
            return {
              ok: false,
              error: `Worker thread ${input.thread_id} not found in this channel.`,
            };
          }
          targetThreadId = target.id;
        }

        const updated = this.db.updateThread(targetThreadId, {
          status: input.status,
          summaryLine: input.summary_line,
          ...(input.checklist !== undefined ? { checklist: input.checklist } : {}),
          ...(input.active_pr_ref !== undefined ? { activePrRef: input.active_pr_ref } : {}),
          nowIso,
        });
        if (!updated) {
          return { ok: false, error: `Thread ${targetThreadId} not found.` };
        }

        if (input.status === "done") {
          this.db.expireOpenDecisionsForThread(targetThreadId, nowIso);
        }

        // Invariant: update_thread refreshes Overview in place and NEVER wakes the Coordinator.
        this.onChannelChanged?.(thread.channelId, "thread_updated");
        return {
          ok: true,
          result: {
            threadId: updated.id,
            status: updated.status,
            summaryLine: updated.summaryLine,
            checklistCount: updated.checklist.length,
            activePrRef: updated.activePrRef,
          },
        };
      }

      case "start_thread": {
        const parsed = validateStartThreadInput(rawArgs);
        if (!parsed.ok) return { ok: false, error: parsed.error };
        const input = parsed.value;

        const channel = this.db.getChannel(thread.channelId);
        if (!channel) {
          return { ok: false, error: `Channel ${thread.channelId} not found.` };
        }
        if (channel.pausedAt !== null) {
          return {
            ok: false,
            error: "Channel is paused; cannot start new worker threads while paused.",
          };
        }
        if (channel.archivedAt !== null) {
          return {
            ok: false,
            error: "Channel is archived; cannot start new worker threads.",
          };
        }

        const created = await this.startWorkerThread({
          channelId: thread.channelId,
          title: input.title,
          goal: input.goal,
          sourceUserMessageIds: input.source_user_message_ids,
          workspaceMode: input.workspace_mode ?? "worktree",
          ...(input.model_override ? { modelOverride: input.model_override } : {}),
          ...(input.initial_checklist ? { initialChecklist: input.initial_checklist } : {}),
        });
        this.db.appendActiveWakeDispatchedThread(thread.id, created.id);

        return {
          ok: true,
          result: {
            threadId: created.id,
            t3ThreadId: created.t3ThreadId,
            status: created.status,
            originalUserIntents: created.originalUserIntents,
          },
        };
      }

      case "send_to_thread": {
        const parsed = validateSendToThreadInput(rawArgs);
        if (!parsed.ok) return { ok: false, error: parsed.error };
        const input = parsed.value;

        const target = this.db.getThread(input.thread_id);
        if (!target || target.channelId !== thread.channelId || target.role !== "worker") {
          return {
            ok: false,
            error: `Worker thread ${input.thread_id} not found in this channel.`,
          };
        }

        if (input.source_user_message_ids && input.source_user_message_ids.length > 0) {
          this.db.updateThread(target.id, {
            appendSourceUserMessageIds: input.source_user_message_ids,
            nowIso,
          });
        }

        const relayMessage = this.db.addMessage({
          channelId: thread.channelId,
          scope: "thread",
          threadId: target.id,
          author: "coordinator",
          content: input.message,
          nowIso,
        });

        const intents = input.source_user_message_ids?.length
          ? this.db.getOriginalUserIntents(thread.channelId, input.source_user_message_ids)
          : target.originalUserIntents;

        const enqueueResult = await this.wakeEngine.enqueueEvent({
          channelId: thread.channelId,
          targetThreadId: target.id,
          eventType: "coordinator_relay",
          payload: {
            messageId: relayMessage.id,
            message: input.message,
            originalUserIntents: intents,
          },
        });
        this.db.appendActiveWakeDispatchedThread(thread.id, target.id);

        return {
          ok: true,
          result: {
            threadId: target.id,
            messageId: relayMessage.id,
            wakeId: enqueueResult.wakeId,
          },
        };
      }

      case "read_thread": {
        const parsed = validateReadThreadInput(rawArgs);
        if (!parsed.ok) return { ok: false, error: parsed.error };
        const input = parsed.value;

        const target = this.db.getThread(input.thread_id);
        if (!target || target.channelId !== thread.channelId) {
          return {
            ok: false,
            error: `Thread ${input.thread_id} not found in this channel.`,
          };
        }

        const messages = this.db.listThreadMessages(target.id, input.limit ?? 50);
        const decisions = this.db
          .listDecisionsForChannel(thread.channelId)
          .filter((dec) => dec.threadId === target.id);

        return {
          ok: true,
          result: {
            thread: {
              id: target.id,
              t3ThreadId: target.t3ThreadId,
              title: target.title,
              goal: target.goal,
              status: target.status,
              summaryLine: target.summaryLine,
              checklist: target.checklist,
              activePrRef: target.activePrRef,
              lastError: target.lastError,
              originalUserIntents: target.originalUserIntents,
            },
            decisions,
            messages,
          },
        };
      }

      case "read_channel_messages": {
        const parsed = validateReadChannelMessagesInput(rawArgs);
        if (!parsed.ok) return { ok: false, error: parsed.error };
        const input = parsed.value;
        const limit = input.limit ?? 30;
        const messages = input.around_message_id
          ? this.db.listChannelMessagesAround(thread.channelId, input.around_message_id, limit)
          : this.db.listChannelMessages(thread.channelId, limit);

        return {
          ok: true,
          result: {
            channelId: thread.channelId,
            messages,
          },
        };
      }

      default:
        return { ok: false, error: `Unknown tool '${name}'.` };
    }
  }
}
