package state

import (
	"encoding/json"
	"testing"

	"obelisk/clients/mygo/internal/t3rpc"
)

func mustRaw(t *testing.T, v any) json.RawMessage {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatalf("marshal fixture: %v", err)
	}
	return b
}

func makeThreadSnapshot(seq int64, proj *t3rpc.ThreadProjection) t3rpc.ThreadStreamItem {
	return t3rpc.ThreadStreamItem{
		Kind:             "snapshot",
		SnapshotSequence: seq,
		Projection:       proj,
	}
}

func localRow(pos int, threadID string, item t3rpc.TurnItem) t3rpc.ProjectedTurnItem {
	return t3rpc.ProjectedTurnItem{
		Position:       pos,
		Visibility:     "local",
		SourceThreadID: threadID,
		SourceItemID:   item.ID,
		Item:           item,
	}
}

func TestThreadStateSequenceOrderingStreamingAndReconnect_OrchestrationV2Projection(t *testing.T) {
	var s ThreadState

	// Events before initial snapshot are discarded.
	changed, err := s.Apply(t3rpc.ThreadStreamItem{
		Kind:     "event",
		Sequence: 1,
		Event: &t3rpc.ThreadDomainEvent{
			ThreadID: "th-1",
			Type:     "turn-item.updated",
			Payload:  json.RawMessage(`{"id":"ti-pre","type":"assistant_message","ordinal":1,"status":"running","messageId":"m","text":"x","streaming":true}`),
		},
	})
	if err != nil || changed || s.Loaded || s.Sequence != 0 {
		t.Fatalf("pre-snapshot event should be discarded: changed=%v err=%v loaded=%v seq=%d", changed, err, s.Loaded, s.Sequence)
	}

	inherited := t3rpc.ProjectedTurnItem{
		Position:       0,
		Visibility:     "inherited",
		SourceThreadID: "th-parent",
		SourceItemID:   "ti-0",
		Item: t3rpc.TurnItem{
			ID:      "ti-0",
			Type:    t3rpc.TurnItemTypeUserMessage,
			Ordinal: 10,
			Status:  "completed",
		},
	}

	changed, err = s.Apply(makeThreadSnapshot(5, &t3rpc.ThreadProjection{
		Thread:           t3rpc.ThreadSummary{ID: "th-1", ProjectID: "p1", Title: "Chat"},
		VisibleTurnItems: []t3rpc.ProjectedTurnItem{inherited},
	}))
	if err != nil || !changed || s.Sequence != 5 || len(s.VisibleItems) != 1 {
		t.Fatalf("snapshot failed: changed=%v err=%v seq=%d", changed, err, s.Sequence)
	}

	// Duplicate, out-of-order, and foreign threadId events are discarded.
	for _, staleSeq := range []int64{5, 4} {
		changed, err = s.Apply(t3rpc.ThreadStreamItem{
			Kind:     "event",
			Sequence: staleSeq,
			Event: &t3rpc.ThreadDomainEvent{
				ThreadID: "th-1",
				Type:     "turn-item.updated",
				Payload:  json.RawMessage(`{"id":"ti-stale","type":"assistant_message","ordinal":1,"status":"running","messageId":"m","text":"x","streaming":true}`),
			},
		})
		if err != nil || changed {
			t.Fatalf("stale seq %d should be discarded: changed=%v err=%v", staleSeq, changed, err)
		}
	}
	changed, err = s.Apply(t3rpc.ThreadStreamItem{
		Kind:     "event",
		Sequence: 6,
		Event: &t3rpc.ThreadDomainEvent{
			ThreadID: "th-other",
			Type:     "turn-item.updated",
			Payload:  json.RawMessage(`{"id":"ti-foreign","type":"assistant_message","ordinal":1,"status":"running","messageId":"m","text":"x","streaming":true}`),
		},
	})
	if err != nil || changed || s.Sequence != 5 || len(s.TurnItems) != 0 {
		t.Fatalf("foreign threadId event should be discarded: changed=%v err=%v seq=%d items=%d", changed, err, s.Sequence, len(s.TurnItems))
	}

	// Unknown domain event advances Sequence without error or mutation.
	changed, err = s.Apply(t3rpc.ThreadStreamItem{
		Kind:     "event",
		Sequence: 6,
		Event: &t3rpc.ThreadDomainEvent{
			ThreadID: "th-1",
			Type:     "future.event.v99",
			Payload:  json.RawMessage(`{"x":1}`),
		},
	})
	if err != nil || changed || s.Sequence != 6 {
		t.Fatalf("unknown event should only advance sequence: changed=%v err=%v seq=%d", changed, err, s.Sequence)
	}

	// Insert ordinal 2, ordinal 1, and same-ordinal tiebreaker ("ti-2a" < "ti-2b").
	for _, ev := range []struct {
		seq     int64
		payload string
	}{
		{7, `{"id":"ti-2b","type":"assistant_message","ordinal":2,"status":"running","messageId":"m2","text":"Hel","streaming":true}`},
		{8, `{"id":"ti-1","type":"user_message","ordinal":1,"status":"completed","messageId":"m1","inputIntent":"turn_start","text":"Hi"}`},
		{9, `{"id":"ti-2a","type":"reasoning","ordinal":2,"status":"completed","text":"think"}`},
	} {
		if _, err := s.Apply(t3rpc.ThreadStreamItem{
			Kind:     "event",
			Sequence: ev.seq,
			Event: &t3rpc.ThreadDomainEvent{
				ThreadID: "th-1",
				Type:     "turn-item.updated",
				Payload:  json.RawMessage(ev.payload),
			},
		}); err != nil {
			t.Fatalf("seq %d: %v", ev.seq, err)
		}
	}
	assertVisibleIDs(t, s.VisibleItems, []string{"ti-0", "ti-1", "ti-2a", "ti-2b"})

	// Streaming full-prefix replacement updates in place without duplicating TurnItems.
	backingBefore := &s.VisibleItems[0]
	turnCountBefore := len(s.TurnItems)
	if _, err := s.Apply(t3rpc.ThreadStreamItem{
		Kind:     "event",
		Sequence: 10,
		Event: &t3rpc.ThreadDomainEvent{
			ThreadID: "th-1",
			Type:     "turn-item.updated",
			Payload:  json.RawMessage(`{"id":"ti-2b","type":"assistant_message","ordinal":2,"status":"completed","messageId":"m2","text":"Hello world","streaming":false}`),
		},
	}); err != nil {
		t.Fatalf("stream replace ti-2b: %v", err)
	}
	if &s.VisibleItems[0] != backingBefore {
		t.Fatalf("in-place streaming update unexpectedly reallocated VisibleItems")
	}
	if len(s.TurnItems) != turnCountBefore {
		t.Fatalf("streaming replacement duplicated TurnItems: got %d, want %d", len(s.TurnItems), turnCountBefore)
	}
	gotMsg := s.VisibleItems[3].Item.AssistantMessage
	if gotMsg == nil || gotMsg.Text != "Hello world" || gotMsg.Streaming {
		t.Fatalf("unexpected replaced assistant item: %+v", gotMsg)
	}

	// Updating an existing item's ordinal reorders VisibleItems and renumbers positions.
	if _, err := s.Apply(t3rpc.ThreadStreamItem{
		Kind:     "event",
		Sequence: 11,
		Event: &t3rpc.ThreadDomainEvent{
			ThreadID: "th-1",
			Type:     "turn-item.updated",
			Payload:  json.RawMessage(`{"id":"ti-2b","type":"assistant_message","ordinal":0,"status":"completed","messageId":"m2","text":"Moved first","streaming":false}`),
		},
	}); err != nil {
		t.Fatalf("reorder ti-2b: %v", err)
	}
	assertVisibleIDs(t, s.VisibleItems, []string{"ti-0", "ti-2b", "ti-1", "ti-2a"})

	// Reconnect snapshot with smaller snapshotSequence replaces state completely and allows subsequent events.
	changed, err = s.Apply(makeThreadSnapshot(2, &t3rpc.ThreadProjection{
		Thread: t3rpc.ThreadSummary{ID: "th-1", ProjectID: "p1", Title: "Reconnected"},
		VisibleTurnItems: []t3rpc.ProjectedTurnItem{
			localRow(0, "th-1", t3rpc.TurnItem{ID: "ti-fresh", Type: t3rpc.TurnItemTypeUserMessage, Ordinal: 1, Status: "completed"}),
		},
	}))
	if err != nil || !changed || s.Sequence != 2 || s.Thread.Title != "Reconnected" || len(s.TurnItems) != 0 {
		t.Fatalf("reconnect snapshot did not replace state: changed=%v err=%v seq=%d title=%q items=%d", changed, err, s.Sequence, s.Thread.Title, len(s.TurnItems))
	}
	assertVisibleIDs(t, s.VisibleItems, []string{"ti-fresh"})

	changed, err = s.Apply(t3rpc.ThreadStreamItem{
		Kind:     "event",
		Sequence: 3,
		Event: &t3rpc.ThreadDomainEvent{
			ThreadID: "th-1",
			Type:     "turn-item.updated",
			Payload:  json.RawMessage(`{"id":"ti-after","type":"assistant_message","ordinal":2,"status":"completed","messageId":"m9","text":"Back online","streaming":false}`),
		},
	})
	if err != nil || !changed || s.Sequence != 3 {
		t.Fatalf("post-reconnect event failed: changed=%v err=%v seq=%d", changed, err, s.Sequence)
	}
	assertVisibleIDs(t, s.VisibleItems, []string{"ti-fresh", "ti-after"})
}

