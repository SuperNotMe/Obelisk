package state

import (
	"encoding/json"
	"fmt"
	"slices"

	"obelisk/clients/mygo/internal/t3rpc"
)

// ThreadState holds the reduced orchestration.subscribeThread state for one thread.
// Mutated on the UI main thread only; not concurrency-safe.
type ThreadState struct {
	Sequence         int64
	Loaded           bool
	Thread           t3rpc.ThreadSummary
	Runs             []t3rpc.RunSummary
	Attempts         []t3rpc.RunAttempt
	ProviderSessions []t3rpc.ProviderSession
	ProviderThreads  []t3rpc.ProviderThread
	RuntimeRequests  []t3rpc.RuntimeRequest
	Messages         []t3rpc.ConversationMessage
	TurnItems        []t3rpc.TurnItem
	VisibleItems     []t3rpc.ProjectedTurnItem
}

// Apply reduces one subscribeThread stream item (orchestrationV2Projection.ts).
func (s *ThreadState) Apply(item t3rpc.ThreadStreamItem) (bool, error) {
	switch item.Kind {
	case "snapshot":
		if item.Projection == nil {
			return false, nil
		}
		p := item.Projection
		s.Sequence = item.SnapshotSequence
		s.Loaded = true
		s.Thread = p.Thread
		s.Runs = slices.Clone(p.Runs)
		s.Attempts = slices.Clone(p.Attempts)
		s.ProviderSessions = slices.Clone(p.ProviderSessions)
		s.ProviderThreads = slices.Clone(p.ProviderThreads)
		s.RuntimeRequests = slices.Clone(p.RuntimeRequests)
		s.Messages = slices.Clone(p.Messages)
		s.TurnItems = slices.Clone(p.TurnItems)
		s.VisibleItems = slices.Clone(p.VisibleTurnItems)
		return true, nil
	case "synchronized":
		return false, nil
	case "event":
		if !s.Loaded || item.Sequence <= s.Sequence {
			return false, nil
		}
		if item.Event == nil {
			s.Sequence = item.Sequence
			return false, nil
		}
		if item.Event.ThreadID != "" && item.Event.ThreadID != s.Thread.ID {
			return false, nil
		}
		return s.applyDomainEvent(item.Sequence, *item.Event)
	default:
		if item.Sequence > s.Sequence {
			s.Sequence = item.Sequence
		}
		return false, nil
	}
}

