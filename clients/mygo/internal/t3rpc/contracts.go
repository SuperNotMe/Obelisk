package t3rpc

import (
	"context"
	"encoding/json"
)

// RPC method tags used by the MVP client.
const (
	MethodServerProbe           = "server.probe"
	MethodSubscribeServerConfig = "subscribeServerConfig"
	MethodSubscribeShell        = "orchestration.subscribeShell"
	MethodSubscribeThread       = "orchestration.subscribeThread"
	MethodDispatchCommand       = "orchestration.dispatchCommand"
	MethodProjectsEnsureScratch = "projects.ensureScratch"
)

// Orchestration command types dispatched through orchestration.dispatchCommand.
const (
	CommandThreadCreate          = "thread.create"
	CommandMessageDispatch       = "message.dispatch"
	CommandRuntimeRequestRespond = "runtime-request.respond"
	CommandThreadStop            = "thread.stop"
)

// MessageDispatchMode type literals.
const (
	DispatchModeStartImmediately = "start_immediately"
	DispatchModeQueueAfterActive = "queue_after_active"
	DispatchModeSteerActive      = "steer_active"
)

// DeliveryIntent literals for message.dispatch.
const (
	DeliveryIntentAuto  = "auto"
	DeliveryIntentSteer = "steer"
)

// ServerProbeResult is returned by server.probe.
type ServerProbeResult struct {
	ServerTime string `json:"serverTime,omitempty"`
}

// SubscribeServerConfigInput is the payload for subscribeServerConfig.
type SubscribeServerConfigInput struct{}

// ServerConfigStreamEvent is an item emitted by subscribeServerConfig.
// Unknown event types keep their payload in Payload.
type ServerConfigStreamEvent struct {
	Version int             `json:"version"`
	Type    string          `json:"type"`
	Config  *ServerConfig   `json:"config,omitempty"`
	Payload json.RawMessage `json:"payload,omitempty"`
}

// ServerConfig is the minimal subset of ServerConfig needed by the MVP client.
type ServerConfig struct {
	Environment EnvironmentDescriptor `json:"environment"`
	Cwd         string                `json:"cwd"`
	ServerTime  string                `json:"serverTime,omitempty"`
	Providers   []ServerProvider      `json:"providers"`
}

type EnvironmentDescriptor struct {
	EnvironmentID                string `json:"environmentId"`
	Label                        string `json:"label"`
	ServerVersion                string `json:"serverVersion"`
	OrchestrationProtocolVersion int    `json:"orchestrationProtocolVersion,omitempty"`
}

type ServerProviderAuth struct {
	Status string `json:"status,omitempty"`
}

type ServerProviderSubProvider struct {
	Name              string `json:"name"`
	UnavailableReason string `json:"unavailableReason,omitempty"`
}

type ServerProvider struct {
	InstanceID     string                      `json:"instanceId"`
	Driver         string                      `json:"driver"`
	DisplayName    string                      `json:"displayName,omitempty"`
	Enabled        bool                        `json:"enabled"`
	Installed      bool                        `json:"installed"`
	Status         string                      `json:"status"`
	Auth           ServerProviderAuth          `json:"auth,omitempty"`
	Availability   string                      `json:"availability,omitempty"`
	SubProviders   []ServerProviderSubProvider `json:"subProviders,omitempty"`
	ModelsRetained bool                        `json:"modelsRetained,omitempty"`
	Models         []ServerProviderModel       `json:"models,omitempty"`
}

type ServerProviderModel struct {
	Slug        string `json:"slug"`
	Name        string `json:"name"`
	SubProvider string `json:"subProvider,omitempty"`
	IsDefault   bool   `json:"isDefault,omitempty"`
}

// ProviderStatusesPayload is the payload for providerStatuses / providerStatusDeltas events.
type ProviderStatusesPayload struct {
	Providers []ServerProvider `json:"providers"`
}

// SubscribeShellInput is the payload for orchestration.subscribeShell.
type SubscribeShellInput struct {
	AfterSequence           *int64 `json:"afterSequence,omitempty"`
	RequestCompletionMarker *bool  `json:"requestCompletionMarker,omitempty"`
}

// ShellStreamItem is an item emitted by orchestration.subscribeShell.
type ShellStreamItem struct {
	Kind      string         `json:"kind"`
	Sequence  int64          `json:"sequence,omitempty"`
	Location  string         `json:"location,omitempty"`
	Snapshot  *ShellSnapshot `json:"snapshot,omitempty"`
	Project   *ProjectShell  `json:"project,omitempty"`
	ProjectID string         `json:"projectId,omitempty"`
	Thread    *ThreadShell   `json:"thread,omitempty"`
	ThreadID  string         `json:"threadId,omitempty"`
	// Present, even empty, only on a snapshot that refreshes project metadata and carries no threads.
	ResolvedRepositoryIdentityRoots []string `json:"resolvedRepositoryIdentityRoots,omitempty"`
}

