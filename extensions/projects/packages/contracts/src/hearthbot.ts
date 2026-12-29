import type {
  ChecklistItem,
  DecisionOption,
  ModelSelectionRef,
  NoReplyReason,
  OutputRef,
  ThreadRole,
  ThreadStatus,
  WorkspaceMode,
} from "./domain.ts";

export const HEARTHBOT_TOOL_NAMES = [
  "post_message",
  "no_reply_needed",
  "ask_decision",
  "update_thread",
  "start_thread",
  "send_to_thread",
  "read_thread",
  "read_channel_messages",
] as const;

export type HearthbotToolName = (typeof HEARTHBOT_TOOL_NAMES)[number];

export interface McpToolSchema {
  readonly name: HearthbotToolName;
  readonly description: string;
  readonly roles: readonly ThreadRole[];
  readonly inputSchema: Record<string, unknown>;
}

export interface PostMessageInput {
  readonly content: string;
  readonly last_message?: boolean;
  readonly notify?: boolean;
  readonly outputs?: readonly OutputRef[];
  readonly about_thread_ids?: readonly string[];
}

export interface NoReplyNeededInput {
  readonly reason: NoReplyReason;
}

export interface AskDecisionInput {
  readonly title: string;
  readonly question: string;
  readonly options: readonly DecisionOption[];
  readonly allow_freeform?: boolean;
  readonly blocking: boolean;
}

export interface UpdateThreadInput {
  readonly thread_id?: string;
  readonly status: ThreadStatus;
  readonly summary_line: string;
  readonly checklist?: readonly ChecklistItem[];
  readonly active_pr_ref?: string | null;
}

export interface StartThreadInput {
  readonly title: string;
  readonly goal: string;
  readonly source_user_message_ids: readonly string[];
  readonly workspace_mode?: WorkspaceMode;
  readonly model_override?: ModelSelectionRef;
  readonly initial_checklist?: readonly ChecklistItem[];
}

export interface SendToThreadInput {
  readonly thread_id: string;
  readonly message: string;
  readonly source_user_message_ids?: readonly string[];
}

export interface ReadThreadInput {
  readonly thread_id: string;
  readonly limit?: number;
}

export interface ReadChannelMessagesInput {
  readonly around_message_id?: string;
  readonly limit?: number;
}

