import type {
  CreateChannelRequest,
  PostChannelMessageRequest,
  PostThreadMessageRequest,
  RespondDecisionRequest,
  RuntimeApprovalAction,
  SetThreadViewingRequest,
  ThreadActionKind,
  ThreadActionRequest,
  UpdateChannelRequest,
} from "./api.ts";
import type {
  ChecklistItem,
  DecisionOption,
  ModelSelectionRef,
  NoReplyReason,
  OutputKind,
  OutputRef,
  ProviderOptionSelectionValue,
  RuntimeMode,
  ThreadStatus,
  WorkspaceMode,
} from "./domain.ts";
import type {
  AskDecisionInput,
  NoReplyNeededInput,
  PostMessageInput,
  ReadChannelMessagesInput,
  ReadThreadInput,
  SendToThreadInput,
  StartThreadInput,
  UpdateThreadInput,
} from "./hearthbot.ts";

export type ValidationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: string };

const RUNTIME_MODES: ReadonlySet<string> = new Set([
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
]);
const THREAD_STATUSES: ReadonlySet<string> = new Set(["needs_you", "ready", "working", "done"]);
const WORKSPACE_MODES: ReadonlySet<string> = new Set(["worktree", "root"]);
const NO_REPLY_REASONS: ReadonlySet<string> = new Set([
  "nothing_to_add",
  "not_for_me",
  "asked_to_be_quiet",
  "holding_updates",
]);
const OUTPUT_KINDS: ReadonlySet<string> = new Set(["pr", "diff", "file", "commit", "link", "note"]);
const THREAD_ACTIONS: ReadonlySet<string> = new Set(["stop", "retry", "archive", "unarchive"]);
const APPROVAL_ACTIONS: ReadonlySet<string> = new Set([
  "accept",
  "acceptForSession",
  "decline",
  "cancel",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readNonEmptyString(value: unknown, field: string): ValidationResult<string> {
  if (typeof value !== "string" || value.trim().length === 0) {
    return { ok: false, error: `${field} must be a non-empty string.` };
  }
  return { ok: true, value: value.trim() };
}

function validateModelSelection(
  value: unknown,
  field: string,
): ValidationResult<ModelSelectionRef> {
  if (!isRecord(value)) {
    return { ok: false, error: `${field} must be an object.` };
  }
  const instanceId = readNonEmptyString(value.instanceId, `${field}.instanceId`);
  if (!instanceId.ok) return instanceId;
  const model = readNonEmptyString(value.model, `${field}.model`);
  if (!model.ok) return model;

  let cleanedOptions: Record<string, ProviderOptionSelectionValue> | undefined;
  if (value.options !== undefined) {
    if (!isRecord(value.options)) {
      return { ok: false, error: `${field}.options must be an object when provided.` };
    }
    const keys = Object.keys(value.options).sort();
    const validated: Record<string, ProviderOptionSelectionValue> = {};
    for (const rawKey of keys) {
      const key = rawKey.trim();
      if (key.length === 0) {
        return { ok: false, error: `${field}.options keys must be non-empty strings.` };
      }
      const rawVal = value.options[rawKey];
      if (typeof rawVal === "string") {
        const trimmed = rawVal.trim();
        if (trimmed.length === 0) {
          return {
            ok: false,
            error: `${field}.options["${rawKey}"] must be a non-empty string or boolean.`,
          };
        }
        validated[key] = trimmed;
      } else if (typeof rawVal === "boolean") {
        validated[key] = rawVal;
      } else {
        return {
          ok: false,
          error: `${field}.options["${rawKey}"] must be a non-empty string or boolean.`,
        };
      }
    }
    if (Object.keys(validated).length > 0) {
      cleanedOptions = validated;
    }
  }

  return {
    ok: true,
    value: {
      instanceId: instanceId.value,
      model: model.value,
      ...(cleanedOptions !== undefined ? { options: cleanedOptions } : {}),
    },
  };
}

function validateOutputs(value: unknown): ValidationResult<readonly OutputRef[]> {
  if (!Array.isArray(value)) {
    return { ok: false, error: "outputs must be an array." };
  }
  const outputs: OutputRef[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const entry = value[i];
    if (!isRecord(entry)) {
      return { ok: false, error: `outputs[${i}] must be an object.` };
    }
    if (typeof entry.kind !== "string" || !OUTPUT_KINDS.has(entry.kind)) {
      return { ok: false, error: `outputs[${i}].kind is invalid.` };
    }
    const title = readNonEmptyString(entry.title, `outputs[${i}].title`);
    if (!title.ok) return title;
    const ref = readNonEmptyString(entry.ref, `outputs[${i}].ref`);
    if (!ref.ok) return ref;
    outputs.push({ kind: entry.kind as OutputKind, title: title.value, ref: ref.value });
  }
  return { ok: true, value: outputs };
}

function validateChecklist(
  value: unknown,
  field: string,
): ValidationResult<readonly ChecklistItem[]> {
  if (!Array.isArray(value)) {
    return { ok: false, error: `${field} must be an array.` };
  }
  const items: ChecklistItem[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const entry = value[i];
    if (!isRecord(entry)) {
      return { ok: false, error: `${field}[${i}] must be an object.` };
    }
    const id = readNonEmptyString(entry.id, `${field}[${i}].id`);
    if (!id.ok) return id;
    const text = readNonEmptyString(entry.text, `${field}[${i}].text`);
    if (!text.ok) return text;
    if (typeof entry.done !== "boolean") {
      return { ok: false, error: `${field}[${i}].done must be a boolean.` };
    }
    items.push({ id: id.value, text: text.value, done: entry.done });
  }
  return { ok: true, value: items };
}

function validateStringArray(value: unknown, field: string): ValidationResult<readonly string[]> {
  if (!Array.isArray(value)) {
    return { ok: false, error: `${field} must be an array of strings.` };
  }
  const result: string[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const item = readNonEmptyString(value[i], `${field}[${i}]`);
    if (!item.ok) return item;
    result.push(item.value);
  }
  return { ok: true, value: result };
}

export const MAX_CHANNEL_INSTRUCTIONS_LENGTH = 32_768;

function validateInstructions(value: unknown): ValidationResult<string> {
  if (typeof value !== "string") {
    return { ok: false, error: "instructions must be a string." };
  }
  if (value.length > MAX_CHANNEL_INSTRUCTIONS_LENGTH) {
    return {
      ok: false,
      error: `instructions exceeds maximum length of ${MAX_CHANNEL_INSTRUCTIONS_LENGTH} characters.`,
    };
  }
  return { ok: true, value };
}

export function validateCreateChannelRequest(raw: unknown): ValidationResult<CreateChannelRequest> {
  if (!isRecord(raw)) return { ok: false, error: "Request body must be an object." };
  const title = readNonEmptyString(raw.title, "title");
  if (!title.ok) return title;
  const targetT3ProjectId = readNonEmptyString(raw.targetT3ProjectId, "targetT3ProjectId");
  if (!targetT3ProjectId.ok) return targetT3ProjectId;
  const model = validateModelSelection(raw.defaultModelSelection, "defaultModelSelection");
  if (!model.ok) return model;
  if (typeof raw.defaultRuntimeMode !== "string" || !RUNTIME_MODES.has(raw.defaultRuntimeMode)) {
    return { ok: false, error: "defaultRuntimeMode is invalid." };
  }
  let instructions: string | undefined;
  if (raw.instructions !== undefined) {
    const parsed = validateInstructions(raw.instructions);
    if (!parsed.ok) return parsed;
    instructions = parsed.value;
  }
  let coordinatorModelSelection: ModelSelectionRef | undefined;
  if (raw.coordinatorModelSelection !== undefined) {
    const parsed = validateModelSelection(
      raw.coordinatorModelSelection,
      "coordinatorModelSelection",
    );
    if (!parsed.ok) return parsed;
    coordinatorModelSelection = parsed.value;
  }
  // Ignore client-supplied targetWorkspaceRoot; server always resolves workspace root from T3 projectsById.
  return {
    ok: true,
    value: {
      title: title.value,
      targetT3ProjectId: targetT3ProjectId.value,
      ...(instructions !== undefined ? { instructions } : {}),
      ...(coordinatorModelSelection !== undefined ? { coordinatorModelSelection } : {}),
      defaultModelSelection: model.value,
      defaultRuntimeMode: raw.defaultRuntimeMode as RuntimeMode,
    },
  };
}

export function validateUpdateChannelRequest(raw: unknown): ValidationResult<UpdateChannelRequest> {
  if (!isRecord(raw)) return { ok: false, error: "Request body must be an object." };
  let title: string | undefined;
  if (raw.title !== undefined) {
    const parsed = readNonEmptyString(raw.title, "title");
    if (!parsed.ok) return parsed;
    title = parsed.value;
  }
  let instructions: string | undefined;
  if (raw.instructions !== undefined) {
    const parsed = validateInstructions(raw.instructions);
    if (!parsed.ok) return parsed;
    instructions = parsed.value;
  }
  let coordinatorModelSelection: ModelSelectionRef | undefined;
  if (raw.coordinatorModelSelection !== undefined) {
    const parsed = validateModelSelection(
      raw.coordinatorModelSelection,
      "coordinatorModelSelection",
    );
    if (!parsed.ok) return parsed;
    coordinatorModelSelection = parsed.value;
  }
  let defaultModelSelection: ModelSelectionRef | undefined;
  if (raw.defaultModelSelection !== undefined) {
    const parsed = validateModelSelection(raw.defaultModelSelection, "defaultModelSelection");
    if (!parsed.ok) return parsed;
    defaultModelSelection = parsed.value;
  }
  let defaultRuntimeMode: RuntimeMode | undefined;
  if (raw.defaultRuntimeMode !== undefined) {
    if (typeof raw.defaultRuntimeMode !== "string" || !RUNTIME_MODES.has(raw.defaultRuntimeMode)) {
      return { ok: false, error: "defaultRuntimeMode is invalid." };
    }
    defaultRuntimeMode = raw.defaultRuntimeMode as RuntimeMode;
  }
  if (
    title === undefined &&
    instructions === undefined &&
    coordinatorModelSelection === undefined &&
    defaultModelSelection === undefined &&
    defaultRuntimeMode === undefined
  ) {
    return {
      ok: false,
      error:
        "Provide at least one of title, instructions, coordinatorModelSelection, defaultModelSelection, or defaultRuntimeMode.",
    };
  }
  return {
    ok: true,
    value: {
      ...(title !== undefined ? { title } : {}),
      ...(instructions !== undefined ? { instructions } : {}),
      ...(coordinatorModelSelection !== undefined ? { coordinatorModelSelection } : {}),
      ...(defaultModelSelection !== undefined ? { defaultModelSelection } : {}),
      ...(defaultRuntimeMode !== undefined ? { defaultRuntimeMode } : {}),
    },
  };
}

export function validatePostMessageBody(
  raw: unknown,
): ValidationResult<PostChannelMessageRequest & PostThreadMessageRequest> {
  if (!isRecord(raw)) return { ok: false, error: "Request body must be an object." };
  const content = readNonEmptyString(raw.content, "content");
  if (!content.ok) return content;
  return { ok: true, value: { content: content.value } };
}

export function validateSetThreadViewingRequest(
  raw: unknown,
): ValidationResult<SetThreadViewingRequest> {
  if (!isRecord(raw) || typeof raw.viewing !== "boolean") {
    return { ok: false, error: "viewing must be a boolean." };
  }
  return { ok: true, value: { viewing: raw.viewing } };
}

export function validateThreadActionRequest(raw: unknown): ValidationResult<ThreadActionRequest> {
  if (!isRecord(raw) || typeof raw.action !== "string" || !THREAD_ACTIONS.has(raw.action)) {
    return { ok: false, error: "action must be stop, retry, archive, or unarchive." };
  }
  return { ok: true, value: { action: raw.action as ThreadActionKind } };
}

export function validateRespondDecisionRequest(
  raw: unknown,
): ValidationResult<RespondDecisionRequest> {
  if (!isRecord(raw)) return { ok: false, error: "Request body must be an object." };
  if (raw.dismiss !== undefined && typeof raw.dismiss !== "boolean") {
    return { ok: false, error: "dismiss must be a boolean." };
  }
  if (raw.optionId !== undefined && typeof raw.optionId !== "string") {
    return { ok: false, error: "optionId must be a string." };
  }
  if (raw.text !== undefined && typeof raw.text !== "string") {
    return { ok: false, error: "text must be a string." };
  }
  if (
    raw.decision !== undefined &&
    (typeof raw.decision !== "string" || !APPROVAL_ACTIONS.has(raw.decision))
  ) {
    return { ok: false, error: "decision must be accept, acceptForSession, decline, or cancel." };
  }
  let answers: Record<string, string | readonly string[]> | undefined;
  if (raw.answers !== undefined) {
    if (!isRecord(raw.answers)) {
      return { ok: false, error: "answers must be an object keyed by question id." };
    }
    answers = {};
    for (const [key, value] of Object.entries(raw.answers)) {
      if (key.trim().length === 0) {
        return { ok: false, error: "answers keys must be non-empty question ids." };
      }
      if (typeof value === "string") {
        answers[key] = value;
      } else if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
        answers[key] = [...value];
      } else {
        return {
          ok: false,
          error: `answers["${key}"] must be a string or an array of strings.`,
        };
      }
    }
  }
  const hasAnswerField =
    raw.optionId !== undefined ||
    raw.text !== undefined ||
    raw.decision !== undefined ||
    answers !== undefined;

  if (raw.dismiss === true) {
    if (hasAnswerField) {
      return {
        ok: false,
        error: "dismiss cannot be combined with optionId, text, decision, or answers.",
      };
    }
    return { ok: true, value: { dismiss: true } };
  }

  if (!hasAnswerField) {
    return {
      ok: false,
      error: "Provide dismiss=true or at least one of optionId, text, decision, or answers.",
    };
  }
  return {
    ok: true,
    value: {
      ...(raw.optionId !== undefined ? { optionId: raw.optionId } : {}),
      ...(raw.text !== undefined ? { text: raw.text } : {}),
      ...(raw.decision !== undefined ? { decision: raw.decision as RuntimeApprovalAction } : {}),
      ...(answers !== undefined ? { answers } : {}),
    },
  };
}

export function validatePostMessageInput(raw: unknown): ValidationResult<PostMessageInput> {
  if (!isRecord(raw)) return { ok: false, error: "Arguments must be an object." };
  const content = readNonEmptyString(raw.content, "content");
  if (!content.ok) return content;
  if (raw.last_message !== undefined && typeof raw.last_message !== "boolean") {
    return { ok: false, error: "last_message must be a boolean." };
  }
  if (raw.notify !== undefined && typeof raw.notify !== "boolean") {
    return { ok: false, error: "notify must be a boolean." };
  }
  let outputs: readonly OutputRef[] | undefined;
  if (raw.outputs !== undefined) {
    const parsed = validateOutputs(raw.outputs);
    if (!parsed.ok) return parsed;
    outputs = parsed.value;
  }
  let aboutThreadIds: readonly string[] | undefined;
  if (raw.about_thread_ids !== undefined) {
    const parsed = validateStringArray(raw.about_thread_ids, "about_thread_ids");
    if (!parsed.ok) return parsed;
    aboutThreadIds = parsed.value;
  }
  return {
    ok: true,
    value: {
      content: content.value,
      ...(raw.last_message !== undefined ? { last_message: raw.last_message } : {}),
      ...(raw.notify !== undefined ? { notify: raw.notify } : {}),
      ...(outputs !== undefined ? { outputs } : {}),
      ...(aboutThreadIds !== undefined ? { about_thread_ids: aboutThreadIds } : {}),
    },
  };
}

export function validateNoReplyNeededInput(raw: unknown): ValidationResult<NoReplyNeededInput> {
  if (!isRecord(raw) || typeof raw.reason !== "string" || !NO_REPLY_REASONS.has(raw.reason)) {
    return {
      ok: false,
      error: "reason must be nothing_to_add, not_for_me, asked_to_be_quiet, or holding_updates.",
    };
  }
  return { ok: true, value: { reason: raw.reason as NoReplyReason } };
}

export function validateAskDecisionInput(raw: unknown): ValidationResult<AskDecisionInput> {
  if (!isRecord(raw)) return { ok: false, error: "Arguments must be an object." };
  const title = readNonEmptyString(raw.title, "title");
  if (!title.ok) return title;
  const question = readNonEmptyString(raw.question, "question");
  if (!question.ok) return question;
  if (!Array.isArray(raw.options) || raw.options.length === 0) {
    return { ok: false, error: "options must be a non-empty array." };
  }
  const options: DecisionOption[] = [];
  for (let i = 0; i < raw.options.length; i += 1) {
    const entry = raw.options[i];
    if (!isRecord(entry)) return { ok: false, error: `options[${i}] must be an object.` };
    const id = readNonEmptyString(entry.id, `options[${i}].id`);
    if (!id.ok) return id;
    const label = readNonEmptyString(entry.label, `options[${i}].label`);
    if (!label.ok) return label;
    if (entry.recommended !== undefined && typeof entry.recommended !== "boolean") {
      return { ok: false, error: `options[${i}].recommended must be a boolean.` };
    }
    if (entry.description !== undefined && typeof entry.description !== "string") {
      return { ok: false, error: `options[${i}].description must be a string.` };
    }
    options.push({
      id: id.value,
      label: label.value,
      ...(entry.recommended !== undefined ? { recommended: entry.recommended } : {}),
      ...(entry.description !== undefined ? { description: entry.description } : {}),
    });
  }
  if (raw.allow_freeform !== undefined && typeof raw.allow_freeform !== "boolean") {
    return { ok: false, error: "allow_freeform must be a boolean." };
  }
  if (typeof raw.blocking !== "boolean") {
    return { ok: false, error: "blocking must be a boolean." };
  }
  return {
    ok: true,
    value: {
      title: title.value,
      question: question.value,
      options,
      ...(raw.allow_freeform !== undefined ? { allow_freeform: raw.allow_freeform } : {}),
      blocking: raw.blocking,
    },
  };
}

export function validateUpdateThreadInput(raw: unknown): ValidationResult<UpdateThreadInput> {
  if (!isRecord(raw)) return { ok: false, error: "Arguments must be an object." };
  let threadId: string | undefined;
  if (raw.thread_id !== undefined) {
    const parsed = readNonEmptyString(raw.thread_id, "thread_id");
    if (!parsed.ok) return parsed;
    threadId = parsed.value;
  }
  if (typeof raw.status !== "string" || !THREAD_STATUSES.has(raw.status)) {
    return { ok: false, error: "status must be working, needs_you, ready, or done." };
  }
  const summaryLine = readNonEmptyString(raw.summary_line, "summary_line");
  if (!summaryLine.ok) return summaryLine;
  let checklist: readonly ChecklistItem[] | undefined;
  if (raw.checklist !== undefined) {
    const parsed = validateChecklist(raw.checklist, "checklist");
    if (!parsed.ok) return parsed;
    checklist = parsed.value;
  }
  if (
    raw.active_pr_ref !== undefined &&
    raw.active_pr_ref !== null &&
    typeof raw.active_pr_ref !== "string"
  ) {
    return { ok: false, error: "active_pr_ref must be a string or null." };
  }
  return {
    ok: true,
    value: {
      ...(threadId !== undefined ? { thread_id: threadId } : {}),
      status: raw.status as ThreadStatus,
      summary_line: summaryLine.value,
      ...(checklist !== undefined ? { checklist } : {}),
      ...(raw.active_pr_ref !== undefined ? { active_pr_ref: raw.active_pr_ref } : {}),
    },
  };
}

export function validateStartThreadInput(raw: unknown): ValidationResult<StartThreadInput> {
  if (!isRecord(raw)) return { ok: false, error: "Arguments must be an object." };
  const title = readNonEmptyString(raw.title, "title");
  if (!title.ok) return title;
  const goal = readNonEmptyString(raw.goal, "goal");
  if (!goal.ok) return goal;
  const sourceIds = validateStringArray(raw.source_user_message_ids, "source_user_message_ids");
  if (!sourceIds.ok) return sourceIds;
  if (raw.workspace_mode !== undefined) {
    if (typeof raw.workspace_mode !== "string" || !WORKSPACE_MODES.has(raw.workspace_mode)) {
      return { ok: false, error: "workspace_mode must be worktree or root." };
    }
  }
  let modelOverride: ModelSelectionRef | undefined;
  if (raw.model_override !== undefined) {
    const parsed = validateModelSelection(raw.model_override, "model_override");
    if (!parsed.ok) return parsed;
    modelOverride = parsed.value;
  }
  let initialChecklist: readonly ChecklistItem[] | undefined;
  if (raw.initial_checklist !== undefined) {
    const parsed = validateChecklist(raw.initial_checklist, "initial_checklist");
    if (!parsed.ok) return parsed;
    initialChecklist = parsed.value;
  }
  return {
    ok: true,
    value: {
      title: title.value,
      goal: goal.value,
      source_user_message_ids: sourceIds.value,
      ...(raw.workspace_mode !== undefined
        ? { workspace_mode: raw.workspace_mode as WorkspaceMode }
        : {}),
      ...(modelOverride !== undefined ? { model_override: modelOverride } : {}),
      ...(initialChecklist !== undefined ? { initial_checklist: initialChecklist } : {}),
    },
  };
}

export function validateSendToThreadInput(raw: unknown): ValidationResult<SendToThreadInput> {
  if (!isRecord(raw)) return { ok: false, error: "Arguments must be an object." };
  const threadId = readNonEmptyString(raw.thread_id, "thread_id");
  if (!threadId.ok) return threadId;
  const message = readNonEmptyString(raw.message, "message");
  if (!message.ok) return message;
  let sourceIds: readonly string[] | undefined;
  if (raw.source_user_message_ids !== undefined) {
    const parsed = validateStringArray(raw.source_user_message_ids, "source_user_message_ids");
    if (!parsed.ok) return parsed;
    sourceIds = parsed.value;
  }
  return {
    ok: true,
    value: {
      thread_id: threadId.value,
      message: message.value,
      ...(sourceIds !== undefined ? { source_user_message_ids: sourceIds } : {}),
    },
  };
}

export function validateReadThreadInput(raw: unknown): ValidationResult<ReadThreadInput> {
  if (!isRecord(raw)) return { ok: false, error: "Arguments must be an object." };
  const threadId = readNonEmptyString(raw.thread_id, "thread_id");
  if (!threadId.ok) return threadId;
  if (
    raw.limit !== undefined &&
    (typeof raw.limit !== "number" ||
      !Number.isInteger(raw.limit) ||
      raw.limit < 1 ||
      raw.limit > 200)
  ) {
    return { ok: false, error: "limit must be an integer between 1 and 200." };
  }
  return {
    ok: true,
    value: {
      thread_id: threadId.value,
      ...(raw.limit !== undefined ? { limit: raw.limit } : {}),
    },
  };
}

export function validateReadChannelMessagesInput(
  raw: unknown,
): ValidationResult<ReadChannelMessagesInput> {
  if (raw === undefined || raw === null) return { ok: true, value: {} };
  if (!isRecord(raw)) return { ok: false, error: "Arguments must be an object." };
  let aroundMessageId: string | undefined;
  if (raw.around_message_id !== undefined) {
    const parsed = readNonEmptyString(raw.around_message_id, "around_message_id");
    if (!parsed.ok) return parsed;
    aroundMessageId = parsed.value;
  }
  if (
    raw.limit !== undefined &&
    (typeof raw.limit !== "number" ||
      !Number.isInteger(raw.limit) ||
      raw.limit < 1 ||
      raw.limit > 100)
  ) {
    return { ok: false, error: "limit must be an integer between 1 and 100." };
  }
  return {
    ok: true,
    value: {
      ...(aroundMessageId !== undefined ? { around_message_id: aroundMessageId } : {}),
      ...(raw.limit !== undefined ? { limit: raw.limit } : {}),
    },
  };
}