type ShellSnapshot struct {
	SchemaVersion    int            `json:"schemaVersion"`
	SnapshotSequence int64          `json:"snapshotSequence"`
	Projects         []ProjectShell `json:"projects"`
	Threads          []ThreadShell  `json:"threads"`
	ArchivedThreads  []ThreadShell  `json:"archivedThreads"`
}

type ProjectShell struct {
	ID            string `json:"id"`
	Title         string `json:"title"`
	WorkspaceRoot string `json:"workspaceRoot"`
}

type ThreadLineage struct {
	ParentThreadID       *string `json:"parentThreadId,omitempty"`
	RelationshipToParent *string `json:"relationshipToParent,omitempty"`
	RootThreadID         string  `json:"rootThreadId"`
	SideChat             bool    `json:"sideChat,omitempty"`
	WorkflowStep         bool    `json:"workflowStep,omitempty"`
}

type ThreadShell struct {
	ID                    string                       `json:"id"`
	ProjectID             string                       `json:"projectId"`
	Title                 string                       `json:"title"`
	Status                string                       `json:"status"`
	ProviderInstanceID    string                       `json:"providerInstanceId"`
	ModelSelection        *ModelSelection              `json:"modelSelection,omitempty"`
	RuntimeMode           string                       `json:"runtimeMode,omitempty"`
	InteractionMode       string                       `json:"interactionMode,omitempty"`
	Lineage               *ThreadLineage               `json:"lineage,omitempty"`
	ActiveRunID           *string                      `json:"activeRunId,omitempty"`
	LatestRunID           *string                      `json:"latestRunId,omitempty"`
	ActivityRunStatus     *string                      `json:"activityRunStatus,omitempty"`
	PendingRuntimeRequest *PendingRuntimeRequestHeader `json:"pendingRuntimeRequest,omitempty"`
	UpdatedAt             string                       `json:"updatedAt,omitempty"`
	ArchivedAt            *string                      `json:"archivedAt,omitempty"`
	DeletedAt             *string                      `json:"deletedAt,omitempty"`
}

type PendingRuntimeRequestHeader struct {
	ID   string `json:"id"`
	Kind string `json:"kind"`
}

// SubscribeThreadInput is the payload for orchestration.subscribeThread.
type SubscribeThreadInput struct {
	ThreadID                string `json:"threadId"`
	AfterSequence           *int64 `json:"afterSequence,omitempty"`
	RequestCompletionMarker *bool  `json:"requestCompletionMarker,omitempty"`
}

// ThreadStreamItem is an item emitted by orchestration.subscribeThread.
type ThreadStreamItem struct {
	Kind             string             `json:"kind"`
	Sequence         int64              `json:"sequence,omitempty"`
	SnapshotSequence int64              `json:"snapshotSequence,omitempty"`
	Projection       *ThreadProjection  `json:"projection,omitempty"`
	Event            *ThreadDomainEvent `json:"event,omitempty"`
	EventType        string             `json:"eventType,omitempty"`
}

type ThreadSummary struct {
	ID                     string          `json:"id"`
	ProjectID              string          `json:"projectId"`
	Title                  string          `json:"title"`
	ProviderInstanceID     string          `json:"providerInstanceId,omitempty"`
	ModelSelection         *ModelSelection `json:"modelSelection,omitempty"`
	RuntimeMode            string          `json:"runtimeMode,omitempty"`
	InteractionMode        string          `json:"interactionMode,omitempty"`
	ActiveProviderThreadID *string         `json:"activeProviderThreadId,omitempty"`
	Lineage                *ThreadLineage  `json:"lineage,omitempty"`
	ArchivedAt             *string         `json:"archivedAt,omitempty"`
	DeletedAt              *string         `json:"deletedAt,omitempty"`
	UpdatedAt              string          `json:"updatedAt,omitempty"`
}

type ThreadProjection struct {
	Thread           ThreadSummary         `json:"thread"`
	Runs             []RunSummary          `json:"runs"`
	Attempts         []RunAttempt          `json:"attempts,omitempty"`
	ProviderSessions []ProviderSession     `json:"providerSessions,omitempty"`
	ProviderThreads  []ProviderThread      `json:"providerThreads,omitempty"`
	RuntimeRequests  []RuntimeRequest      `json:"runtimeRequests"`
	Messages         []ConversationMessage `json:"messages,omitempty"`
	TurnItems        []TurnItem            `json:"turnItems,omitempty"`
	VisibleTurnItems []ProjectedTurnItem   `json:"visibleTurnItems,omitempty"`
	UpdatedAt        string                `json:"updatedAt"`
}