func TestThreadStateVisibilityFiltering_OrchestrationV2Timeline(t *testing.T) {
	t.Run("run.updated changing status to rolled_back removes existing visible rows", func(t *testing.T) {
		var s ThreadState
		ti1 := t3rpc.TurnItem{ID: "ti-rb", Type: t3rpc.TurnItemTypeAssistantMessage, RunID: strPtr("r1"), Ordinal: 1}
		ti2 := t3rpc.TurnItem{ID: "ti-ok", Type: t3rpc.TurnItemTypeAssistantMessage, RunID: strPtr("r2"), Ordinal: 2}
		if _, err := s.Apply(makeThreadSnapshot(1, &t3rpc.ThreadProjection{
			Thread: t3rpc.ThreadSummary{ID: "th-1"},
			Runs: []t3rpc.RunSummary{
				{ID: "r1", ThreadID: "th-1", Ordinal: 1, Status: "completed"},
				{ID: "r2", ThreadID: "th-1", Ordinal: 2, Status: "completed"},
			},
			TurnItems:        []t3rpc.TurnItem{ti1, ti2},
			VisibleTurnItems: []t3rpc.ProjectedTurnItem{localRow(0, "th-1", ti1), localRow(1, "th-1", ti2)},
		})); err != nil {
			t.Fatalf("snapshot: %v", err)
		}
		assertVisibleIDs(t, s.VisibleItems, []string{"ti-rb", "ti-ok"})

		if _, err := s.Apply(t3rpc.ThreadStreamItem{
			Kind:     "event",
			Sequence: 2,
			Event: &t3rpc.ThreadDomainEvent{
				ThreadID: "th-1",
				Type:     "run.updated",
				Payload:  json.RawMessage(`{"id":"r1","threadId":"th-1","ordinal":1,"status":"rolled_back"}`),
			},
		}); err != nil {
			t.Fatalf("run.updated rolled_back: %v", err)
		}
		assertVisibleIDs(t, s.VisibleItems, []string{"ti-ok"})
	})

	t.Run("queued_turn user_message hidden while queued then becomes visible when run starts", func(t *testing.T) {
		var s ThreadState
		if _, err := s.Apply(makeThreadSnapshot(1, &t3rpc.ThreadProjection{
			Thread:           t3rpc.ThreadSummary{ID: "th-1"},
			Runs:             []t3rpc.RunSummary{{ID: "r1", ThreadID: "th-1", Ordinal: 1, Status: "queued"}},
			VisibleTurnItems: []t3rpc.ProjectedTurnItem{},
		})); err != nil {
			t.Fatalf("snapshot: %v", err)
		}

		// Item arrives while run is queued -> stays hidden.
		if _, err := s.Apply(t3rpc.ThreadStreamItem{
			Kind:     "event",
			Sequence: 2,
			Event: &t3rpc.ThreadDomainEvent{
				ThreadID: "th-1",
				Type:     "turn-item.updated",
				Payload:  json.RawMessage(`{"id":"ti-q","type":"user_message","runId":"r1","ordinal":1,"status":"completed","messageId":"m1","inputIntent":"queued_turn","text":"later"}`),
			},
		}); err != nil {
			t.Fatalf("turn-item.updated queued: %v", err)
		}
		assertVisibleIDs(t, s.VisibleItems, nil)

		// Run leaves queued -> item becomes visible.
		if _, err := s.Apply(t3rpc.ThreadStreamItem{
			Kind:     "event",
			Sequence: 3,
			Event: &t3rpc.ThreadDomainEvent{
				ThreadID: "th-1",
				Type:     "run.updated",
				Payload:  json.RawMessage(`{"id":"r1","threadId":"th-1","ordinal":1,"status":"starting","startedAt":"2026-11-29T10:01:00Z"}`),
			},
		}); err != nil {
			t.Fatalf("run.updated starting: %v", err)
		}
		assertVisibleIDs(t, s.VisibleItems, []string{"ti-q"})
	})

	t.Run("run.updated leaving queued arrives before turn-item.updated queued_turn", func(t *testing.T) {
		var s ThreadState
		if _, err := s.Apply(makeThreadSnapshot(1, &t3rpc.ThreadProjection{
			Thread:           t3rpc.ThreadSummary{ID: "th-1"},
			Runs:             []t3rpc.RunSummary{{ID: "r1", ThreadID: "th-1", Ordinal: 1, Status: "queued"}},
			VisibleTurnItems: []t3rpc.ProjectedTurnItem{},
		})); err != nil {
			t.Fatalf("snapshot: %v", err)
		}

		if _, err := s.Apply(t3rpc.ThreadStreamItem{
			Kind:     "event",
			Sequence: 2,
			Event: &t3rpc.ThreadDomainEvent{
				ThreadID: "th-1",
				Type:     "run.updated",
				Payload:  json.RawMessage(`{"id":"r1","threadId":"th-1","ordinal":1,"status":"starting","startedAt":"2026-11-29T10:01:00Z"}`),
			},
		}); err != nil {
			t.Fatalf("run.updated: %v", err)
		}
		assertVisibleIDs(t, s.VisibleItems, nil)

		if _, err := s.Apply(t3rpc.ThreadStreamItem{
			Kind:     "event",
			Sequence: 3,
			Event: &t3rpc.ThreadDomainEvent{
				ThreadID: "th-1",
				Type:     "turn-item.updated",
				Payload:  json.RawMessage(`{"id":"ti-q","type":"user_message","runId":"r1","ordinal":1,"status":"completed","messageId":"m1","inputIntent":"queued_turn","text":"later"}`),
			},
		}); err != nil {
			t.Fatalf("turn-item.updated: %v", err)
		}
		assertVisibleIDs(t, s.VisibleItems, []string{"ti-q"})
	})

	t.Run("undelivered cancelled queued_turn stays hidden, delivered cancelled queued_turn stays visible", func(t *testing.T) {
		var s ThreadState
		if _, err := s.Apply(makeThreadSnapshot(1, &t3rpc.ThreadProjection{
			Thread: t3rpc.ThreadSummary{ID: "th-1"},
			Runs: []t3rpc.RunSummary{
				{ID: "r-undelivered", ThreadID: "th-1", Ordinal: 1, Status: "cancelled", StartedAt: nil},
				{ID: "r-delivered", ThreadID: "th-1", Ordinal: 2, Status: "cancelled", StartedAt: strPtr("2026-11-29T10:00:00Z")},
			},
			VisibleTurnItems: []t3rpc.ProjectedTurnItem{},
		})); err != nil {
			t.Fatalf("snapshot: %v", err)
		}
		payloads := []string{
			`{"id":"ti-hidden","type":"user_message","runId":"r-undelivered","ordinal":1,"status":"completed","messageId":"m1","inputIntent":"queued_turn","text":"dropped"}`,
			`{"id":"ti-shown","type":"user_message","runId":"r-delivered","ordinal":2,"status":"completed","messageId":"m2","inputIntent":"queued_turn","text":"delivered"}`,
		}
		for i, payload := range payloads {
			if _, err := s.Apply(t3rpc.ThreadStreamItem{
				Kind:     "event",
				Sequence: int64(2 + i),
				Event: &t3rpc.ThreadDomainEvent{
					ThreadID: "th-1",
					Type:     "turn-item.updated",
					Payload:  json.RawMessage(payload),
				},
			}); err != nil {
				t.Fatalf("turn-item.updated: %v", err)
			}
		}
		assertVisibleIDs(t, s.VisibleItems, []string{"ti-shown"})
	})

	t.Run("superseded run_interrupt_result hidden without request and shown with request", func(t *testing.T) {
		var s ThreadState
		resItem := t3rpc.TurnItem{
			ID:      "ti-res",
			Type:    t3rpc.TurnItemTypeRunInterruptResult,
			RunID:   strPtr("r1"),
			NodeID:  strPtr("node-1"),
			Ordinal: 2,
		}
		if _, err := s.Apply(makeThreadSnapshot(1, &t3rpc.ThreadProjection{
			Thread:           t3rpc.ThreadSummary{ID: "th-1"},
			Runs:             []t3rpc.RunSummary{{ID: "r1", ThreadID: "th-1", Ordinal: 1, Status: "completed"}},
			Attempts:         []t3rpc.RunAttempt{{ID: "a1", RunID: "r1", RootNodeID: "node-1", Status: "running"}},
			TurnItems:        []t3rpc.TurnItem{resItem},
			VisibleTurnItems: []t3rpc.ProjectedTurnItem{localRow(0, "th-1", resItem)},
		})); err != nil {
			t.Fatalf("snapshot: %v", err)
		}
		assertVisibleIDs(t, s.VisibleItems, []string{"ti-res"})

		// Attempt becomes superseded without any run_interrupt_request -> hidden.
		if _, err := s.Apply(t3rpc.ThreadStreamItem{
			Kind:     "event",
			Sequence: 2,
			Event: &t3rpc.ThreadDomainEvent{
				ThreadID: "th-1",
				Type:     "run-attempt.updated",
				Payload:  json.RawMessage(`{"id":"a1","runId":"r1","rootNodeId":"node-1","status":"superseded"}`),
			},
		}); err != nil {
			t.Fatalf("run-attempt.updated: %v", err)
		}
		assertVisibleIDs(t, s.VisibleItems, nil)

		// Snapshot with matching run_interrupt_request keeps both rows visible.
		reqItem := t3rpc.TurnItem{
			ID:      "ti-req",
			Type:    t3rpc.TurnItemTypeRunInterruptRequest,
			RunID:   strPtr("r1"),
			NodeID:  strPtr("node-1"),
			Ordinal: 1,
		}
		if _, err := s.Apply(makeThreadSnapshot(3, &t3rpc.ThreadProjection{
			Thread:           t3rpc.ThreadSummary{ID: "th-1"},
			Runs:             []t3rpc.RunSummary{{ID: "r1", ThreadID: "th-1", Ordinal: 1, Status: "completed"}},
			Attempts:         []t3rpc.RunAttempt{{ID: "a1", RunID: "r1", RootNodeID: "node-1", Status: "superseded"}},
			TurnItems:        []t3rpc.TurnItem{reqItem, resItem},
			VisibleTurnItems: []t3rpc.ProjectedTurnItem{localRow(0, "th-1", reqItem), localRow(1, "th-1", resItem)},
		})); err != nil {
			t.Fatalf("snapshot with request: %v", err)
		}
		assertVisibleIDs(t, s.VisibleItems, []string{"ti-req", "ti-res"})
	})
}

