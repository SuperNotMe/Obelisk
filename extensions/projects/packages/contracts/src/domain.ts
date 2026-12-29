export type ThreadRole = "coordinator" | "worker";

export type ThreadStatus = "needs_you" | "ready" | "working" | "done";

export type WorkspaceMode = "worktree" | "root";

export type RuntimeMode = "approval-required" | "auto-accept-edits" | "auto" | "full-access";

export type PresenceState = "active_conversation" | "present" | "away";

export type NoReplyReason =
  | "nothing_to_add"
  | "not_for_me"
  | "asked_to_be_quiet"
  | "holding_updates";

export type OutputKind = "pr" | "diff" | "file" | "commit" | "link" | "note";

export interface OutputRef {
  readonly kind: OutputKind;
  readonly title: string;
  readonly ref: string;
}

export interface ChecklistItem {
  readonly id: string;
  readonly text: string;
  readonly done: boolean;
}

export type ProviderOptionSelectionValue = string | boolean;

export interface ProviderOptionChoice {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly isDefault?: boolean;
}

export interface SelectProviderOptionDescriptor {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly type: "select";
  readonly options: readonly ProviderOptionChoice[];
  readonly currentValue?: string;
  readonly promptInjectedValues?: readonly string[];
  readonly role?: "reasoning" | "mode";
}

export interface BooleanProviderOptionDescriptor {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly type: "boolean";
  readonly currentValue?: boolean;
  readonly role?: "mode";
}

export type ProviderOptionDescriptor =
  | SelectProviderOptionDescriptor
  | BooleanProviderOptionDescriptor;

export interface ModelSelectionRef {
  readonly instanceId: string;
  readonly model: string;
  readonly options?: Readonly<Record<string, ProviderOptionSelectionValue>>;
}

export interface OriginalUserIntent {
  readonly messageId: string;
  readonly content: string;
  readonly createdAt: string;
}

