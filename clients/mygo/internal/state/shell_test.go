package state

import (
	"encoding/json"
	"testing"

	"obelisk/clients/mygo/internal/t3rpc"
)

func strPtr(s string) *string { return &s }
func intPtr(n int) *int       { return &n }

func TestShellStateApply_ShellReducer(t *testing.T) {
	var s ShellState

	changed := s.Apply(t3rpc.ShellStreamItem{
		Kind: "snapshot",
		Snapshot: &t3rpc.ShellSnapshot{
			SchemaVersion:    1,
			SnapshotSequence: 10,
			Projects: []t3rpc.ProjectShell{
				{ID: "p1", Title: "Alpha", WorkspaceRoot: "/alpha"},
			},
			Threads: []t3rpc.ThreadShell{
				{ID: "t1", ProjectID: "p1", Title: "First", Status: "idle", UpdatedAt: "2026-11-29T10:00:00Z"},
			},
			ArchivedThreads: []t3rpc.ThreadShell{
				{ID: "t-old", ProjectID: "p1", Title: "Old", Status: "idle", ArchivedAt: strPtr("2026-11-28T00:00:00Z")},
			},
		},
	})
	if !changed || s.Sequence != 10 || len(s.Projects) != 1 || len(s.Threads) != 1 {
		t.Fatalf("unexpected snapshot state: changed=%v state=%+v", changed, s)
	}

	// Duplicate and out-of-order sequences must be discarded.
	if s.Apply(t3rpc.ShellStreamItem{
		Kind:     "project.updated",
		Sequence: 10,
		Project:  &t3rpc.ProjectShell{ID: "p2", Title: "Dup"},
	}) {
		t.Fatalf("expected duplicate sequence 10 to be ignored")
	}
	if s.Apply(t3rpc.ShellStreamItem{
		Kind:     "project.updated",
		Sequence: 9,
		Project:  &t3rpc.ProjectShell{ID: "p2", Title: "Old"},
	}) {
		t.Fatalf("expected out-of-order sequence 9 to be ignored")
	}
	if len(s.Projects) != 1 {
		t.Fatalf("stale events mutated Projects: %+v", s.Projects)
	}

	// project.updated inserts then updates.
	if !s.Apply(t3rpc.ShellStreamItem{
		Kind:     "project.updated",
		Sequence: 11,
		Project:  &t3rpc.ProjectShell{ID: "p2", Title: "Beta", WorkspaceRoot: "/beta"},
	}) {
		t.Fatalf("project.updated insert failed")
	}
	if !s.Apply(t3rpc.ShellStreamItem{
		Kind:     "project.updated",
		Sequence: 12,
		Project:  &t3rpc.ProjectShell{ID: "p2", Title: "Beta v2", WorkspaceRoot: "/beta"},
	}) {
		t.Fatalf("project.updated update failed")
	}
	if len(s.Projects) != 2 || s.Projects[1].Title != "Beta v2" {
		t.Fatalf("unexpected Projects: %+v", s.Projects)
	}

	// thread.updated with location=archive removes thread from active list.
	if !s.Apply(t3rpc.ShellStreamItem{
		Kind:     "thread.updated",
		Sequence: 13,
		Location: "archive",
		Thread:   &t3rpc.ThreadShell{ID: "t1", ProjectID: "p1", Title: "First", ArchivedAt: strPtr("2026-11-29T11:00:00Z")},
	}) {
		t.Fatalf("thread.updated archive failed")
	}
	if len(s.Threads) != 0 {
		t.Fatalf("expected t1 removed on archive: active=%+v", s.Threads)
	}

	// thread.updated with location=active restores thread to active list.
	if !s.Apply(t3rpc.ShellStreamItem{
		Kind:     "thread.updated",
		Sequence: 14,
		Location: "active",
		Thread:   &t3rpc.ThreadShell{ID: "t1", ProjectID: "p1", Title: "First Restored", Status: "running"},
	}) {
		t.Fatalf("thread.updated unarchive failed")
	}
	if len(s.Threads) != 1 || s.Threads[0].Title != "First Restored" {
		t.Fatalf("expected t1 restored to active: active=%+v", s.Threads)
	}

	// thread.removed removes thread from active list.
	if !s.Apply(t3rpc.ShellStreamItem{Kind: "thread.removed", Sequence: 15, Location: "active", ThreadID: "t1"}) {
		t.Fatalf("thread.removed active failed")
	}
	if len(s.Threads) != 0 {
		t.Fatalf("expected empty threads after removal: active=%+v", s.Threads)
	}

	// project.removed deletes project.
	if !s.Apply(t3rpc.ShellStreamItem{Kind: "project.removed", Sequence: 16, ProjectID: "p2"}) {
		t.Fatalf("project.removed failed")
	}
	if len(s.Projects) != 1 || s.Projects[0].ID != "p1" {
		t.Fatalf("unexpected Projects after removal: %+v", s.Projects)
	}

	// synchronized does not alter state or sequence.
	if s.Apply(t3rpc.ShellStreamItem{Kind: "synchronized"}) || s.Sequence != 16 {
		t.Fatalf("synchronized should be a no-op, seq=%d", s.Sequence)
	}
}

