package t3rpc

import (
	"encoding/json"
	"fmt"
)

// TurnItem type constants rendered or inspected in Phase 1.
const (
	TurnItemTypeUserMessage         = "user_message"
	TurnItemTypeAssistantMessage    = "assistant_message"
	TurnItemTypeReasoning           = "reasoning"
	TurnItemTypeProposedPlan        = "proposed_plan"
	TurnItemTypeApprovalRequest     = "approval_request"
	TurnItemTypeError               = "error"
	TurnItemTypeSystemNotice        = "system_notice"
	TurnItemTypeUserInputRequest    = "user_input_request"
	TurnItemTypeSecretRequest       = "secret_request"
	TurnItemTypeLinkRequest         = "link_request"
	TurnItemTypeFeedbackRequest     = "feedback_request"
	TurnItemTypeTodoList            = "todo_list"
	TurnItemTypeCheckpoint          = "checkpoint"
	TurnItemTypeCompaction          = "compaction"
	TurnItemTypeRunInterruptRequest = "run_interrupt_request"
	TurnItemTypeRunInterruptResult  = "run_interrupt_result"

	TurnItemTypeCommandExecution = "command_execution"
	TurnItemTypeFileChange       = "file_change"
	TurnItemTypeFileSearch       = "file_search"
	TurnItemTypeWebSearch        = "web_search"
	TurnItemTypeDynamicTool      = "dynamic_tool"
	TurnItemTypeSubagent         = "subagent"
)

// TurnItem holds the common wire fields, raw JSON, and Phase 1 typed payloads for known types.
// Unknown item types keep their common fields and Raw without failing decoding.
type TurnItem struct {
	ID          string  `json:"id"`
	Type        string  `json:"type"`
	RunID       *string `json:"runId,omitempty"`
	NodeID      *string `json:"nodeId,omitempty"`
	Ordinal     int     `json:"ordinal"`
	Status      string  `json:"status"`
	Title       *string `json:"title,omitempty"`
	StartedAt   *string `json:"startedAt,omitempty"`
	CompletedAt *string `json:"completedAt,omitempty"`
	UpdatedAt   string  `json:"updatedAt"`
	// DeferredWork is set on the wire when the server collapsed work behind this item.
	DeferredWork *DeferredWork   `json:"deferredWork,omitempty"`
	Raw          json.RawMessage `json:"-"`

	UserMessage      *UserMessageItem      `json:"-"`
	AssistantMessage *AssistantMessageItem `json:"-"`
	Reasoning        *ReasoningItem        `json:"-"`
	ProposedPlan     *ProposedPlanItem     `json:"-"`
	ApprovalRequest  *ApprovalRequestItem  `json:"-"`
	Error            *ErrorItem            `json:"-"`
	SystemNotice     *SystemNoticeItem     `json:"-"`
	TodoList         *TodoListItem         `json:"-"`
	CommandExecution *CommandExecutionItem `json:"-"`
	InterruptResult  *InterruptResultItem  `json:"-"`
	RequestRef       *RequestRefItem       `json:"-"`
}

type DeferredWork struct {
	Cursor      string `json:"cursor"`
	ItemCount   int    `json:"itemCount"`
	LastOrdinal int    `json:"lastOrdinal"`
}

type UserMessageItem struct {
	MessageID   string `json:"messageId"`
	InputIntent string `json:"inputIntent"`
	Text        string `json:"text"`
}

type AssistantMessageItem struct {
	MessageID string `json:"messageId"`
	Phase     string `json:"phase,omitempty"`
	Delivery  string `json:"delivery,omitempty"`
	Text      string `json:"text"`
	Streaming bool   `json:"streaming"`
}

type ReasoningItem struct {
	Text      string `json:"text"`
	Streaming bool   `json:"streaming"`
}

type ProposedPlanItem struct {
	PlanID    string `json:"planId"`
	Markdown  string `json:"markdown"`
	Streaming bool   `json:"streaming"`
}

type ProviderApprovalOption struct {
	Decision string `json:"decision"`
	Label    string `json:"label"`
	Warning  string `json:"warning,omitempty"`
}

