package t3rpc

import (
	"encoding/json"
	"testing"
)

func TestTurnItemDecodingAndUnknownType(t *testing.T) {
	fixtures := []struct {
		name  string
		raw   string
		check func(t *testing.T, item TurnItem)
	}{
		{
			name: "user_message",
			raw: `{
				"id":"ti-1","type":"user_message","threadId":"th-1","runId":"run-1","ordinal":1,
				"status":"completed","updatedAt":"2026-11-29T10:00:00Z",
				"messageId":"msg-1","inputIntent":"queued_turn","text":"hello world","attachments":[]
			}`,
			check: func(t *testing.T, item TurnItem) {
				if item.UserMessage == nil {
					t.Fatalf("UserMessage is nil")
				}
				if item.UserMessage.MessageID != "msg-1" || item.UserMessage.InputIntent != "queued_turn" || item.UserMessage.Text != "hello world" {
					t.Fatalf("unexpected UserMessage: %+v", item.UserMessage)
				}
				if item.RunID == nil || *item.RunID != "run-1" {
					t.Fatalf("unexpected RunID: %v", item.RunID)
				}
			},
		},
		{
			name: "assistant_message",
			raw: `{
				"id":"ti-2","type":"assistant_message","threadId":"th-1","runId":"run-1","ordinal":2,
				"status":"running","updatedAt":"2026-11-29T10:00:01Z",
				"messageId":"msg-2","phase":"partial_answer","text":"thinking...","streaming":true
			}`,
			check: func(t *testing.T, item TurnItem) {
				if item.AssistantMessage == nil || !item.AssistantMessage.Streaming || item.AssistantMessage.Text != "thinking..." || item.AssistantMessage.Phase != "partial_answer" {
					t.Fatalf("unexpected AssistantMessage: %+v", item.AssistantMessage)
				}
			},
		},
		{
			name: "reasoning",
			raw: `{
				"id":"ti-3","type":"reasoning","threadId":"th-1","runId":"run-1","ordinal":3,
				"status":"running","updatedAt":"2026-11-29T10:00:02Z",
				"text":"step by step","streaming":true
			}`,
			check: func(t *testing.T, item TurnItem) {
				if item.Reasoning == nil || item.Reasoning.Text != "step by step" || !item.Reasoning.Streaming {
					t.Fatalf("unexpected Reasoning: %+v", item.Reasoning)
				}
			},
		},
		{
			name: "proposed_plan",
			raw: `{
				"id":"ti-4","type":"proposed_plan","threadId":"th-1","runId":"run-1","ordinal":4,
				"status":"completed","updatedAt":"2026-11-29T10:00:03Z",
				"planId":"plan-1","markdown":"# Plan\n1. Step","streaming":false
			}`,
			check: func(t *testing.T, item TurnItem) {
				if item.ProposedPlan == nil || item.ProposedPlan.PlanID != "plan-1" || item.ProposedPlan.Markdown != "# Plan\n1. Step" {
					t.Fatalf("unexpected ProposedPlan: %+v", item.ProposedPlan)
				}
			},
		},
		{
			name: "approval_request",
			raw: `{
				"id":"ti-5","type":"approval_request","threadId":"th-1","runId":"run-1","ordinal":5,
				"status":"waiting","updatedAt":"2026-11-29T10:00:04Z",
				"requestId":"req-1","requestKind":"command","prompt":"Run rm -rf?","reason":"cleanup","appName":"shell"
			}`,
			check: func(t *testing.T, item TurnItem) {
				if item.ApprovalRequest == nil || item.ApprovalRequest.RequestID != "req-1" || item.ApprovalRequest.RequestKind != "command" || item.ApprovalRequest.Prompt != "Run rm -rf?" {
					t.Fatalf("unexpected ApprovalRequest: %+v", item.ApprovalRequest)
				}
			},
		},
		{
			name: "error",
			raw: `{
				"id":"ti-6","type":"error","threadId":"th-1","runId":"run-1","ordinal":6,
				"status":"failed","updatedAt":"2026-11-29T10:00:05Z",
				"failure":{"class":"provider_error","message":"rate limited","code":"429","retryable":true},
				"retry":{"attempt":2,"maxAttempts":3,"retryDelayMs":1500}
			}`,
			check: func(t *testing.T, item TurnItem) {
				if item.Error == nil || item.Error.Failure.Class != "provider_error" || item.Error.Failure.Message != "rate limited" {
					t.Fatalf("unexpected Error: %+v", item.Error)
				}
				if item.Error.Retry == nil || item.Error.Retry.Attempt != 2 {
					t.Fatalf("unexpected Error.Retry: %+v", item.Error.Retry)
				}
			},
		},
		{
			name: "system_notice",
			raw: `{
				"id":"ti-7","type":"system_notice","threadId":"th-1","runId":null,"ordinal":7,
				"status":"completed","updatedAt":"2026-11-29T10:00:06Z",
				"message":"Context compacted","level":"info"
			}`,
			check: func(t *testing.T, item TurnItem) {
				if item.SystemNotice == nil || item.SystemNotice.Message != "Context compacted" || item.SystemNotice.Level != "info" {
					t.Fatalf("unexpected SystemNotice: %+v", item.SystemNotice)
				}
			},
		},
		{
			name: "user_input_request",
			raw: `{
				"id":"ti-8","type":"user_input_request","threadId":"th-1","runId":"run-1","ordinal":8,
				"status":"waiting","updatedAt":"2026-11-29T10:00:07Z",
				"requestId":"req-ui-1","questions":[]
			}`,
			check: func(t *testing.T, item TurnItem) {
				if item.RequestRef == nil || item.RequestRef.RequestID != "req-ui-1" {
					t.Fatalf("unexpected RequestRef: %+v", item.RequestRef)
				}
			},
		},
		{
			name: "secret_request",
			raw: `{
				"id":"ti-9","type":"secret_request","threadId":"th-1","runId":"run-1","ordinal":9,
				"status":"waiting","updatedAt":"2026-11-29T10:00:08Z",
				"label":"API Key","reason":"Needed for deploy","secretStatus":"pending"
			}`,
			check: func(t *testing.T, item TurnItem) {
				if item.RequestRef == nil || item.RequestRef.Label != "API Key" || item.RequestRef.Reason != "Needed for deploy" {
					t.Fatalf("unexpected secret RequestRef: %+v", item.RequestRef)
				}
			},
		},
		{
			name: "todo_list",
			raw: `{
				"id":"ti-11","type":"todo_list","threadId":"th-1","runId":"run-1","ordinal":11,
				"status":"completed","updatedAt":"2026-11-29T10:00:09Z","planId":"plan-1",
				"steps":[{"id":"s1","text":"Read","status":"completed"},{"id":"s2","text":"Write","status":"running"}]
			}`,
			check: func(t *testing.T, item TurnItem) {
				if item.TodoList == nil || len(item.TodoList.Steps) != 2 || item.TodoList.Steps[1] != (PlanStep{Text: "Write", Status: "running"}) {
					t.Fatalf("unexpected TodoList: %+v", item.TodoList)
				}
			},
		},
		{
			name: "run_interrupt_result",
			raw: `{
				"id":"ti-12","type":"run_interrupt_result","threadId":"th-1","runId":"run-1","ordinal":12,
				"status":"completed","updatedAt":"2026-11-29T10:00:09Z","message":"Stopped"
			}`,
			check: func(t *testing.T, item TurnItem) {
				if item.InterruptResult == nil || item.InterruptResult.Message != "Stopped" {
					t.Fatalf("unexpected InterruptResult: %+v", item.InterruptResult)
				}
			},
		},
		{
			name: "command_execution summary keeps raw",
			raw: `{
				"id":"ti-10","type":"command_execution","threadId":"th-1","runId":"run-1","ordinal":10,
				"status":"completed","title":"go test ./...","updatedAt":"2026-11-29T10:00:09Z",
				"input":"go test ./...","exitCode":0
			}`,
			check: func(t *testing.T, item TurnItem) {
				if item.Title == nil || *item.Title != "go test ./..." {
					t.Fatalf("unexpected Title: %v", item.Title)
				}
				if item.UserMessage != nil || item.AssistantMessage != nil {
					t.Fatalf("unexpected typed payload on command_execution")
				}
				if len(item.Raw) == 0 {
					t.Fatalf("expected Raw JSON preserved")
				}
				if item.CommandExecution == nil || item.CommandExecution.Input != "go test ./..." {
					t.Fatalf("unexpected CommandExecution: %+v", item.CommandExecution)
				}
				if item.DeferredWork != nil {
					t.Fatalf("DeferredWork set without deferredWork on the wire: %+v", item.DeferredWork)
				}
			},
		},
		{
			name: "deferredWork on any item",
			raw: `{
				"id":"ti-11","type":"command_execution","threadId":"th-1","runId":"run-1","ordinal":11,
				"status":"completed","title":"Workspace ready","updatedAt":"2026-11-29T10:00:09Z",
				"input":"Preparing workspace","deferredWork":{"cursor":"c-1","itemCount":4,"lastOrdinal":15}
			}`,
			check: func(t *testing.T, item TurnItem) {
				want := DeferredWork{Cursor: "c-1", ItemCount: 4, LastOrdinal: 15}
				if item.DeferredWork == nil || *item.DeferredWork != want {
					t.Fatalf("DeferredWork = %+v, want %+v", item.DeferredWork, want)
				}
			},
		},
		{
			name: "unknown future item type does not fail",
			raw: `{
				"id":"ti-99","type":"future_widget_v99","threadId":"th-1","runId":"run-1","ordinal":99,
				"status":"completed","title":"New Widget","updatedAt":"2026-11-29T10:00:10Z",
				"customPayload":{"nested":[1,2,3]}
			}`,
			check: func(t *testing.T, item TurnItem) {
				if item.ID != "ti-99" || item.Type != "future_widget_v99" || item.Ordinal != 99 {
					t.Fatalf("unexpected base fields: %+v", item)
				}
				if item.Title == nil || *item.Title != "New Widget" {
					t.Fatalf("unexpected Title: %v", item.Title)
				}
				if item.UserMessage != nil || item.AssistantMessage != nil || item.Reasoning != nil ||
					item.ProposedPlan != nil || item.ApprovalRequest != nil || item.Error != nil ||
					item.SystemNotice != nil || item.RequestRef != nil {
					t.Fatalf("unknown type should not populate specialized payloads")
				}
				var rawMap map[string]any
				if err := json.Unmarshal(item.Raw, &rawMap); err != nil {
					t.Fatalf("Raw is not valid JSON: %v", err)
				}
				if _, ok := rawMap["customPayload"]; !ok {
					t.Fatalf("Raw lost customPayload field: %s", item.Raw)
				}
			},
		},
	}

	for _, tc := range fixtures {
		t.Run(tc.name, func(t *testing.T) {
			var item TurnItem
			if err := json.Unmarshal([]byte(tc.raw), &item); err != nil {
				t.Fatalf("unmarshal TurnItem failed: %v", err)
			}
			if len(item.Raw) == 0 {
				t.Fatalf("Raw must always be populated")
			}
			tc.check(t, item)
		})
	}
}