export const HEARTHBOT_TOOLS: readonly McpToolSchema[] = [
  {
    name: "post_message",
    description:
      "Post a visible message. Coordinators post to the main channel conversation; workers post to their thread and wake the coordinator. Set last_message=true to close the current wake.",
    roles: ["coordinator", "worker"],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["content"],
      properties: {
        content: { type: "string", minLength: 1, description: "Markdown message content." },
        last_message: {
          type: "boolean",
          description: "Set true when this message completes the current wake.",
        },
        notify: {
          type: "boolean",
          description: "Highlight the update in the channel badge.",
        },
        outputs: {
          type: "array",
          description: "Deliverables attached to this message (PRs, diffs, files, commits, links).",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["kind", "title", "ref"],
            properties: {
              kind: { type: "string", enum: ["pr", "diff", "file", "commit", "link", "note"] },
              title: { type: "string", minLength: 1 },
              ref: { type: "string", minLength: 1 },
            },
          },
        },
        about_thread_ids: {
          type: "array",
          description:
            "Optional worker thread IDs in this channel that this coordinator message is reporting on.",
          items: { type: "string", minLength: 1 },
        },
      },
    },
  },
  {
    name: "no_reply_needed",
    description:
      "Explicitly close the current wake without posting a message. Only coordinators may use holding_updates, and holding_updates is rejected when mustFlushHeld is true.",
    roles: ["coordinator", "worker"],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["reason"],
      properties: {
        reason: {
          type: "string",
          enum: ["nothing_to_add", "not_for_me", "asked_to_be_quiet", "holding_updates"],
        },
      },
    },
  },
  {
    name: "ask_decision",
    description:
      "Create a structured decision card for the user. When blocking=true, moves the thread to Needs you until answered or completed.",
    roles: ["coordinator", "worker"],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["title", "question", "options", "blocking"],
      properties: {
        title: { type: "string", minLength: 1 },
        question: { type: "string", minLength: 1 },
        options: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            additionalProperties: false,
            required: ["id", "label"],
            properties: {
              id: { type: "string", minLength: 1 },
              label: { type: "string", minLength: 1 },
              recommended: { type: "boolean" },
              description: { type: "string" },
            },
          },
        },
        allow_freeform: { type: "boolean" },
        blocking: { type: "boolean" },
      },
    },
  },
  {
    name: "update_thread",
    description:
      "Update a worker thread's overview status, one-line summary, checklist, or active PR ref in place. Never wakes the coordinator.",
    roles: ["coordinator", "worker"],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["status", "summary_line"],
      properties: {
        thread_id: {
          type: "string",
          description: "Target worker thread id (coordinator only; workers always update self).",
        },
        status: { type: "string", enum: ["working", "needs_you", "ready", "done"] },
        summary_line: { type: "string", minLength: 1 },
        checklist: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["id", "text", "done"],
            properties: {
              id: { type: "string", minLength: 1 },
              text: { type: "string", minLength: 1 },
              done: { type: "boolean" },
            },
          },
        },
        active_pr_ref: { type: ["string", "null"] },
      },
    },
  },
  {
    name: "start_thread",
    description:
      "Start a new isolated worker thread for a scoped unit of work. Always include source_user_message_ids so the worker receives verbatim user intent.",
    roles: ["coordinator"],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["title", "goal", "source_user_message_ids"],
      properties: {
        title: { type: "string", minLength: 1 },
        goal: { type: "string", minLength: 1 },
        source_user_message_ids: {
          type: "array",
          items: { type: "string", minLength: 1 },
        },
        workspace_mode: { type: "string", enum: ["worktree", "root"] },
        model_override: {
          type: "object",
          additionalProperties: false,
          required: ["instanceId", "model"],
          properties: {
            instanceId: { type: "string", minLength: 1 },
            model: { type: "string", minLength: 1 },
            options: {
              type: "object",
              additionalProperties: { type: ["string", "boolean"] },
            },
          },
        },
        initial_checklist: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["id", "text", "done"],
            properties: {
              id: { type: "string", minLength: 1 },
              text: { type: "string", minLength: 1 },
              done: { type: "boolean" },
            },
          },
        },
      },
    },
  },
  {
    name: "send_to_thread",
    description:
      "Relay new instructions or unblock an existing worker thread. Include source_user_message_ids when forwarding new user intent.",
    roles: ["coordinator"],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["thread_id", "message"],
      properties: {
        thread_id: { type: "string", minLength: 1 },
        message: { type: "string", minLength: 1 },
        source_user_message_ids: {
          type: "array",
          items: { type: "string", minLength: 1 },
        },
      },
    },
  },
  {
    name: "read_thread",
    description: "Read recent visible messages and deliverables from a worker thread.",
    roles: ["coordinator"],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["thread_id"],
      properties: {
        thread_id: { type: "string", minLength: 1 },
        limit: { type: "integer", minimum: 1, maximum: 200 },
      },
    },
  },
  {
    name: "read_channel_messages",
    description:
      "Read recent channel messages between the user and coordinator to verify original context.",
    roles: ["worker"],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        around_message_id: { type: "string", minLength: 1 },
        limit: { type: "integer", minimum: 1, maximum: 100 },
      },
    },
  },
];

export function listToolsForRole(role: ThreadRole): readonly McpToolSchema[] {
  return HEARTHBOT_TOOLS.filter((tool) => tool.roles.includes(role));
}

export function isToolAllowedForRole(name: string, role: ThreadRole): name is HearthbotToolName {
  return HEARTHBOT_TOOLS.some((tool) => tool.name === name && tool.roles.includes(role));
}