func TestShellStateSidebarFiltering_OrchestrationV2Lineage(t *testing.T) {
	var s ShellState
	s.Apply(t3rpc.ShellStreamItem{
		Kind: "snapshot",
		Snapshot: &t3rpc.ShellSnapshot{
			SnapshotSequence: 1,
			Projects: []t3rpc.ProjectShell{
				{ID: "p1", Title: "Main", WorkspaceRoot: "/main"},
				{ID: "p2", Title: "Empty", WorkspaceRoot: "/empty"},
			},
			Threads: []t3rpc.ThreadShell{
				{
					ID:        "t-older",
					ProjectID: "p1",
					Title:     "Older",
					Status:    "idle",
					Lineage:   &t3rpc.ThreadLineage{RootThreadID: "t-older"},
					UpdatedAt: "2026-11-29T09:00:00Z",
				},
				{
					ID:                    "t-newer",
					ProjectID:             "p1",
					Title:                 "Newer Running",
					Status:                "running",
					Lineage:               &t3rpc.ThreadLineage{RootThreadID: "t-newer", RelationshipToParent: strPtr("fork")},
					PendingRuntimeRequest: &t3rpc.PendingRuntimeRequestHeader{ID: "req-1", Kind: "command"},
					UpdatedAt:             "2026-11-29T10:00:00Z",
				},
				{
					ID:                    "t-user-input",
					ProjectID:             "p1",
					Title:                 "Question Only",
					Status:                "idle",
					ActivityRunStatus:     strPtr("waiting"),
					PendingRuntimeRequest: &t3rpc.PendingRuntimeRequestHeader{ID: "req-2", Kind: "user_input"},
					UpdatedAt:             "2026-11-29T08:00:00Z",
				},
				{
					ID:                    "t-auth-refresh",
					ProjectID:             "p1",
					Title:                 "Auth Refresh",
					Status:                "running",
					PendingRuntimeRequest: &t3rpc.PendingRuntimeRequestHeader{ID: "req-3", Kind: "auth_refresh"},
					UpdatedAt:             "2026-11-29T07:00:00Z",
				},
				{
					ID:                    "t-dynamic-tool",
					ProjectID:             "p1",
					Title:                 "Dynamic Tool",
					Status:                "running",
					PendingRuntimeRequest: &t3rpc.PendingRuntimeRequestHeader{ID: "req-4", Kind: "dynamic_tool_call"},
					UpdatedAt:             "2026-11-29T06:00:00Z",
				},
				{
					ID:        "t-subagent",
					ProjectID: "p1",
					Title:     "Subagent",
					Status:    "running",
					Lineage:   &t3rpc.ThreadLineage{RootThreadID: "t-newer", RelationshipToParent: strPtr("subagent")},
					UpdatedAt: "2026-11-29T11:00:00Z",
				},
				{
					ID:        "t-sidechat",
					ProjectID: "p1",
					Title:     "Side Chat",
					Status:    "idle",
					Lineage:   &t3rpc.ThreadLineage{RootThreadID: "t-newer", SideChat: true},
					UpdatedAt: "2026-11-29T11:00:00Z",
				},
				{
					ID:        "t-workflow",
					ProjectID: "p1",
					Title:     "Workflow Step",
					Status:    "idle",
					Lineage:   &t3rpc.ThreadLineage{RootThreadID: "t-newer", WorkflowStep: true},
					UpdatedAt: "2026-11-29T11:00:00Z",
				},
				{
					ID:         "t-archived",
					ProjectID:  "p1",
					Title:      "Archived",
					Status:     "idle",
					ArchivedAt: strPtr("2026-11-29T11:00:00Z"),
					UpdatedAt:  "2026-11-29T11:00:00Z",
				},
				{
					ID:        "t-deleted",
					ProjectID: "p1",
					Title:     "Deleted",
					Status:    "idle",
					DeletedAt: strPtr("2026-11-29T11:00:00Z"),
					UpdatedAt: "2026-11-29T11:00:00Z",
				},
			},
		},
	})

	groups := s.Sidebar()
	if len(groups) != 2 {
		t.Fatalf("len(Sidebar) = %d, want 2", len(groups))
	}
	if groups[1].ID != "p2" || len(groups[1].Threads) != 0 {
		t.Fatalf("empty project group unexpected: %+v", groups[1])
	}

	got := groups[0].Threads
	if len(got) != 5 {
		t.Fatalf("len(p1 threads) = %d, want 5: %+v", len(got), got)
	}
	if got[0].ID != "t-newer" || !got[0].Running || !got[0].PendingApproval {
		t.Fatalf("thread[0] = %+v, want t-newer running+pendingApproval", got[0])
	}
	if got[1].ID != "t-older" || got[1].Running || got[1].PendingApproval {
		t.Fatalf("thread[1] = %+v, want t-older idle", got[1])
	}
	if got[2].ID != "t-user-input" || !got[2].Running || got[2].PendingApproval {
		t.Fatalf("thread[2] = %+v, want t-user-input running and PendingApproval=false", got[2])
	}
	if got[3].ID != "t-auth-refresh" || !got[3].Running || got[3].PendingApproval {
		t.Fatalf("thread[3] = %+v, want t-auth-refresh PendingApproval=false", got[3])
	}
	if got[4].ID != "t-dynamic-tool" || !got[4].Running || !got[4].PendingApproval {
		t.Fatalf("thread[4] = %+v, want t-dynamic-tool PendingApproval=true (models.ts sidebar rule)", got[4])
	}
}