func TestThreadProjectionQueuedAndSteeringFields(t *testing.T) {
	raw := `{
		"thread": {
			"id": "th-1",
			"projectId": "proj-1",
			"title": "Chat",
			"providerInstanceId": "codex",
			"activeProviderThreadId": "pt-1",
			"runtimeMode": "approval-required",
			"interactionMode": "default"
		},
		"runs": [
			{
				"id": "run-1",
				"threadId": "th-1",
				"ordinal": 1,
				"status": "running",
				"userMessageId": "msg-1",
				"providerThreadId": "pt-1",
				"activeAttemptId": "att-1",
				"startedAt": "2026-11-29T10:00:00Z"
			},
			{
				"id": "run-2",
				"threadId": "th-1",
				"ordinal": 2,
				"status": "queued",
				"userMessageId": "msg-2",
				"queuePosition": 1,
				"queueHeld": true,
				"startedAt": null
			}
		],
		"providerSessions": [
			{
				"id": "ps-1",
				"driver": "codex",
				"providerInstanceId": "codex",
				"status": "running",
				"capabilities": {
					"turns": {
						"supportsInterrupt": true,
						"supportsActiveSteering": true,
						"activeSteeringDuringCompaction": false,
						"supportsSteeringByInterruptRestart": true,
						"supportsQueuedMessages": true
					}
				}
			}
		],
		"providerThreads": [
			{"id": "pt-1", "appThreadId": "th-1", "providerSessionId": "ps-1"}
		],
		"runtimeRequests": [
			{
				"id": "req-1",
				"nodeId": "node-1",
				"kind": "command",
				"status": "pending",
				"responseCapability": {"type": "not_resumable", "reason": "session closed"},
				"createdAt": "2026-11-29T10:00:02Z"
			}
		],
		"messages": [
			{
				"id": "msg-2",
				"threadId": "th-1",
				"runId": "run-2",
				"role": "user",
				"text": "attributed text",
				"context": {"guest": {"text": "guest original text"}}
			}
		],
		"turnItems": [],
		"visibleTurnItems": [],
		"updatedAt": "2026-11-29T10:00:05Z"
	}`

	var proj ThreadProjection
	if err := json.Unmarshal([]byte(raw), &proj); err != nil {
		t.Fatalf("unmarshal ThreadProjection: %v", err)
	}
	if proj.Thread.ID != "th-1" || proj.Thread.ActiveProviderThreadID == nil || *proj.Thread.ActiveProviderThreadID != "pt-1" {
		t.Fatalf("unexpected Thread: %+v", proj.Thread)
	}
	if len(proj.Runs) != 2 || proj.Runs[1].Status != "queued" || proj.Runs[1].QueuePosition == nil || *proj.Runs[1].QueuePosition != 1 || !proj.Runs[1].QueueHeld || proj.Runs[1].UserMessageID != "msg-2" {
		t.Fatalf("unexpected Runs: %+v", proj.Runs)
	}
	if len(proj.ProviderSessions) != 1 || !proj.ProviderSessions[0].Capabilities.Turns.SupportsActiveSteering {
		t.Fatalf("unexpected ProviderSessions: %+v", proj.ProviderSessions)
	}
	if len(proj.RuntimeRequests) != 1 || proj.RuntimeRequests[0].ResponseCapability.Type != "not_resumable" {
		t.Fatalf("unexpected RuntimeRequests: %+v", proj.RuntimeRequests)
	}
	if len(proj.Messages) != 1 || proj.Messages[0].Context == nil || proj.Messages[0].Context.Guest == nil || proj.Messages[0].Context.Guest.Text != "guest original text" {
		t.Fatalf("unexpected Messages: %+v", proj.Messages)
	}
}