func assertVisibleIDs(t *testing.T, rows []t3rpc.ProjectedTurnItem, want []string) {
	t.Helper()
	if len(rows) != len(want) {
		t.Fatalf("visible count = %d, want %d: %+v", len(rows), len(want), rows)
	}
	for i, w := range want {
		if rows[i].SourceItemID != w || rows[i].Position != i {
			t.Fatalf("row[%d] = (id=%q pos=%d), want (id=%q pos=%d)", i, rows[i].SourceItemID, rows[i].Position, w, i)
		}
	}
}

func TestThreadStatePendingApprovals_ThreadRequests(t *testing.T) {
	s := ThreadState{
		Loaded: true,
		RuntimeRequests: []t3rpc.RuntimeRequest{
			{
				ID:     "req-live",
				Kind:   "command",
				Status: "pending",
				ResponseCapability: t3rpc.RuntimeRequestResponseCapability{
					Type:             "live",
					SupportsFeedback: true,
				},
			},
			{
				ID:     "req-stale",
				Kind:   "file_change",
				Status: "pending",
				ResponseCapability: t3rpc.RuntimeRequestResponseCapability{
					Type:   "not_resumable",
					Reason: "session closed",
				},
			},
			{ID: "req-done", Kind: "command", Status: "resolved"},
			{ID: "req-ui", Kind: "user_input", Status: "pending"},
			{ID: "req-auth", Kind: "auth_refresh", Status: "pending"},
			{ID: "req-tool", Kind: "dynamic_tool_call", Status: "pending"},
		},
		TurnItems: []t3rpc.TurnItem{
			{
				ID:   "ti-1",
				Type: t3rpc.TurnItemTypeApprovalRequest,
				ApprovalRequest: &t3rpc.ApprovalRequestItem{
					RequestID:   "req-live",
					RequestKind: "command",
					Prompt:      "Run go test?",
					Reason:      "verify changes",
					AppName:     "shell",
					Options: []t3rpc.ProviderApprovalOption{
						{Decision: "decline", Label: "Decline"},
						{Decision: "accept", Label: "Approve"},
					},
				},
			},
		},
	}

	got := s.PendingApprovals()
	if len(got) != 2 {
		t.Fatalf("len(PendingApprovals) = %d, want 2: %+v", len(got), got)
	}
	if got[0].RequestID != "req-live" || got[0].Prompt != "Run go test?" || got[0].Reason != "verify changes" || got[0].AppName != "shell" || got[0].ResponseCapability != "live" || len(got[0].Options) != 2 || got[0].Options[1].Decision != "accept" {
		t.Fatalf("approval[0] = %+v", got[0])
	}
	if got[1].RequestID != "req-stale" || got[1].ResponseCapability != "not_resumable" || got[1].Options != nil {
		t.Fatalf("approval[1] = %+v", got[1])
	}
}