type ApprovalRequestItem struct {
	RequestID   string                   `json:"requestId"`
	RequestKind string                   `json:"requestKind"`
	Prompt      string                   `json:"prompt,omitempty"`
	Reason      string                   `json:"reason,omitempty"`
	AppName     string                   `json:"appName,omitempty"`
	Options     []ProviderApprovalOption `json:"options,omitempty"`
}

type ProviderFailure struct {
	Class     string  `json:"class"`
	Message   string  `json:"message"`
	Code      *string `json:"code,omitempty"`
	Retryable *bool   `json:"retryable,omitempty"`
	ResetAt   *string `json:"resetAt,omitempty"`
}

type ProviderRetry struct {
	Attempt      int  `json:"attempt"`
	MaxAttempts  *int `json:"maxAttempts,omitempty"`
	RetryDelayMs *int `json:"retryDelayMs,omitempty"`
}

type ErrorItem struct {
	Failure ProviderFailure `json:"failure"`
	Retry   *ProviderRetry  `json:"retry,omitempty"`
}

type SystemNoticeItem struct {
	Message string `json:"message"`
	Level   string `json:"level,omitempty"`
}

type PlanStep struct {
	Text   string `json:"text"`
	Status string `json:"status"`
}

type TodoListItem struct {
	Steps []PlanStep `json:"steps"`
}

type CommandExecutionItem struct {
	Input string `json:"input"`
}

type InterruptResultItem struct {
	Message string `json:"message"`
}

// RequestRefItem carries requestId (present on user_input_request) and placeholder metadata
// for user_input_request, secret_request, link_request, and feedback_request items.
type RequestRefItem struct {
	RequestID string `json:"requestId,omitempty"`
	Label     string `json:"label,omitempty"`
	Reason    string `json:"reason,omitempty"`
	URL       string `json:"url,omitempty"`
}

func decodeAs[T any](data []byte) (*T, error) {
	var v T
	if err := json.Unmarshal(data, &v); err != nil {
		return nil, err
	}
	return &v, nil
}

func (t *TurnItem) UnmarshalJSON(data []byte) error {
	type turnItemFields TurnItem
	var out turnItemFields
	if err := json.Unmarshal(data, &out); err != nil {
		return err
	}
	out.Raw = append(json.RawMessage(nil), data...)

	var err error
	switch out.Type {
	case TurnItemTypeUserMessage:
		out.UserMessage, err = decodeAs[UserMessageItem](data)
	case TurnItemTypeAssistantMessage:
		out.AssistantMessage, err = decodeAs[AssistantMessageItem](data)
	case TurnItemTypeReasoning:
		out.Reasoning, err = decodeAs[ReasoningItem](data)
	case TurnItemTypeProposedPlan:
		out.ProposedPlan, err = decodeAs[ProposedPlanItem](data)
	case TurnItemTypeApprovalRequest:
		out.ApprovalRequest, err = decodeAs[ApprovalRequestItem](data)
	case TurnItemTypeError:
		out.Error, err = decodeAs[ErrorItem](data)
	case TurnItemTypeSystemNotice:
		out.SystemNotice, err = decodeAs[SystemNoticeItem](data)
	case TurnItemTypeTodoList:
		out.TodoList, err = decodeAs[TodoListItem](data)
	case TurnItemTypeCommandExecution:
		out.CommandExecution, err = decodeAs[CommandExecutionItem](data)
	case TurnItemTypeRunInterruptResult:
		out.InterruptResult, err = decodeAs[InterruptResultItem](data)
	case TurnItemTypeUserInputRequest, TurnItemTypeSecretRequest, TurnItemTypeLinkRequest, TurnItemTypeFeedbackRequest:
		out.RequestRef, err = decodeAs[RequestRefItem](data)
	}
	if err != nil {
		return fmt.Errorf("decode %s turn item: %w", out.Type, err)
	}

	*t = TurnItem(out)
	return nil
}

// ProjectedTurnItem is an entry in ThreadProjection.VisibleTurnItems.
type ProjectedTurnItem struct {
	Position       int      `json:"position"`
	Visibility     string   `json:"visibility"`
	SourceThreadID string   `json:"sourceThreadId"`
	SourceItemID   string   `json:"sourceItemId"`
	Item           TurnItem `json:"item"`
}