func TestMessageDispatchCommandEncoding(t *testing.T) {
	queueCmd := MessageDispatchCommand{
		Type:           CommandMessageDispatch,
		CreatedBy:      "user",
		CreationSource: "web",
		CommandID:      "cmd-1",
		ThreadID:       "th-1",
		MessageID:      "msg-1",
		Text:           "queued msg",
		Attachments:    []json.RawMessage{},
		DispatchMode:   MessageDispatchMode{Type: DispatchModeQueueAfterActive},
	}
	raw, err := json.Marshal(queueCmd)
	if err != nil {
		t.Fatalf("marshal queue command: %v", err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("unmarshal queue command: %v", err)
	}
	if _, hasIntent := decoded["deliveryIntent"]; hasIntent {
		t.Fatalf("queue command must omit deliveryIntent, got %s", raw)
	}

	steerCmd := queueCmd
	steerCmd.DeliveryIntent = DeliveryIntentSteer
	steerCmd.DispatchMode = MessageDispatchMode{Type: DispatchModeStartImmediately}
	raw, err = json.Marshal(steerCmd)
	if err != nil {
		t.Fatalf("marshal steer command: %v", err)
	}
	decoded = nil
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("unmarshal steer command: %v", err)
	}
	if decoded["deliveryIntent"] != "steer" {
		t.Fatalf("steer command deliveryIntent = %v, want steer", decoded["deliveryIntent"])
	}
}