func TestThreadStateCanSteer_ThreadWorkflowsAndComposerDispatch(t *testing.T) {
	steerableCaps := t3rpc.ProviderCapabilities{
		Turns: t3rpc.TurnCapabilities{SupportsActiveSteering: true},
	}
	restartSteerCaps := t3rpc.ProviderCapabilities{
		Turns: t3rpc.TurnCapabilities{SupportsInterrupt: true, SupportsSteeringByInterruptRestart: true},
	}
	noSteerCaps := t3rpc.ProviderCapabilities{
		Turns: t3rpc.TurnCapabilities{SupportsInterrupt: true},
	}
	steerDuringCompactionCaps := t3rpc.ProviderCapabilities{
		Turns: t3rpc.TurnCapabilities{SupportsActiveSteering: true, ActiveSteeringDuringCompaction: true},
	}

	visibleUser := func(runID, text string) []t3rpc.ProjectedTurnItem {
		return []t3rpc.ProjectedTurnItem{
			localRow(0, "th-1", t3rpc.TurnItem{
				ID:          "ti-u1",
				Type:        t3rpc.TurnItemTypeUserMessage,
				RunID:       strPtr(runID),
				Ordinal:     1,
				UserMessage: &t3rpc.UserMessageItem{MessageID: "m1", Text: text},
			}),
		}
	}

	tests := []struct {
		name  string
		state ThreadState
		want  bool
	}{
		{
			name: "no attached provider session yet does not block steering",
			state: ThreadState{
				Thread: t3rpc.ThreadSummary{ID: "th-1"},
				Runs:   []t3rpc.RunSummary{{ID: "r1", Ordinal: 1, Status: "running"}},
			},
			want: true,
		},
		{
			name: "provider with supportsActiveSteering allows steer",
			state: ThreadState{
				Thread:           t3rpc.ThreadSummary{ID: "th-1", ActiveProviderThreadID: strPtr("pt-1")},
				Runs:             []t3rpc.RunSummary{{ID: "r1", Ordinal: 1, Status: "running", ProviderThreadID: strPtr("pt-1")}},
				ProviderThreads:  []t3rpc.ProviderThread{{ID: "pt-1", AppThreadID: "th-1", ProviderSessionID: strPtr("ps-1")}},
				ProviderSessions: []t3rpc.ProviderSession{{ID: "ps-1", Status: "running", Capabilities: steerableCaps}},
			},
			want: true,
		},
		{
			name: "provider with interrupt+restart steering allows steer",
			state: ThreadState{
				Thread:           t3rpc.ThreadSummary{ID: "th-1"},
				Runs:             []t3rpc.RunSummary{{ID: "r1", Ordinal: 1, Status: "running"}},
				ProviderSessions: []t3rpc.ProviderSession{{ID: "ps-1", Status: "running", Capabilities: restartSteerCaps}},
			},
			want: true,
		},
		{
			name: "provider without steering capability blocks steer",
			state: ThreadState{
				Thread:           t3rpc.ThreadSummary{ID: "th-1"},
				Runs:             []t3rpc.RunSummary{{ID: "r1", Ordinal: 1, Status: "running"}},
				ProviderSessions: []t3rpc.ProviderSession{{ID: "ps-1", Status: "running", Capabilities: noSteerCaps}},
			},
			want: false,
		},
		{
			name: "run_interrupt_request on active run blocks steer",
			state: ThreadState{
				Thread:           t3rpc.ThreadSummary{ID: "th-1"},
				Runs:             []t3rpc.RunSummary{{ID: "r1", Ordinal: 1, Status: "running"}},
				ProviderSessions: []t3rpc.ProviderSession{{ID: "ps-1", Status: "running", Capabilities: steerableCaps}},
				TurnItems: []t3rpc.TurnItem{
					{ID: "ti-stop", Type: t3rpc.TurnItemTypeRunInterruptRequest, RunID: strPtr("r1")},
				},
			},
			want: false,
		},
		{
			name: "run_interrupt_request on older run does not block active run",
			state: ThreadState{
				Thread: t3rpc.ThreadSummary{ID: "th-1"},
				Runs: []t3rpc.RunSummary{
					{ID: "r1", Ordinal: 1, Status: "interrupted"},
					{ID: "r2", Ordinal: 2, Status: "running"},
				},
				ProviderSessions: []t3rpc.ProviderSession{{ID: "ps-1", Status: "running", Capabilities: steerableCaps}},
				TurnItems: []t3rpc.TurnItem{
					{ID: "ti-stop", Type: t3rpc.TurnItemTypeRunInterruptRequest, RunID: strPtr("r1")},
				},
			},
			want: true,
		},
		{
			name: "exact /compact blocks steer before compaction settles",
			state: ThreadState{
				Thread:           t3rpc.ThreadSummary{ID: "th-1"},
				Runs:             []t3rpc.RunSummary{{ID: "r1", Ordinal: 1, Status: "running", UserMessageID: "m1"}},
				Messages:         []t3rpc.ConversationMessage{{ID: "m1", Role: "user", Text: "  /COMPACT  "}},
				VisibleItems:     visibleUser("r1", "  /COMPACT  "),
				ProviderSessions: []t3rpc.ProviderSession{{ID: "ps-1", Status: "running", Capabilities: steerDuringCompactionCaps}},
			},
			want: false,
		},
		{
			name: "/compact with arguments does not trigger compactCommandIsActive before compaction starts",
			state: ThreadState{
				Thread:           t3rpc.ThreadSummary{ID: "th-1"},
				Runs:             []t3rpc.RunSummary{{ID: "r1", Ordinal: 1, Status: "running", UserMessageID: "m1"}},
				Messages:         []t3rpc.ConversationMessage{{ID: "m1", Role: "user", Text: "  /COMPACT focus on tests"}},
				VisibleItems:     visibleUser("r1", "  /COMPACT focus on tests"),
				ProviderSessions: []t3rpc.ProviderSession{{ID: "ps-1", Status: "running", Capabilities: steerDuringCompactionCaps}},
			},
			want: true,
		},
		{
			name: "exact /compact allows steer once compaction settled",
			state: ThreadState{
				Thread:           t3rpc.ThreadSummary{ID: "th-1"},
				Runs:             []t3rpc.RunSummary{{ID: "r1", Ordinal: 1, Status: "running", UserMessageID: "m1"}},
				Messages:         []t3rpc.ConversationMessage{{ID: "m1", Role: "user", Text: "/compact"}},
				VisibleItems:     visibleUser("r1", "/compact"),
				ProviderSessions: []t3rpc.ProviderSession{{ID: "ps-1", Status: "running", Capabilities: steerableCaps}},
				TurnItems: []t3rpc.TurnItem{
					{ID: "ti-c", Type: t3rpc.TurnItemTypeCompaction, RunID: strPtr("r1"), Status: "completed"},
				},
			},
			want: true,
		},
		{
			name: "running auto compaction blocks steer when activeSteeringDuringCompaction is false",
			state: ThreadState{
				Thread:           t3rpc.ThreadSummary{ID: "th-1"},
				Runs:             []t3rpc.RunSummary{{ID: "r1", Ordinal: 1, Status: "running", UserMessageID: "m1"}},
				Messages:         []t3rpc.ConversationMessage{{ID: "m1", Role: "user", Text: "fix bug"}},
				ProviderSessions: []t3rpc.ProviderSession{{ID: "ps-1", Status: "running", Capabilities: steerableCaps}},
				TurnItems: []t3rpc.TurnItem{
					{ID: "ti-c", Type: t3rpc.TurnItemTypeCompaction, RunID: strPtr("r1"), Status: "running"},
				},
			},
			want: false,
		},
		{
			name: "running auto compaction allows steer when activeSteeringDuringCompaction is true",
			state: ThreadState{
				Thread:           t3rpc.ThreadSummary{ID: "th-1"},
				Runs:             []t3rpc.RunSummary{{ID: "r1", Ordinal: 1, Status: "running", UserMessageID: "m1"}},
				Messages:         []t3rpc.ConversationMessage{{ID: "m1", Role: "user", Text: "fix bug"}},
				ProviderSessions: []t3rpc.ProviderSession{{ID: "ps-1", Status: "running", Capabilities: steerDuringCompactionCaps}},
				TurnItems: []t3rpc.TurnItem{
					{ID: "ti-c", Type: t3rpc.TurnItemTypeCompaction, RunID: strPtr("r1"), Status: "running"},
				},
			},
			want: true,
		},
		{
			name: "running compaction on /compact with arguments blocks steer even if activeSteeringDuringCompaction is true",
			state: ThreadState{
				Thread:           t3rpc.ThreadSummary{ID: "th-1"},
				Runs:             []t3rpc.RunSummary{{ID: "r1", Ordinal: 1, Status: "running", UserMessageID: "m1"}},
				Messages:         []t3rpc.ConversationMessage{{ID: "m1", Role: "user", Text: "  /COMPACT focus on tests"}},
				VisibleItems:     visibleUser("r1", "  /COMPACT focus on tests"),
				ProviderSessions: []t3rpc.ProviderSession{{ID: "ps-1", Status: "running", Capabilities: steerDuringCompactionCaps}},
				TurnItems: []t3rpc.TurnItem{
					{ID: "ti-c", Type: t3rpc.TurnItemTypeCompaction, RunID: strPtr("r1"), Status: "running"},
				},
			},
			want: false,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := tc.state.CanSteer(); got != tc.want {
				t.Fatalf("CanSteer() = %v, want %v", got, tc.want)
			}
		})
	}
}

