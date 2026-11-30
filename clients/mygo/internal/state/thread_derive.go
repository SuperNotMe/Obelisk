package state

import (
	"bytes"
	"encoding/json"
	"regexp"
	"slices"
	"strings"

	"obelisk/clients/mygo/internal/t3rpc"
)

var compactCommandPattern = regexp.MustCompile(`(?i)^/compact(?:\s|$)`)

// ThreadPhase mirrors SessionPhase derived from thread runs (session-logic.ts).
type ThreadPhase string

const (
	ThreadPhaseReady      ThreadPhase = "ready"
	ThreadPhaseConnecting ThreadPhase = "connecting"
	ThreadPhaseRunning    ThreadPhase = "running"
)

// PendingApproval joins a pending runtime request with its approval_request turn item (threadRequests.ts).
type PendingApproval struct {
	RequestID          string
	RequestKind        string
	Prompt             string
	Reason             string
	AppName            string
	ResponseCapability string
	Options            []t3rpc.ProviderApprovalOption
}

// QueuedMessage is a read-only view of a user-authored queued run (threadWorkflows.ts).
type QueuedMessage struct {
	RunID     string
	Text      string
	QueueHeld bool
}

// ActiveRun returns a copy of the latest run in an active status (threadWorkflows.ts).
func (s *ThreadState) ActiveRun() *t3rpc.RunSummary {
	for i := len(s.Runs) - 1; i >= 0; i-- {
		if isActiveRunStatus(s.Runs[i].Status) {
			run := s.Runs[i]
			return &run
		}
	}
	return nil
}

// Phase derives the thread execution phase (session-logic.ts, threadExecution.ts).
func (s *ThreadState) Phase() ThreadPhase {
	run, ok := s.activityRun()
	if !ok {
		return ThreadPhaseReady
	}
	switch run.Status {
	case "preparing", "starting", "queued":
		return ThreadPhaseConnecting
	case "running", "waiting":
		return ThreadPhaseRunning
	default:
		return ThreadPhaseReady
	}
}

// IsRunning reports whether the composer should treat the thread as running.
func (s *ThreadState) IsRunning() bool {
	p := s.Phase()
	return p == ThreadPhaseRunning || p == ThreadPhaseConnecting
}

// CanSteer reports whether a follow-up send can steer the active run
// (threadWorkflows.ts, composerDispatch.ts, ChatView.tsx).
func (s *ThreadState) CanSteer() bool {
	session := s.resolveProviderSession()
	if session != nil && !supportsSteering(session.Capabilities.Turns) {
		return false
	}
	activeRun := s.ActiveRun()
	if activeRun == nil {
		return true
	}
	if s.runStopRequested(activeRun.ID) {
		return false
	}

	compactionRunning := false
	compactionSettled := false
	for _, ti := range s.TurnItems {
		if ti.Type != t3rpc.TurnItemTypeCompaction || ti.RunID == nil || *ti.RunID != activeRun.ID {
			continue
		}
		switch ti.Status {
		case "running":
			compactionRunning = true
		case "completed", "failed", "interrupted", "cancelled":
			compactionSettled = true
		}
	}

	if s.compactCommandIsActive(activeRun.ID, compactionSettled) {
		return false
	}
	if !compactionRunning {
		return true
	}
	if session == nil || !session.Capabilities.Turns.ActiveSteeringDuringCompaction {
		return false
	}
	return !s.isRunCompactCommand(*activeRun)
}

// QueuedMessages derives the read-only list of user-authored queued messages
// sorted by queuePosition ?? ordinal (threadWorkflows.ts).
func (s *ThreadState) QueuedMessages() []QueuedMessage {
	hasQueued := false
	for _, r := range s.Runs {
		if r.Status == "queued" {
			hasQueued = true
			break
		}
	}
	if !hasQueued {
		return nil
	}

	autoMsgIDs := make(map[string]struct{})
	msgByID := make(map[string]t3rpc.ConversationMessage, len(s.Messages))
	for _, m := range s.Messages {
		msgByID[m.ID] = m
		if hasJSONValue(m.DelegatedCompletion) || hasJSONValue(m.Notification) {
			autoMsgIDs[m.ID] = struct{}{}
		}
	}

	var queuedRuns []t3rpc.RunSummary
	for _, r := range s.Runs {
		if r.Status != "queued" {
			continue
		}
		if _, isAuto := autoMsgIDs[r.UserMessageID]; isAuto {
			continue
		}
		queuedRuns = append(queuedRuns, r)
	}
	if len(queuedRuns) == 0 {
		return nil
	}

	slices.SortFunc(queuedRuns, func(a, b t3rpc.RunSummary) int {
		posA, posB := a.Ordinal, b.Ordinal
		if a.QueuePosition != nil {
			posA = *a.QueuePosition
		}
		if b.QueuePosition != nil {
			posB = *b.QueuePosition
		}
		if posA != posB {
			return posA - posB
		}
		return a.Ordinal - b.Ordinal
	})

	out := make([]QueuedMessage, 0, len(queuedRuns))
	for _, r := range queuedRuns {
		text := "Queued message"
		if m, ok := msgByID[r.UserMessageID]; ok {
			if m.Context != nil && m.Context.Guest != nil {
				text = m.Context.Guest.Text
			} else {
				text = m.Text
			}
		}
		out = append(out, QueuedMessage{
			RunID:     r.ID,
			Text:      text,
			QueueHeld: r.QueueHeld,
		})
	}
	return out
}

