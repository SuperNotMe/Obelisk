package state

import (
	"reflect"
	"slices"

	"obelisk/clients/mygo/internal/t3rpc"
)

// SidebarThread is a top-level active thread rendered in the sidebar.
type SidebarThread struct {
	ID               string
	ProjectID        string
	Title            string
	Status           string
	Running          bool
	PendingApproval  bool
	PendingUserInput bool
	UpdatedAt        string
}

// SidebarProject groups listed active threads under their project.
type SidebarProject struct {
	ID            string
	Title         string
	WorkspaceRoot string
	Threads       []SidebarThread
}

// ShellState holds the reduced orchestration.subscribeShell state.
// Mutated on the UI main thread only; not concurrency-safe.
type ShellState struct {
	Sequence int64
	Projects []t3rpc.ProjectShell
	Threads  []t3rpc.ThreadShell
}

// Apply reduces one subscribeShell stream item (shellReducer.ts).
func (s *ShellState) Apply(item t3rpc.ShellStreamItem) bool {
	switch item.Kind {
	case "snapshot":
		// A metadata-only refresh changes repository identities, which the sidebar does not show.
		if item.Snapshot == nil || item.ResolvedRepositoryIdentityRoots != nil {
			return false
		}
		s.Sequence = item.Snapshot.SnapshotSequence
		s.Projects = slices.Clone(item.Snapshot.Projects)
		s.Threads = slices.Clone(item.Snapshot.Threads)
		return true
	case "synchronized", "snapshot-required":
		return false
	}

	if item.Sequence <= s.Sequence {
		return false
	}

	switch item.Kind {
	case "project.updated":
		if item.Project == nil {
			return false
		}
		id := item.Project.ID
		s.Projects = upsertBy(s.Projects, *item.Project, func(p t3rpc.ProjectShell) bool { return p.ID == id })
		s.Sequence = item.Sequence
		return true
	case "project.removed":
		s.Projects = removeBy(s.Projects, func(p t3rpc.ProjectShell) bool { return p.ID == item.ProjectID })
		s.Sequence = item.Sequence
		return true
	case "thread.updated":
		if item.Thread == nil {
			return false
		}
		id := item.Thread.ID
		if item.Location == "active" {
			// The server resends unchanged shells every 5 seconds to advance resume cursors (ShellStream.ts).
			if i := slices.IndexFunc(s.Threads, func(t t3rpc.ThreadShell) bool { return t.ID == id }); i >= 0 && reflect.DeepEqual(s.Threads[i], *item.Thread) {
				s.Sequence = item.Sequence
				return false
			}
			s.Threads = upsertBy(s.Threads, *item.Thread, func(t t3rpc.ThreadShell) bool { return t.ID == id })
		} else {
			s.Threads = removeBy(s.Threads, func(t t3rpc.ThreadShell) bool { return t.ID == id })
		}
		s.Sequence = item.Sequence
		return true
	case "thread.removed":
		s.Threads = removeBy(s.Threads, func(t t3rpc.ThreadShell) bool { return t.ID == item.ThreadID })
		s.Sequence = item.Sequence
		return true
	default:
		s.Sequence = item.Sequence
		return false
	}
}

// IsListedThreadLineage mirrors orchestrationV2.ts isListedThreadLineage.
func IsListedThreadLineage(lineage *t3rpc.ThreadLineage) bool {
	if lineage == nil {
		return true
	}
	if lineage.RelationshipToParent != nil && *lineage.RelationshipToParent == "subagent" {
		return false
	}
	return !lineage.SideChat && !lineage.WorkflowStep
}

// Sidebar derives the project-grouped list of non-deleted, non-archived, top-level threads.
func (s *ShellState) Sidebar() []SidebarProject {
	byProject := make(map[string][]SidebarThread, len(s.Projects))
	for _, t := range s.Threads {
		if t.DeletedAt != nil || t.ArchivedAt != nil || !IsListedThreadLineage(t.Lineage) {
			continue
		}
		byProject[t.ProjectID] = append(byProject[t.ProjectID], SidebarThread{
			ID:               t.ID,
			ProjectID:        t.ProjectID,
			Title:            t.Title,
			Status:           t.Status,
			Running:          isShellThreadRunning(t),
			PendingApproval:  hasSidebarPendingApproval(t.PendingRuntimeRequest),
			PendingUserInput: t.PendingRuntimeRequest != nil && t.PendingRuntimeRequest.Kind == "user_input",
			UpdatedAt:        t.UpdatedAt,
		})
	}

	out := make([]SidebarProject, 0, len(s.Projects))
	for _, p := range s.Projects {
		threads := byProject[p.ID]
		slices.SortFunc(threads, func(a, b SidebarThread) int {
			if a.UpdatedAt != b.UpdatedAt {
				if a.UpdatedAt > b.UpdatedAt {
					return -1
				}
				return 1
			}
			if a.ID < b.ID {
				return -1
			}
			if a.ID > b.ID {
				return 1
			}
			return 0
		})
		out = append(out, SidebarProject{
			ID:            p.ID,
			Title:         p.Title,
			WorkspaceRoot: p.WorkspaceRoot,
			Threads:       threads,
		})
	}
	return out
}

func isShellThreadRunning(t t3rpc.ThreadShell) bool {
	if isLiveRunStatus(t.Status) {
		return true
	}
	return t.ActivityRunStatus != nil && isLiveRunStatus(*t.ActivityRunStatus)
}

func isLiveRunStatus(status string) bool {
	switch status {
	case "preparing", "queued", "starting", "running", "waiting":
		return true
	default:
		return false
	}
}

// Mirrors models.ts: sidebar pending approval excludes only user_input and auth_refresh.
func hasSidebarPendingApproval(req *t3rpc.PendingRuntimeRequestHeader) bool {
	return req != nil && req.Kind != "" && req.Kind != "user_input" && req.Kind != "auth_refresh"
}