func TestThreadStateQueuedMessages_ThreadWorkflows(t *testing.T) {
	// Early return when no queued runs exist.
	idle := ThreadState{
		Runs:     []t3rpc.RunSummary{{ID: "r1", Ordinal: 1, Status: "running", UserMessageID: "m1"}},
		Messages: []t3rpc.ConversationMessage{{ID: "m1", Text: "running"}},
	}
	if got := idle.QueuedMessages(); got != nil {
		t.Fatalf("expected nil queued messages when no queued runs, got %+v", got)
	}

	s := ThreadState{
		Runs: []t3rpc.RunSummary{
			{ID: "r-active", Ordinal: 1, Status: "running", UserMessageID: "m-active"},
			{ID: "r-later", Ordinal: 4, Status: "queued", UserMessageID: "m-later", QueuePosition: intPtr(2)},
			{ID: "r-auto-del", Ordinal: 2, Status: "queued", UserMessageID: "m-del"},
			{ID: "r-auto-notif", Ordinal: 3, Status: "queued", UserMessageID: "m-notif"},
			{ID: "r-first", Ordinal: 5, Status: "queued", UserMessageID: "m-guest", QueuePosition: intPtr(1), QueueHeld: true},
			{ID: "r-missing-msg", Ordinal: 6, Status: "queued", UserMessageID: "m-missing"},
		},
		Messages: []t3rpc.ConversationMessage{
			{ID: "m-active", Text: "running"},
			{ID: "m-later", Text: "second in queue"},
			{ID: "m-del", Text: "subagent done", DelegatedCompletion: json.RawMessage(`{"parentRunId":"r1"}`)},
			{ID: "m-notif", Text: "wake", Notification: json.RawMessage(`{"summary":"done"}`)},
			{ID: "m-guest", Text: "[Guest Alice] hi", Context: &t3rpc.MessageContext{Guest: &t3rpc.GuestMessageContext{Text: "hi"}}},
		},
	}

	got := s.QueuedMessages()
	if len(got) != 3 {
		t.Fatalf("len(QueuedMessages) = %d, want 3: %+v", len(got), got)
	}
	if got[0].RunID != "r-first" || got[0].Text != "hi" || !got[0].QueueHeld {
		t.Fatalf("queued[0] = %+v, want r-first guest text + held", got[0])
	}
	if got[1].RunID != "r-later" || got[1].Text != "second in queue" {
		t.Fatalf("queued[1] = %+v, want r-later", got[1])
	}
	if got[2].RunID != "r-missing-msg" || got[2].Text != "Queued message" {
		t.Fatalf("queued[2] = %+v, want r-missing-msg fallback text", got[2])
	}
}