func (s *ThreadState) applyDomainEvent(seq int64, ev t3rpc.ThreadDomainEvent) (bool, error) {
	s.Sequence = seq

	switch ev.Type {
	case "thread.created",
		"thread.archived",
		"thread.unarchived",
		"thread.deleted",
		"thread.settled",
		"thread.unsettled",
		"thread.snoozed",
		"thread.unsnoozed",
		"thread.auto-settle-set",
		"thread.pinned",
		"thread.unpinned",
		"thread.pin-reordered",
		"thread.active-reordered",
		"thread.tags-updated",
		"thread.tool-overrides-updated",
		"thread.visited",
		"thread.marked-unread",
		"thread.metadata-updated",
		"thread.pull-request-synced",
		"thread.issue-synced",
		"thread.runtime-mode-updated",
		"thread.interaction-mode-updated",
		"thread.model-selection-updated",
		"thread.provider-switched",
		"thread.guest-share-updated":
		var thread t3rpc.ThreadSummary
		if err := json.Unmarshal(ev.Payload, &thread); err != nil {
			return false, fmt.Errorf("decode %s: %w", ev.Type, err)
		}
		s.Thread = thread
		return true, nil

	case "run.created", "run.updated":
		var run t3rpc.RunSummary
		if err := json.Unmarshal(ev.Payload, &run); err != nil {
			return false, fmt.Errorf("decode %s: %w", ev.Type, err)
		}
		wasQueued := false
		if prev := findRun(s.Runs, run.ID); prev != nil && prev.Status == "queued" {
			wasQueued = true
		}
		s.Runs = upsertBy(s.Runs, run, func(r t3rpc.RunSummary) bool { return r.ID == run.ID })
		s.filterVisibleItems()
		if wasQueued && run.Status != "queued" {
			s.restoreQueuedUserItems(run.ID)
		}
		return true, nil

	case "run-attempt.created", "run-attempt.updated":
		var attempt t3rpc.RunAttempt
		if err := json.Unmarshal(ev.Payload, &attempt); err != nil {
			return false, fmt.Errorf("decode %s: %w", ev.Type, err)
		}
		s.Attempts = upsertBy(s.Attempts, attempt, func(a t3rpc.RunAttempt) bool { return a.ID == attempt.ID })
		s.filterVisibleItems()
		return true, nil

	case "provider-session.attached", "provider-session.updated":
		var session t3rpc.ProviderSession
		if err := json.Unmarshal(ev.Payload, &session); err != nil {
			return false, fmt.Errorf("decode %s: %w", ev.Type, err)
		}
		s.ProviderSessions = upsertBy(s.ProviderSessions, session, func(ps t3rpc.ProviderSession) bool { return ps.ID == session.ID })
		return true, nil

	case "provider-session.detached":
		var detached t3rpc.ProviderSessionDetached
		if err := json.Unmarshal(ev.Payload, &detached); err != nil {
			return false, fmt.Errorf("decode %s: %w", ev.Type, err)
		}
		s.ProviderSessions = removeBy(s.ProviderSessions, func(ps t3rpc.ProviderSession) bool { return ps.ID == detached.ProviderSessionID })
		return true, nil

	case "provider-thread.updated":
		var pt t3rpc.ProviderThread
		if err := json.Unmarshal(ev.Payload, &pt); err != nil {
			return false, fmt.Errorf("decode %s: %w", ev.Type, err)
		}
		s.ProviderThreads = upsertBy(s.ProviderThreads, pt, func(p t3rpc.ProviderThread) bool { return p.ID == pt.ID })
		if pt.AppThreadID == s.Thread.ID && !isQueuedProviderThreadPlaceholder(pt) {
			id := pt.ID
			s.Thread.ActiveProviderThreadID = &id
		}
		return true, nil

	case "runtime-request.updated":
		var req t3rpc.RuntimeRequest
		if err := json.Unmarshal(ev.Payload, &req); err != nil {
			return false, fmt.Errorf("decode %s: %w", ev.Type, err)
		}
		s.RuntimeRequests = upsertBy(s.RuntimeRequests, req, func(r t3rpc.RuntimeRequest) bool { return r.ID == req.ID })
		return true, nil

	case "message.updated":
		var msg t3rpc.ConversationMessage
		if err := json.Unmarshal(ev.Payload, &msg); err != nil {
			return false, fmt.Errorf("decode %s: %w", ev.Type, err)
		}
		s.Messages = upsertByReverse(s.Messages, msg, func(m t3rpc.ConversationMessage) bool { return m.ID == msg.ID })
		return true, nil

	case "turn-item.updated":
		var ti t3rpc.TurnItem
		if err := json.Unmarshal(ev.Payload, &ti); err != nil {
			return false, fmt.Errorf("decode %s: %w", ev.Type, err)
		}

		// Streamed updates land on the newest items, so search from the end.
		idx := -1
		for i := len(s.TurnItems) - 1; i >= 0; i-- {
			if s.TurnItems[i].ID == ti.ID {
				idx = i
				break
			}
		}
		var prevType string
		if idx == -1 {
			s.TurnItems = append(s.TurnItems, ti)
		} else {
			prev := s.TurnItems[idx]
			prevType = prev.Type
			// The cursor to collapsed work comes once; later updates of the item keep it
			// (orchestrationV2Projection.ts).
			if prev.DeferredWork != nil {
				ti.DeferredWork = prev.DeferredWork
			}
			s.TurnItems[idx] = ti
		}

		// Only interrupt requests affect other items' visibility (orchestrationV2Projection.ts).
		if ti.Type == t3rpc.TurnItemTypeRunInterruptRequest || prevType == t3rpc.TurnItemTypeRunInterruptRequest {
			s.filterVisibleItems()
		}
		if s.isTurnItemVisible(ti) {
			s.upsertVisibleTurnItem(ti)
		} else {
			s.removeVisibleItem(ti.ID)
		}
		return true, nil

	default:
		return false, nil
	}
}

// isTurnItemVisible mirrors orchestrationV2Timeline.ts.
func (s *ThreadState) isTurnItemVisible(item t3rpc.TurnItem) bool {
	var run *t3rpc.RunSummary
	if item.RunID != nil {
		run = findRun(s.Runs, *item.RunID)
	}
	return s.isTurnItemVisibleWithRun(item, run)
}

func (s *ThreadState) isTurnItemVisibleWithRun(item t3rpc.TurnItem, run *t3rpc.RunSummary) bool {
	if run != nil {
		if run.Status == "rolled_back" {
			return false
		}
		if item.Type == t3rpc.TurnItemTypeUserMessage &&
			item.UserMessage != nil &&
			item.UserMessage.InputIntent == "queued_turn" &&
			isHeldRun(*run) {
			return false
		}
	}
	return !s.isSupersededInterrupt(item)
}