type RunAttempt struct {
	ID         string `json:"id"`
	RunID      string `json:"runId"`
	RootNodeID string `json:"rootNodeId"`
	Status     string `json:"status"`
}

type ThreadDomainEvent struct {
	ID         string          `json:"id"`
	ThreadID   string          `json:"threadId"`
	RunID      string          `json:"runId,omitempty"`
	Type       string          `json:"type"`
	OccurredAt string          `json:"occurredAt"`
	Payload    json.RawMessage `json:"payload"`
}

type RunSummary struct {
	ID               string  `json:"id"`
	ThreadID         string  `json:"threadId"`
	Ordinal          int     `json:"ordinal"`
	Status           string  `json:"status"`
	UserMessageID    string  `json:"userMessageId,omitempty"`
	ProviderThreadID *string `json:"providerThreadId,omitempty"`
	ActiveAttemptID  *string `json:"activeAttemptId,omitempty"`
	QueuePosition    *int    `json:"queuePosition,omitempty"`
	QueueHeld        bool    `json:"queueHeld,omitempty"`
	RequestedAt      string  `json:"requestedAt,omitempty"`
	StartedAt        *string `json:"startedAt,omitempty"`
	CompletedAt      *string `json:"completedAt,omitempty"`
}

type TurnCapabilities struct {
	SupportsInterrupt                  bool `json:"supportsInterrupt"`
	SupportsActiveSteering             bool `json:"supportsActiveSteering"`
	ActiveSteeringDuringCompaction     bool `json:"activeSteeringDuringCompaction,omitempty"`
	SupportsSteeringByInterruptRestart bool `json:"supportsSteeringByInterruptRestart"`
	SupportsQueuedMessages             bool `json:"supportsQueuedMessages"`
}

type ProviderCapabilities struct {
	Turns TurnCapabilities `json:"turns"`
}

type ProviderSession struct {
	ID                 string               `json:"id"`
	Driver             string               `json:"driver"`
	ProviderInstanceID string               `json:"providerInstanceId"`
	Status             string               `json:"status"`
	Capabilities       ProviderCapabilities `json:"capabilities"`
}

type ProviderSessionDetached struct {
	ProviderSessionID string `json:"providerSessionId"`
}

type ProviderThread struct {
	ID                string          `json:"id"`
	AppThreadID       string          `json:"appThreadId"`
	ProviderSessionID *string         `json:"providerSessionId,omitempty"`
	Status            string          `json:"status,omitempty"`
	FirstRunOrdinal   *int            `json:"firstRunOrdinal,omitempty"`
	NativeThreadRef   json.RawMessage `json:"nativeThreadRef,omitempty"`
}

type GuestMessageContext struct {
	Text string `json:"text"`
}

type MessageContext struct {
	Guest *GuestMessageContext `json:"guest,omitempty"`
}

type ConversationMessage struct {
	ID                  string          `json:"id"`
	ThreadID            string          `json:"threadId"`
	RunID               *string         `json:"runId,omitempty"`
	Role                string          `json:"role"`
	Text                string          `json:"text"`
	Context             *MessageContext `json:"context,omitempty"`
	Notification        json.RawMessage `json:"notification,omitempty"`
	DelegatedCompletion json.RawMessage `json:"delegatedCompletion,omitempty"`
	CreatedAt           string          `json:"createdAt,omitempty"`
	UpdatedAt           string          `json:"updatedAt,omitempty"`
}

type RuntimeRequestResponseCapability struct {
	Type              string `json:"type"`
	ProviderSessionID string `json:"providerSessionId,omitempty"`
	SupportsFeedback  bool   `json:"supportsFeedback,omitempty"`
	Reason            string `json:"reason,omitempty"`
}

type RuntimeRequest struct {
	ID                 string                           `json:"id"`
	NodeID             string                           `json:"nodeId"`
	Kind               string                           `json:"kind"`
	Status             string                           `json:"status"`
	ResponseCapability RuntimeRequestResponseCapability `json:"responseCapability,omitempty"`
	CreatedAt          string                           `json:"createdAt"`
	ResolvedAt         *string                          `json:"resolvedAt,omitempty"`
	Decision           string                           `json:"decision,omitempty"`
	Feedback           string                           `json:"feedback,omitempty"`
}

// DispatchCommandResult is returned by orchestration.dispatchCommand.
type DispatchCommandResult struct {
	Sequence int64 `json:"sequence"`
}

// ModelSelection identifies a provider instance and model slug.
type ModelSelection struct {
	InstanceID string `json:"instanceId"`
	Model      string `json:"model"`
}