func TestThreadStatePhaseAndIsRunning_SessionLogicAndThreadExecution(t *testing.T) {
	tests := []struct {
		name        string
		runs        []t3rpc.RunSummary
		wantPhase   ThreadPhase
		wantRunning bool
	}{
		{
			name:        "no runs is ready",
			runs:        nil,
			wantPhase:   ThreadPhaseReady,
			wantRunning: false,
		},
		{
			name:        "preparing run is connecting (running)",
			runs:        []t3rpc.RunSummary{{ID: "r1", Ordinal: 1, Status: "preparing"}},
			wantPhase:   ThreadPhaseConnecting,
			wantRunning: true,
		},
		{
			name:        "starting run is connecting (running)",
			runs:        []t3rpc.RunSummary{{ID: "r1", Ordinal: 1, Status: "starting"}},
			wantPhase:   ThreadPhaseConnecting,
			wantRunning: true,
		},
		{
			name:        "running run is running",
			runs:        []t3rpc.RunSummary{{ID: "r1", Ordinal: 1, Status: "running"}},
			wantPhase:   ThreadPhaseRunning,
			wantRunning: true,
		},
		{
			name:        "waiting run is running",
			runs:        []t3rpc.RunSummary{{ID: "r1", Ordinal: 1, Status: "waiting"}},
			wantPhase:   ThreadPhaseRunning,
			wantRunning: true,
		},
		{
			name:        "unheld queued run is connecting (running)",
			runs:        []t3rpc.RunSummary{{ID: "r1", Ordinal: 1, Status: "queued"}},
			wantPhase:   ThreadPhaseConnecting,
			wantRunning: true,
		},
		{
			name:        "held queued run alone is ready",
			runs:        []t3rpc.RunSummary{{ID: "r1", Ordinal: 1, Status: "queued", QueueHeld: true}},
			wantPhase:   ThreadPhaseReady,
			wantRunning: false,
		},
		{
			name:        "completed run is ready",
			runs:        []t3rpc.RunSummary{{ID: "r1", Ordinal: 1, Status: "completed"}},
			wantPhase:   ThreadPhaseReady,
			wantRunning: false,
		},
		{
			name:        "interrupted and failed runs are ready",
			runs:        []t3rpc.RunSummary{{ID: "r1", Ordinal: 1, Status: "interrupted"}, {ID: "r2", Ordinal: 2, Status: "failed"}},
			wantPhase:   ThreadPhaseReady,
			wantRunning: false,
		},
		{
			name: "cancelled run after completed run stays ready",
			runs: []t3rpc.RunSummary{
				{ID: "r1", Ordinal: 1, Status: "completed"},
				{ID: "r2", Ordinal: 2, Status: "cancelled"},
			},
			wantPhase:   ThreadPhaseReady,
			wantRunning: false,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			s := ThreadState{Loaded: true, Runs: tc.runs}
			if got := s.Phase(); got != tc.wantPhase {
				t.Fatalf("Phase() = %q, want %q", got, tc.wantPhase)
			}
			if got := s.IsRunning(); got != tc.wantRunning {
				t.Fatalf("IsRunning() = %v, want %v", got, tc.wantRunning)
			}
		})
	}
}