export interface Channel {
  readonly id: string;
  readonly title: string;
  readonly targetT3ProjectId: string;
  readonly targetWorkspaceRoot: string;
  readonly coordinatorThreadId: string;
  readonly instructions: string;
  readonly instructionsVersion: number;
  readonly coordinatorModelSelection: ModelSelectionRef;
  readonly defaultModelSelection: ModelSelectionRef;
  readonly defaultRuntimeMode: RuntimeMode;
  readonly heldUpdatesCount: number;
  readonly consecutiveAutoWakes: number;
  readonly needsAttention: boolean;
  readonly hasUnreadDeliverable: boolean;
  readonly pausedAt: string | null;
  readonly archivedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ManagedThread {
  readonly id: string;
  readonly channelId: string;
  readonly role: ThreadRole;
  readonly t3ThreadId: string;
  readonly title: string;
  readonly goal: string;
  readonly status: ThreadStatus;
  readonly summaryLine: string;
  readonly checklist: readonly ChecklistItem[];
  readonly activePrRef: string | null;
  readonly workspaceMode: WorkspaceMode;
  readonly worktreePath: string | null;
  readonly branch: string | null;
  readonly modelSelection: ModelSelectionRef;
  readonly sourceUserMessageIds: readonly string[];
  readonly originalUserIntents: readonly OriginalUserIntent[];
  readonly activeWakeId: string | null;
  readonly lastError: string | null;
  readonly archivedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type MessageScope = "channel" | "thread";
export type MessageAuthor = "user" | "coordinator" | "worker" | "system";
export type MessageThreadLinkKind = "dispatched" | "reported";

export interface MessageThreadLink {
  readonly threadId: string;
  readonly kind: MessageThreadLinkKind;
}

export interface ProjectMessage {
  readonly id: string;
  readonly channelId: string;
  readonly scope: MessageScope;
  readonly threadId: string | null;
  readonly author: MessageAuthor;
  readonly content: string;
  readonly outputs: readonly OutputRef[];
  readonly threadLinks?: readonly MessageThreadLink[];
  readonly retryable?: boolean;
  readonly createdAt: string;
}

export type DecisionKind = "agent_decision" | "runtime_request";
export type DecisionStatus = "open" | "answered" | "expired" | "dismissed";

export interface DecisionOption {
  readonly id: string;
  readonly label: string;
  readonly recommended?: boolean;
  readonly description?: string;
}

export interface DecisionQuestion {
  readonly id: string;
  readonly header?: string;
  readonly question: string;
  readonly options: readonly DecisionOption[];
  readonly multiSelect?: boolean;
}

export interface DecisionCard {
  readonly id: string;
  readonly channelId: string;
  readonly threadId: string | null;
  readonly kind: DecisionKind;
  readonly status: DecisionStatus;
  readonly title: string;
  readonly question: string;
  readonly options: readonly DecisionOption[];
  readonly questions?: readonly DecisionQuestion[];
  readonly allowFreeform: boolean;
  readonly blocking: boolean;
  readonly runtimeRequestId: string | null;
  readonly runtimeRequestKind: string | null;
  readonly userOnly: boolean;
  readonly selectedOptionId: string | null;
  readonly answerText: string | null;
  readonly answeredAt: string | null;
  readonly createdAt: string;
}

export interface PresenceSnapshot {
  readonly state: PresenceState;
  readonly secondsSinceLastChannelUserMsg: number | null;
  readonly secondsSinceLastAnyUserMsg: number | null;
}

export interface ChannelStateSnapshot {
  readonly channel: Channel;
  readonly coordinator: ManagedThread;
  readonly threads: readonly ManagedThread[];
  readonly channelMessages: readonly ProjectMessage[];
  readonly threadMessagesByThreadId: Readonly<Record<string, readonly ProjectMessage[]>>;
  readonly decisions: readonly DecisionCard[];
  readonly presence: PresenceSnapshot;
  readonly heldUpdatesCount: number;
  readonly coordinatorRunning: boolean;
  readonly activeWakeStartedAt: string | null;
  readonly coordinatorLastError: string | null;
  readonly circuitBreakerTripped: boolean;
}

export interface OutputFileContentResponse {
  readonly messageId: string;
  readonly outputIndex: number;
  readonly title: string;
  readonly ref: string;
  readonly content: string;
  readonly sizeBytes: number;
  readonly updatedAt: string | null;
}

export type ChannelUsageBreakdown =
  | { readonly mode: "none" }
  | {
      readonly mode: "two";
      readonly input: number;
      readonly output: number;
    }
  | {
      readonly mode: "three";
      readonly inputWithCacheWrite: number;
      readonly cacheRead: number;
      readonly output: number;
    }
  | {
      readonly mode: "four";
      readonly uncachedInput: number;
      readonly cacheWrite: number;
      readonly cacheRead: number;
      readonly output: number;
    };

export interface ChannelUsageRow {
  readonly kind: "coordinator" | "thread";
  readonly threadId: string | null;
  readonly title: string;
  readonly outputs: readonly string[];
  readonly tokens: number;
  readonly share: number;
  readonly missingTurns: number;
  readonly partialTurns: number;
}

export interface ChannelUsageResponse {
  readonly channelId: string;
  readonly totalTokens: number;
  readonly isAtLeast: boolean;
  readonly missingTurns: number;
  readonly partialTurns: number;
  readonly breakdown: ChannelUsageBreakdown;
  readonly rows: readonly ChannelUsageRow[];
}

export interface T3ProjectOption {
  readonly id: string;
  readonly title: string;
  readonly workspaceRoot: string;
}

export interface T3ModelOption {
  readonly id: string;
  readonly label: string;
  readonly shortName?: string;
  readonly subProvider?: string;
  readonly badge?: "new";
  readonly isDefault?: boolean;
  readonly isLegacy?: boolean;
  readonly optionDescriptors?: readonly ProviderOptionDescriptor[];
}

export interface T3ProviderOption {
  readonly instanceId: string;
  readonly driver: string;
  readonly displayName: string;
  readonly available: boolean;
  readonly enabled?: boolean;
  readonly installed?: boolean;
  readonly status?: string;
  readonly accentColor?: string;
  readonly models: readonly T3ModelOption[];
  readonly supportedRuntimeModes: readonly RuntimeMode[];
}

export interface T3MetaSnapshot {
  readonly connected: boolean;
  readonly origin: string | null;
  readonly projects: readonly T3ProjectOption[];
  readonly providers: readonly T3ProviderOption[];
  readonly runtimeModes: readonly RuntimeMode[];
}

export interface HealthStatus {
  readonly ok: boolean;
  readonly sidecarVersion: string;
  readonly port: number;
  readonly t3Connected: boolean;
  readonly t3Origin: string | null;
  readonly t3Error: string | null;
  readonly webDistAvailable: boolean;
  readonly uptimeMs: number;
}
