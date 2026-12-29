import type {
  Channel,
  ChannelStateSnapshot,
  ChannelUsageResponse,
  DecisionCard,
  HealthStatus,
  ManagedThread,
  ModelSelectionRef,
  OutputFileContentResponse,
  ProjectMessage,
  RuntimeMode,
  T3MetaSnapshot,
} from "./domain.ts";

export interface CreateChannelRequest {
  readonly title: string;
  readonly targetT3ProjectId: string;
  /** @deprecated Ignored by server; workspace root is resolved exclusively from T3 projectsById. */
  readonly targetWorkspaceRoot?: string;
  readonly instructions?: string;
  readonly coordinatorModelSelection?: ModelSelectionRef;
  readonly defaultModelSelection: ModelSelectionRef;
  readonly defaultRuntimeMode: RuntimeMode;
}

export interface CreateChannelResponse {
  readonly channel: Channel;
  readonly state: ChannelStateSnapshot;
}

export interface UpdateChannelRequest {
  readonly title?: string;
  readonly instructions?: string;
  readonly coordinatorModelSelection?: ModelSelectionRef;
  readonly defaultModelSelection?: ModelSelectionRef;
  readonly defaultRuntimeMode?: RuntimeMode;
}

export interface UpdateChannelResponse {
  readonly channel: Channel;
  readonly state: ChannelStateSnapshot;
}

export interface ChannelControlResponse {
  readonly ok: true;
  readonly channel: Channel;
  readonly state: ChannelStateSnapshot;
}

export interface ArchiveChannelResponse {
  readonly ok: true;
  readonly channel: Channel;
}

export interface ListChannelsResponse {
  readonly channels: readonly Channel[];
}

export interface PostChannelMessageRequest {
  readonly content: string;
}

export interface PostChannelMessageResponse {
  readonly message: ProjectMessage;
  readonly wakeId: string | null;
}

export interface FlushHeldResponse {
  readonly ok: true;
  readonly wakeId: string | null;
}

export interface RetryCoordinatorResponse {
  readonly ok: true;
  readonly wakeId: string | null;
}

export interface PresenceReturnResponse {
  readonly ok: true;
  readonly releasedCount: number;
  readonly wakeId: string | null;
}

export interface PostThreadMessageRequest {
  readonly content: string;
}

export interface PostThreadMessageResponse {
  readonly message: ProjectMessage;
  readonly wakeId: string | null;
}

export interface SetThreadViewingRequest {
  readonly viewing: boolean;
}

export interface SetThreadViewingResponse {
  readonly ok: true;
}

export type ThreadActionKind = "stop" | "retry" | "archive" | "unarchive";

export interface ThreadActionRequest {
  readonly action: ThreadActionKind;
}

export interface ThreadActionResponse {
  readonly ok: true;
  readonly thread: ManagedThread;
}

export type RuntimeApprovalAction = "accept" | "acceptForSession" | "decline" | "cancel";

export interface RespondDecisionRequest {
  readonly optionId?: string;
  readonly text?: string;
  readonly decision?: RuntimeApprovalAction;
  readonly answers?: Readonly<Record<string, string | readonly string[]>>;
  readonly dismiss?: boolean;
}

export interface RespondDecisionResponse {
  readonly decision: DecisionCard;
}

export type SidecarWsEvent =
  | {
      readonly type: "state_invalidated";
      readonly channelId?: string;
      readonly reason: string;
      readonly timestamp: string;
    }
  | {
      readonly type: "channel_updated";
      readonly channelId: string;
      readonly state: ChannelStateSnapshot;
      readonly timestamp: string;
    }
  | {
      readonly type: "health_updated";
      readonly health: HealthStatus;
      readonly timestamp: string;
    }
  | {
      readonly type: "toast";
      readonly level: "info" | "warning" | "error";
      readonly message: string;
      readonly channelId?: string;
      readonly timestamp: string;
    };

export type ApiResponseMap = {
  readonly health: HealthStatus;
  readonly t3Meta: T3MetaSnapshot;
  readonly listChannels: ListChannelsResponse;
  readonly createChannel: CreateChannelResponse;
  readonly updateChannel: UpdateChannelResponse;
  readonly pauseChannel: ChannelControlResponse;
  readonly resumeChannel: ChannelControlResponse;
  readonly restartCoordinator: ChannelControlResponse;
  readonly archiveChannel: ArchiveChannelResponse;
  readonly unarchiveChannel: ChannelControlResponse;
  readonly channelState: ChannelStateSnapshot;
  readonly channelUsage: ChannelUsageResponse;
  readonly outputFileContent: OutputFileContentResponse;
  readonly postChannelMessage: PostChannelMessageResponse;
  readonly flushHeld: FlushHeldResponse;
  readonly retryCoordinator: RetryCoordinatorResponse;
  readonly presenceReturn: PresenceReturnResponse;
  readonly postThreadMessage: PostThreadMessageResponse;
  readonly setThreadViewing: SetThreadViewingResponse;
  readonly threadAction: ThreadActionResponse;
  readonly respondDecision: RespondDecisionResponse;
};