func TestThreadStateProviderSessionAndThreadEvents(t *testing.T) {
	var s ThreadState
	if _, err := s.Apply(makeThreadSnapshot(1, &t3rpc.ThreadProjection{
		Thread: t3rpc.ThreadSummary{ID: "th-1"},
	})); err != nil {
		t.Fatalf("snapshot: %v", err)
	}

	// Attach session with no steering -> CanSteer becomes false.
	if _, err := s.Apply(t3rpc.ThreadStreamItem{
		Kind:     "event",
		Sequence: 2,
		Event: &t3rpc.ThreadDomainEvent{
			ThreadID: "th-1",
			Type:     "provider-session.attached",
			Payload:  mustRaw(t, t3rpc.ProviderSession{ID: "ps-1", Status: "ready"}),
		},
	}); err != nil {
		t.Fatalf("provider-session.attached: %v", err)
	}
	if s.CanSteer() {
		t.Fatalf("expected CanSteer=false with non-steerable session")
	}

	// Queued placeholder provider thread must NOT overwrite ActiveProviderThreadID.
	if _, err := s.Apply(t3rpc.ThreadStreamItem{
		Kind:     "event",
		Sequence: 3,
		Event: &t3rpc.ThreadDomainEvent{
			ThreadID: "th-1",
			Type:     "provider-thread.updated",
			Payload:  mustRaw(t, t3rpc.ProviderThread{ID: "pt-placeholder", AppThreadID: "th-1", Status: "not_loaded"}),
		},
	}); err != nil {
		t.Fatalf("provider-thread.updated placeholder: %v", err)
	}
	if s.Thread.ActiveProviderThreadID != nil {
		t.Fatalf("placeholder overwrote ActiveProviderThreadID: %v", *s.Thread.ActiveProviderThreadID)
	}

	// Active provider thread updates ActiveProviderThreadID.
	if _, err := s.Apply(t3rpc.ThreadStreamItem{
		Kind:     "event",
		Sequence: 4,
		Event: &t3rpc.ThreadDomainEvent{
			ThreadID: "th-1",
			Type:     "provider-thread.updated",
			Payload:  mustRaw(t, t3rpc.ProviderThread{ID: "pt-1", AppThreadID: "th-1", Status: "active", ProviderSessionID: strPtr("ps-1")}),
		},
	}); err != nil {
		t.Fatalf("provider-thread.updated active: %v", err)
	}
	if s.Thread.ActiveProviderThreadID == nil || *s.Thread.ActiveProviderThreadID != "pt-1" {
		t.Fatalf("ActiveProviderThreadID not updated: %v", s.Thread.ActiveProviderThreadID)
	}

	// Detach session -> no session left, CanSteer returns true.
	if _, err := s.Apply(t3rpc.ThreadStreamItem{
		Kind:     "event",
		Sequence: 5,
		Event: &t3rpc.ThreadDomainEvent{
			ThreadID: "th-1",
			Type:     "provider-session.detached",
			Payload:  mustRaw(t, t3rpc.ProviderSessionDetached{ProviderSessionID: "ps-1"}),
		},
	}); err != nil {
		t.Fatalf("provider-session.detached: %v", err)
	}
	if len(s.ProviderSessions) != 0 || !s.CanSteer() {
		t.Fatalf("expected detached session removed and CanSteer=true")
	}
}