func (s *ThreadState) isSupersededInterrupt(item t3rpc.TurnItem) bool {
	if item.Type != t3rpc.TurnItemTypeRunInterruptResult || item.RunID == nil || item.NodeID == nil {
		return false
	}
	superseded := false
	for _, a := range s.Attempts {
		if a.RunID == *item.RunID && a.RootNodeID == *item.NodeID && a.Status == "superseded" {
			superseded = true
			break
		}
	}
	if !superseded {
		return false
	}
	for _, candidate := range s.TurnItems {
		if candidate.Type == t3rpc.TurnItemTypeRunInterruptRequest &&
			candidate.RunID != nil &&
			*candidate.RunID == *item.RunID {
			return false
		}
	}
	return true
}

func (s *ThreadState) filterVisibleItems() {
	if len(s.VisibleItems) == 0 {
		return
	}
	runByID := make(map[string]*t3rpc.RunSummary, len(s.Runs))
	for i := range s.Runs {
		runByID[s.Runs[i].ID] = &s.Runs[i]
	}

	changed := false
	kept := s.VisibleItems[:0]
	for _, row := range s.VisibleItems {
		if row.Visibility == "local" {
			var run *t3rpc.RunSummary
			if row.Item.RunID != nil {
				run = runByID[*row.Item.RunID]
			}
			if !s.isTurnItemVisibleWithRun(row.Item, run) {
				changed = true
				continue
			}
		}
		kept = append(kept, row)
	}
	if changed {
		clear(s.VisibleItems[len(kept):])
		s.VisibleItems = kept
		renumberVisibleItems(s.VisibleItems, 0)
	}
}

func (s *ThreadState) upsertVisibleTurnItem(item t3rpc.TurnItem) {
	// Streamed updates land on the newest rows, so scan backwards.
	idx := -1
	for i := len(s.VisibleItems) - 1; i >= 0; i-- {
		if s.VisibleItems[i].SourceItemID == item.ID {
			idx = i
			break
		}
	}
	next := t3rpc.ProjectedTurnItem{
		Visibility:     "local",
		SourceThreadID: s.Thread.ID,
		SourceItemID:   item.ID,
		Item:           item,
	}
	if idx != -1 {
		prev := s.VisibleItems[idx]
		if prev.Visibility == "local" && prev.SourceThreadID == next.SourceThreadID && prev.Item.Ordinal == item.Ordinal {
			s.VisibleItems[idx].Item = item
			return
		}
		s.VisibleItems = slices.Delete(s.VisibleItems, idx, idx+1)
	}

	insertion := len(s.VisibleItems)
	for i := len(s.VisibleItems) - 1; i >= 0; i-- {
		row := s.VisibleItems[i]
		if row.Visibility != "local" {
			break
		}
		if row.Item.Ordinal > item.Ordinal || (row.Item.Ordinal == item.Ordinal && row.Item.ID > item.ID) {
			insertion = i
		} else {
			break
		}
	}

	if insertion == len(s.VisibleItems) {
		next.Position = insertion
		s.VisibleItems = append(s.VisibleItems, next)
		if idx != -1 {
			renumberVisibleItems(s.VisibleItems, idx)
		}
		return
	}
	s.VisibleItems = slices.Insert(s.VisibleItems, insertion, next)
	start := insertion
	if idx != -1 && idx < start {
		start = idx
	}
	renumberVisibleItems(s.VisibleItems, start)
}

func (s *ThreadState) removeVisibleItem(itemID string) {
	for i := len(s.VisibleItems) - 1; i >= 0; i-- {
		if s.VisibleItems[i].SourceItemID == itemID {
			s.VisibleItems = slices.Delete(s.VisibleItems, i, i+1)
			renumberVisibleItems(s.VisibleItems, i)
			return
		}
	}
}

func (s *ThreadState) restoreQueuedUserItems(runID string) {
	for _, ti := range s.TurnItems {
		if ti.RunID == nil || *ti.RunID != runID ||
			ti.Type != t3rpc.TurnItemTypeUserMessage ||
			ti.UserMessage == nil ||
			ti.UserMessage.InputIntent != "queued_turn" {
			continue
		}
		if s.isTurnItemVisible(ti) {
			s.upsertVisibleTurnItem(ti)
		}
	}
}

func isHeldRun(run t3rpc.RunSummary) bool {
	return run.Status == "queued" || (run.Status == "cancelled" && run.StartedAt == nil)
}

func isQueuedProviderThreadPlaceholder(pt t3rpc.ProviderThread) bool {
	return pt.Status == "not_loaded" &&
		pt.FirstRunOrdinal == nil &&
		!hasJSONValue(pt.NativeThreadRef) &&
		pt.ProviderSessionID == nil
}

func renumberVisibleItems(rows []t3rpc.ProjectedTurnItem, start int) {
	for i := start; i < len(rows); i++ {
		rows[i].Position = i
	}
}

func findRun(runs []t3rpc.RunSummary, id string) *t3rpc.RunSummary {
	for i := range runs {
		if runs[i].ID == id {
			return &runs[i]
		}
	}
	return nil
}