// ThreadCreateCommand is the orchestration.dispatchCommand payload for thread.create.
type ThreadCreateCommand struct {
	Type            string         `json:"type"`
	CreatedBy       string         `json:"createdBy"`
	CreationSource  string         `json:"creationSource"`
	CommandID       string         `json:"commandId"`
	ThreadID        string         `json:"threadId"`
	ProjectID       string         `json:"projectId"`
	Title           string         `json:"title"`
	ModelSelection  ModelSelection `json:"modelSelection"`
	RuntimeMode     string         `json:"runtimeMode"`
	InteractionMode string         `json:"interactionMode"`
	Branch          *string        `json:"branch"`
	WorktreePath    *string        `json:"worktreePath"`
}

// MessageDispatchMode selects how message.dispatch schedules a run.
type MessageDispatchMode struct {
	Type        string `json:"type"`
	TargetRunID string `json:"targetRunId,omitempty"`
}

// MessageDispatchCommand is the orchestration.dispatchCommand payload for message.dispatch.
type MessageDispatchCommand struct {
	Type           string              `json:"type"`
	CreatedBy      string              `json:"createdBy"`
	CreationSource string              `json:"creationSource"`
	CommandID      string              `json:"commandId"`
	ThreadID       string              `json:"threadId"`
	MessageID      string              `json:"messageId"`
	Text           string              `json:"text"`
	Attachments    []json.RawMessage   `json:"attachments"`
	ModelSelection *ModelSelection     `json:"modelSelection,omitempty"`
	DeliveryIntent string              `json:"deliveryIntent,omitempty"`
	ExplicitQueue  bool                `json:"explicitQueue,omitempty"`
	DispatchMode   MessageDispatchMode `json:"dispatchMode"`
}

// RuntimeRequestRespondCommand responds to a pending runtime request (approval or user input).
type RuntimeRequestRespondCommand struct {
	Type      string         `json:"type"`
	CommandID string         `json:"commandId"`
	ThreadID  string         `json:"threadId"`
	RequestID string         `json:"requestId"`
	Decision  string         `json:"decision,omitempty"`
	Feedback  string         `json:"feedback,omitempty"`
	Answers   map[string]any `json:"answers,omitempty"`
}

// ThreadStopCommand stops the active run and background work on a thread.
type ThreadStopCommand struct {
	Type      string `json:"type"`
	CommandID string `json:"commandId"`
	ThreadID  string `json:"threadId"`
}

// EnsureScratchProjectResult is returned by projects.ensureScratch.
type EnsureScratchProjectResult struct {
	ProjectID string `json:"projectId"`
}

// Probe calls server.probe.
func (c *Client) Probe(ctx context.Context) (ServerProbeResult, error) {
	var out ServerProbeResult
	err := c.Call(ctx, MethodServerProbe, struct{}{}, &out)
	return out, err
}

// SubscribeServerConfig opens the subscribeServerConfig stream.
func (c *Client) SubscribeServerConfig(ctx context.Context) (*TypedStream[ServerConfigStreamEvent], error) {
	s, err := c.Subscribe(ctx, MethodSubscribeServerConfig, SubscribeServerConfigInput{})
	if err != nil {
		return nil, err
	}
	return &TypedStream[ServerConfigStreamEvent]{stream: s}, nil
}

// SubscribeShell opens the orchestration.subscribeShell stream.
func (c *Client) SubscribeShell(ctx context.Context, input SubscribeShellInput) (*TypedStream[ShellStreamItem], error) {
	s, err := c.Subscribe(ctx, MethodSubscribeShell, input)
	if err != nil {
		return nil, err
	}
	return &TypedStream[ShellStreamItem]{stream: s}, nil
}

// SubscribeThread opens the orchestration.subscribeThread stream.
func (c *Client) SubscribeThread(ctx context.Context, input SubscribeThreadInput) (*TypedStream[ThreadStreamItem], error) {
	s, err := c.Subscribe(ctx, MethodSubscribeThread, input)
	if err != nil {
		return nil, err
	}
	return &TypedStream[ThreadStreamItem]{stream: s}, nil
}

// DispatchCommand calls orchestration.dispatchCommand with any command struct.
func (c *Client) DispatchCommand(ctx context.Context, command any) (DispatchCommandResult, error) {
	var out DispatchCommandResult
	err := c.Call(ctx, MethodDispatchCommand, command, &out)
	return out, err
}

// EnsureScratchProject calls projects.ensureScratch.
func (c *Client) EnsureScratchProject(ctx context.Context) (EnsureScratchProjectResult, error) {
	var out EnsureScratchProjectResult
	err := c.Call(ctx, MethodProjectsEnsureScratch, struct{}{}, &out)
	return out, err
}