// The server sends the cursor to collapsed work once; later updates of the item keep it
// (orchestrationV2Projection.ts).
func TestThreadStateTurnItemUpdateKeepsDeferredWork(t *testing.T) {
	var s ThreadState
	update := func(seq int64, payload string) {
		t.Helper()
		if _, err := s.Apply(t3rpc.ThreadStreamItem{Kind: "event", Sequence: seq, Event: &t3rpc.ThreadDomainEvent{
			ThreadID: "th-1", Type: "turn-item.updated", Payload: json.RawMessage(payload),
		}}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := s.Apply(makeThreadSnapshot(1, &t3rpc.ThreadProjection{Thread: t3rpc.ThreadSummary{ID: "th-1"}})); err != nil {
		t.Fatal(err)
	}
	first := t3rpc.DeferredWork{Cursor: "c-1", ItemCount: 3, LastOrdinal: 7}
	update(2, `{"id":"w1","type":"command_execution","ordinal":1,"status":"running","input":"Preparing workspace",
		"deferredWork":{"cursor":"c-1","itemCount":3,"lastOrdinal":7}}`)
	update(3, `{"id":"w1","type":"command_execution","ordinal":1,"status":"completed","input":"Preparing workspace"}`)
	update(4, `{"id":"w1","type":"command_execution","ordinal":1,"status":"completed","input":"Preparing workspace",
		"deferredWork":{"cursor":"c-2","itemCount":5,"lastOrdinal":9}}`)

	if got := s.TurnItems[0]; got.Status != "completed" || got.DeferredWork == nil || *got.DeferredWork != first {
		t.Fatalf("turn item = status %q, deferred work %+v; want completed, %+v", got.Status, got.DeferredWork, first)
	}
	if got := s.VisibleItems[0].Item.DeferredWork; got == nil || *got != first {
		t.Fatalf("visible item deferred work = %+v, want %+v", got, first)
	}
}