// The server follows its shell snapshot with a project-metadata refresh that carries no threads
// (ws.ts loadProjectMetadataSnapshot); it must not clear the threads (shellReducer.ts).
func TestShellStateApply_EnrichmentSnapshotKeepsThreads(t *testing.T) {
	var s ShellState
	frames := []string{
		`{"kind":"snapshot","snapshot":{"schemaVersion":2,"snapshotSequence":270,"projects":[{"id":"p1","title":"Alpha","workspaceRoot":"/alpha"}],"threads":[{"id":"t1","projectId":"p1","title":"First","status":"idle"}],"archivedThreads":[]}}`,
		`{"kind":"snapshot","snapshot":{"schemaVersion":2,"snapshotSequence":270,"projects":[{"id":"p1","title":"Alpha","workspaceRoot":"/alpha"}],"threads":[],"archivedThreads":[]},"resolvedRepositoryIdentityRoots":[]}`,
	}
	for _, frame := range frames {
		var item t3rpc.ShellStreamItem
		if err := json.Unmarshal([]byte(frame), &item); err != nil {
			t.Fatal(err)
		}
		s.Apply(item)
	}
	if len(s.Threads) != 1 || len(s.Sidebar()[0].Threads) != 1 {
		t.Fatalf("enrichment snapshot cleared threads: %+v", s.Threads)
	}
}

// On resume the metadata snapshot carries the server's high-water sequence ahead of the replayed
// events (ws.ts subscribeShell); taking that sequence would drop them.
func TestShellStateApply_EnrichmentSnapshotKeepsSequence(t *testing.T) {
	var s ShellState
	s.Apply(t3rpc.ShellStreamItem{Kind: "snapshot", Snapshot: &t3rpc.ShellSnapshot{
		SnapshotSequence: 10,
		Projects:         []t3rpc.ProjectShell{{ID: "p1", Title: "Alpha"}},
	}})
	if s.Apply(t3rpc.ShellStreamItem{
		Kind:                            "snapshot",
		Snapshot:                        &t3rpc.ShellSnapshot{SnapshotSequence: 20, Projects: []t3rpc.ProjectShell{{ID: "p1", Title: "Alpha"}}},
		ResolvedRepositoryIdentityRoots: []string{"/alpha"},
	}) {
		t.Fatal("metadata snapshot reported a change")
	}
	if s.Sequence != 10 {
		t.Fatalf("metadata snapshot moved Sequence to %d", s.Sequence)
	}
	if !s.Apply(t3rpc.ShellStreamItem{
		Kind:     "thread.updated",
		Sequence: 15,
		Location: "active",
		Thread:   &t3rpc.ThreadShell{ID: "t1", ProjectID: "p1", Title: "Replayed"},
	}) || len(s.Threads) != 1 {
		t.Fatalf("replayed event after the metadata snapshot was dropped: %+v", s)
	}
}

func TestShellStateApply_UnchangedThreadResendOnlyAdvancesSequence(t *testing.T) {
	var s ShellState
	thread := t3rpc.ThreadShell{ID: "t1", ProjectID: "p1", Title: "First", ActiveRunID: strPtr("r1")}
	s.Apply(t3rpc.ShellStreamItem{Kind: "thread.updated", Sequence: 1, Location: "active", Thread: &thread})
	resent := thread
	resent.ActiveRunID = strPtr("r1")
	if s.Apply(t3rpc.ShellStreamItem{Kind: "thread.updated", Sequence: 2, Location: "active", Thread: &resent}) {
		t.Error("an unchanged thread shell reported a change")
	}
	if s.Sequence != 2 {
		t.Errorf("Sequence = %d, want 2", s.Sequence)
	}
}

func TestShellStateSidebar_PendingUserInput(t *testing.T) {
	s := ShellState{
		Projects: []t3rpc.ProjectShell{{ID: "p1"}},
		Threads: []t3rpc.ThreadShell{
			{ID: "input", ProjectID: "p1", PendingRuntimeRequest: &t3rpc.PendingRuntimeRequestHeader{ID: "r1", Kind: "user_input"}},
			{ID: "approval", ProjectID: "p1", PendingRuntimeRequest: &t3rpc.PendingRuntimeRequestHeader{ID: "r2", Kind: "command"}},
		},
	}
	for _, th := range s.Sidebar()[0].Threads {
		if got, want := th.PendingUserInput, th.ID == "input"; got != want {
			t.Errorf("%s: PendingUserInput = %v, want %v", th.ID, got, want)
		}
		if got, want := th.PendingApproval, th.ID == "approval"; got != want {
			t.Errorf("%s: PendingApproval = %v, want %v", th.ID, got, want)
		}
	}
}