// PendingApprovals joins pending approval runtime requests with their approval_request turn items (threadRequests.ts).
func (s *ThreadState) PendingApprovals() []PendingApproval {
	var out []PendingApproval
	for _, req := range s.RuntimeRequests {
		if req.Status != "pending" || !isApprovalRequestKind(req.Kind) {
			continue
		}
		respCap := "not_resumable"
		if req.ResponseCapability.Type == "live" {
			respCap = "live"
		}
		approval := PendingApproval{
			RequestID:          req.ID,
			RequestKind:        req.Kind,
			ResponseCapability: respCap,
		}
		for i := len(s.TurnItems) - 1; i >= 0; i-- {
			ti := s.TurnItems[i]
			if ti.Type == t3rpc.TurnItemTypeApprovalRequest &&
				ti.ApprovalRequest != nil &&
				ti.ApprovalRequest.RequestID == req.ID {
				approval.Prompt = ti.ApprovalRequest.Prompt
				approval.Reason = ti.ApprovalRequest.Reason
				approval.AppName = ti.ApprovalRequest.AppName
				if len(ti.ApprovalRequest.Options) > 0 {
					approval.Options = slices.Clone(ti.ApprovalRequest.Options)
				}
				break
			}
		}
		out = append(out, approval)
	}
	return out
}

func (s *ThreadState) activityRun() (t3rpc.RunSummary, bool) {
	var best t3rpc.RunSummary
	found := false
	for _, r := range s.Runs {
		if !isActiveRunStatus(r.Status) {
			continue
		}
		if !found || r.Ordinal > best.Ordinal {
			best = r
			found = true
		}
	}
	if found {
		return best, true
	}
	return latestUnheldRun(s.Runs)
}

func latestUnheldRun(runs []t3rpc.RunSummary) (t3rpc.RunSummary, bool) {
	var latest t3rpc.RunSummary
	found := false
	for _, r := range runs {
		if r.Status == "queued" && r.QueueHeld {
			continue
		}
		if !found || r.Ordinal > latest.Ordinal {
			latest = r
			found = true
		}
	}
	return latest, found
}

func (s *ThreadState) resolveProviderSession() *t3rpc.ProviderSession {
	activeRun := s.ActiveRun()
	var providerThreadID *string
	if activeRun != nil && activeRun.ProviderThreadID != nil {
		providerThreadID = activeRun.ProviderThreadID
	} else {
		providerThreadID = s.Thread.ActiveProviderThreadID
	}

	var attached *t3rpc.ProviderThread
	if providerThreadID != nil {
		for i := range s.ProviderThreads {
			if s.ProviderThreads[i].ID == *providerThreadID {
				attached = &s.ProviderThreads[i]
				break
			}
		}
	}
	if attached == nil {
		for i := range s.ProviderThreads {
			pt := &s.ProviderThreads[i]
			if pt.AppThreadID == s.Thread.ID && pt.ProviderSessionID != nil {
				attached = pt
				break
			}
		}
	}
	if attached != nil && attached.ProviderSessionID != nil {
		for i := range s.ProviderSessions {
			if s.ProviderSessions[i].ID == *attached.ProviderSessionID {
				return &s.ProviderSessions[i]
			}
		}
		return nil
	}
	for i := len(s.ProviderSessions) - 1; i >= 0; i-- {
		ps := &s.ProviderSessions[i]
		if ps.Status != "stopped" && ps.Status != "error" {
			return ps
		}
	}
	return nil
}

func (s *ThreadState) runStopRequested(runID string) bool {
	for _, ti := range s.TurnItems {
		if ti.Type == t3rpc.TurnItemTypeRunInterruptRequest && ti.RunID != nil && *ti.RunID == runID {
			return true
		}
	}
	return false
}

// compactCommandIsActive mirrors ChatView.tsx: exact "/compact" on the latest visible user message
// for the active run blocks steering until compaction settles.
func (s *ThreadState) compactCommandIsActive(activeRunID string, compactionSettled bool) bool {
	if compactionSettled {
		return false
	}
	for i := len(s.VisibleItems) - 1; i >= 0; i-- {
		item := s.VisibleItems[i].Item
		if item.Type != t3rpc.TurnItemTypeUserMessage {
			continue
		}
		if item.UserMessage == nil || item.RunID == nil || *item.RunID != activeRunID {
			return false
		}
		return strings.EqualFold(strings.TrimSpace(item.UserMessage.Text), "/compact")
	}
	return false
}

// isRunCompactCommand mirrors composerDispatch.ts compactionBlocksSteering for running compactions.
func (s *ThreadState) isRunCompactCommand(run t3rpc.RunSummary) bool {
	if run.UserMessageID == "" {
		return false
	}
	text, ok := s.latestMessageText(run.UserMessageID)
	return ok && compactCommandPattern.MatchString(strings.TrimSpace(text))
}

func (s *ThreadState) latestMessageText(messageID string) (string, bool) {
	for i := len(s.Messages) - 1; i >= 0; i-- {
		if s.Messages[i].ID == messageID {
			return s.Messages[i].Text, true
		}
	}
	return "", false
}

func supportsSteering(turns t3rpc.TurnCapabilities) bool {
	return turns.SupportsActiveSteering || (turns.SupportsInterrupt && turns.SupportsSteeringByInterruptRestart)
}

func isActiveRunStatus(status string) bool {
	switch status {
	case "preparing", "starting", "running", "waiting":
		return true
	default:
		return false
	}
}

// Mirrors threadRequests.ts: approval list excludes user_input, auth_refresh, dynamic_tool_call.
func isApprovalRequestKind(kind string) bool {
	switch kind {
	case "", "user_input", "auth_refresh", "dynamic_tool_call":
		return false
	default:
		return true
	}
}

func hasJSONValue(raw json.RawMessage) bool {
	trimmed := bytes.TrimSpace(raw)
	return len(trimmed) > 0 && !bytes.Equal(trimmed, []byte("null"))
}
