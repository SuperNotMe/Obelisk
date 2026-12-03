package view

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"
	"github.com/egoist/mygo/ui/markdown"

	"obelisk/clients/mygo/internal/session"
	"obelisk/clients/mygo/internal/state"
	"obelisk/clients/mygo/internal/t3rpc"
)

type fakeSession struct {
	status     session.Status
	actionErr  error
	pairErr    error
	responding map[string]bool
	sidebar    []state.SidebarProject
	providers  []state.SelectableProvider
	selected   string
	threads    map[string]state.ThreadState
	thread     state.ThreadState
	queued     []state.QueuedMessage
	approvals  []state.PendingApproval
	selects    []string
	retries    int
	pairs      []string
	pairCount  uint64
	sends      []sentMessage
	stops      int
	responses  []approvalResponse
	creates    []createdThread
}

type sentMessage struct {
	text string
	cmd  bool
}

type approvalResponse struct{ requestID, decision string }

type createdThread struct{ projectID, instanceID, model string }

func (f *fakeSession) Status() session.Status                          { return f.status }
func (f *fakeSession) ActionError() error                              { return f.actionErr }
func (f *fakeSession) Sidebar() []state.SidebarProject                 { return f.sidebar }
func (f *fakeSession) SelectableProviders() []state.SelectableProvider { return f.providers }
func (f *fakeSession) PairCount() uint64                               { return f.pairCount }
func (f *fakeSession) SelectedThreadID() string                        { return f.selected }
func (f *fakeSession) Thread() *state.ThreadState                      { return &f.thread }
func (f *fakeSession) QueuedMessages() []state.QueuedMessage           { return f.queued }
func (f *fakeSession) PendingApprovals() []state.PendingApproval       { return f.approvals }
func (f *fakeSession) RetryNow()                                       { f.retries++ }
func (f *fakeSession) PairError() error                                { return f.pairErr }
func (f *fakeSession) IsApprovalResponding(requestID string) bool      { return f.responding[requestID] }
func (f *fakeSession) Stop()                                           { f.stops++ }

// Pair clears the last pairing error, as the session does.
func (f *fakeSession) Pair(link string) {
	f.pairs = append(f.pairs, link)
	f.pairErr = nil
}

// Send goes out only while connected, as the session's does.
func (f *fakeSession) Send(text string, cmd bool) bool {
	f.sends = append(f.sends, sentMessage{text, cmd})
	return f.status == session.StatusConnected
}
func (f *fakeSession) RespondApproval(requestID, decision string) {
	f.responses = append(f.responses, approvalResponse{requestID, decision})
}

func (f *fakeSession) CreateThread(projectID, instanceID, model string) string {
	f.creates = append(f.creates, createdThread{projectID, instanceID, model})
	return "new-thread"
}

func (f *fakeSession) SelectThread(id string) {
	f.selects = append(f.selects, id)
	f.selected = id
	f.thread = f.threads[id]
}

func newFake(items ...t3rpc.TurnItem) *fakeSession {
	f := &fakeSession{status: session.StatusConnected, selected: "t1"}
	f.thread = loadedThread("t1", "Thread one", items...)
	return f
}

func newTester(f *fakeSession) (*App, *ui.Tester) {
	app := New(f)
	return app, ui.NewTester(app.View, 1000, 700)
}

func loadedThread(id, title string, items ...t3rpc.TurnItem) state.ThreadState {
	visible := make([]t3rpc.ProjectedTurnItem, len(items))
	for i, item := range items {
		visible[i] = t3rpc.ProjectedTurnItem{Position: i, Visibility: "local", SourceThreadID: id, SourceItemID: item.ID, Item: item}
	}
	return state.ThreadState{
		Loaded:       true,
		Thread:       t3rpc.ThreadSummary{ID: id, Title: title},
		VisibleItems: visible,
	}
}

// turnItem decodes an item from wire JSON so typed payloads are set as in production.
func turnItem(t *testing.T, fields map[string]any) t3rpc.TurnItem {
	t.Helper()
	if _, ok := fields["status"]; !ok {
		fields["status"] = "completed"
	}
	fields["ordinal"] = 0
	fields["updatedAt"] = "2026-11-30T00:00:00Z"
	raw, err := json.Marshal(fields)
	if err != nil {
		t.Fatal(err)
	}
	var item t3rpc.TurnItem
	if err := json.Unmarshal(raw, &item); err != nil {
		t.Fatal(err)
	}
	return item
}

func assistant(t *testing.T, id, text string, streaming bool) t3rpc.TurnItem {
	return turnItem(t, map[string]any{
		"id": id, "type": "assistant_message", "messageId": "m-" + id, "text": text, "streaming": streaming,
	})
}

func reasoning(t *testing.T, id, text string) t3rpc.TurnItem {
	return turnItem(t, map[string]any{"id": id, "type": "reasoning", "text": text, "streaming": false})
}

func TestSidebarShowsProjectsThreadsAndMarkers(t *testing.T) {
	f := newFake()
	f.sidebar = []state.SidebarProject{
		{ID: "p1", Title: "Obelisk", Threads: []state.SidebarThread{
			{ID: "t1", Title: "Thread one", PendingApproval: true, Running: true},
			{ID: "t2", Title: "Thread two", Running: true},
			{ID: "t3", Title: ""},
			{ID: "t4", Title: "Thread four", PendingUserInput: true, Running: true},
		}},
		{ID: "p2", Title: "Scratch"},
	}
	_, tt := newTester(f)
	for _, want := range []string{"Obelisk", "Scratch", "Thread two", "New thread", "Approval", "Input", "Working"} {
		if !tt.HasText(want) {
			t.Errorf("sidebar is missing %q; texts %q", want, tt.Texts())
		}
	}
	if n := countText(tt, "Working"); n != 1 {
		t.Errorf("Working badges = %d, want 1 (approval and input win over working)", n)
	}
}

func TestClickingThreadSelectsItAndStartsItsListAtTheEnd(t *testing.T) {
	var aItems, bItems []t3rpc.TurnItem
	for i := range 60 {
		aItems = append(aItems, assistant(t, fmt.Sprintf("a%d", i), fmt.Sprintf("A message %d", i), false))
		bItems = append(bItems, assistant(t, fmt.Sprintf("b%d", i), fmt.Sprintf("B message %d", i), false))
	}
	f := newFake(aItems...)
	f.threads = map[string]state.ThreadState{"t2": loadedThread("t2", "Thread two", bItems...)}
	f.sidebar = []state.SidebarProject{{ID: "p1", Title: "Obelisk", Threads: []state.SidebarThread{
		{ID: "t1", Title: "Thread one"},
		{ID: "t2", Title: "Thread two"},
	}}}
	app, tt := newTester(f)
	if !tt.HasText("A message 59") {
		t.Fatalf("thread one does not start at its end; texts %q", tt.Texts())
	}

	tt.Scroll(600, 300, 0, -5000)
	tt.Frame()
	if app.list.AtEnd() {
		t.Fatal("scrolling up left the list at its end")
	}

	if err := tt.Click("Thread two"); err != nil {
		t.Fatal(err)
	}
	tt.Frame()
	if !slices.Equal(f.selects, []string{"t2"}) {
		t.Fatalf("SelectThread calls = %q", f.selects)
	}
	if !tt.HasText("B message 59") || !app.list.AtEnd() {
		t.Errorf("thread two did not open at its end; texts %q", tt.Texts())
	}
}

func TestFinishedReplyKeepsRevealingWhereStreamLeftOff(t *testing.T) {
	text := strings.Repeat("word ", 200)
	streaming := true
	var revealed bool
	tt := ui.NewTester(func(c *ui.Context) { revealed = markdown.Revealed(markdownBody(c, text, streaming)) }, 600, 400)
	tt.Advance(100 * time.Millisecond)
	if revealed {
		t.Fatal("a long reply is fully revealed 100ms into streaming")
	}

	streaming = false
	tt.Frame()
	if revealed {
		t.Fatal("finishing the reply showed the rest at once instead of revealing it")
	}
	tt.Advance(30 * time.Second)
	if !revealed {
		t.Error("the finished reply never revealed the rest")
	}
}

func TestReasoningAtTheEndOpensInPlace(t *testing.T) {
	var items []t3rpc.TurnItem
	for i := range 59 {
		items = append(items, assistant(t, fmt.Sprintf("a%d", i), fmt.Sprintf("Message %d", i), false))
	}
	items = append(items, reasoning(t, "r1", strings.Repeat("A long chain of thought. ", 80)))
	app, tt := newTester(newFake(items...))
	if tt.HasText("A long chain of thought.") {
		t.Fatalf("reasoning starts open; texts %q", tt.Texts())
	}
	before, ok := tt.Find("Thought")
	if !ok {
		t.Fatalf("no Thought row; texts %q", tt.Texts())
	}

	if err := tt.Click("Thought"); err != nil {
		t.Fatal(err)
	}
	tt.Advance(time.Second)
	after, _ := tt.Find("Thought")
	if after.Y != before.Y {
		t.Errorf("Thought moved from y=%v to y=%v when it opened", before.Y, after.Y)
	}
	if app.list.AtEnd() {
		t.Error("the list followed the end past the opened reasoning")
	}
	if !tt.HasText("A long chain of thought.") {
		t.Errorf("reasoning did not open; texts %q", tt.Texts())
	}
}

func TestThreadSwitchResetsOpenReasoning(t *testing.T) {
	thought := reasoning(t, "r1", "secret chain of thought")
	f := newFake(thought)
	_, tt := newTester(f)
	if err := tt.Click("Thought"); err != nil {
		t.Fatal(err)
	}
	tt.Frame()
	if !tt.HasText("secret chain of thought") {
		t.Fatalf("reasoning did not open; texts %q", tt.Texts())
	}

	f.selected, f.thread = "t2", state.ThreadState{}
	tt.Frame()
	f.thread = loadedThread("t2", "Thread two", assistant(t, "b1", "Other thread", false))
	tt.Frame()
	f.selected, f.thread = "t1", state.ThreadState{}
	tt.Frame()
	f.thread = loadedThread("t1", "Thread one", thought)
	tt.Frame()
	if tt.HasText("secret chain of thought") {
		t.Errorf("reasoning stayed open across a thread switch; texts %q", tt.Texts())
	}
}

func TestLongThreadTitleShrinksToTheHeader(t *testing.T) {
	title := strings.Repeat("A very long thread title ", 20)
	f := newFake()
	f.thread = loadedThread("t1", title)
	_, tt := newTester(f)
	r, ok := tt.Find(title)
	if !ok {
		t.Fatalf("no title; texts %q", tt.Texts())
	}
	if r.X+r.W > 1000 {
		t.Errorf("title ends at x=%v, past the window", r.X+r.W)
	}
}

func TestLongToolTitleKeepsItsStatusWhole(t *testing.T) {
	statusWidth := func(title string) float32 {
		f := newFake(turnItem(t, map[string]any{"id": "c1", "type": "command_execution", "title": title, "status": "running"}))
		_, tt := newTester(f)
		r, ok := tt.Find("Running")
		if !ok {
			t.Fatalf("no status; texts %q", tt.Texts())
		}
		return r.W
	}
	short, long := statusWidth("ls"), statusWidth(strings.Repeat("A very long command title ", 20))
	if long != short {
		t.Errorf("status is %v wide after a long title, %v after a short one", long, short)
	}
}

func TestItemsRenderByType(t *testing.T) {
	f := newFake(
		turnItem(t, map[string]any{"id": "u1", "type": "user_message", "messageId": "m1", "inputIntent": "turn", "text": "你好，世界"}),
		turnItem(t, map[string]any{"id": "c1", "type": "command_execution", "title": "Ran ls", "status": "running", "input": "ls"}),
		turnItem(t, map[string]any{"id": "c2", "type": "file_change", "status": "failed", "fileName": "a.go"}),
		turnItem(t, map[string]any{"id": "e1", "type": "error", "failure": map[string]any{"class": "provider", "message": "Rate limited"}}),
		turnItem(t, map[string]any{"id": "s1", "type": "system_notice", "message": "Model switched"}),
		turnItem(t, map[string]any{"id": "p1", "type": "proposed_plan", "planId": "plan", "markdown": "1. Read code", "streaming": false}),
		turnItem(t, map[string]any{"id": "x1", "type": "future_widget", "title": nil, "payload": map[string]any{"nested": true}}),
		turnItem(t, map[string]any{"id": "ck1", "type": "checkpoint", "title": "Checkpoint saved"}),
		turnItem(t, map[string]any{"id": "td1", "type": "todo_list", "steps": []map[string]any{
			{"text": "Read code", "status": "completed"},
			{"text": "Write tests", "status": "pending"},
			{"text": "Fix bug", "status": "running"},
		}}),
		turnItem(t, map[string]any{"id": "ir1", "type": "run_interrupt_result", "message": "Stopped by user"}),
	)
	_, tt := newTester(f)
	for _, want := range []string{"你好，世界", "Ran ls", "Running", "File change", "Failed", "Rate limited", "Model switched", "Plan", "Read code", "Future widget", "Tasks 1/3 · Fix bug", "Stopped by user"} {
		if !tt.HasText(want) {
			t.Errorf("missing %q; texts %q", want, tt.Texts())
		}
	}
	if tt.HasText("Checkpoint") {
		t.Errorf("checkpoint shows; texts %q", tt.Texts())
	}
}

func TestTodoSummaryFallsBackToFirstPendingStep(t *testing.T) {
	steps := []t3rpc.PlanStep{{Text: "Done", Status: "completed"}, {Text: "Next", Status: "pending"}, {Text: "Later", Status: "pending"}}
	if got := todoSummary(steps); got != "Tasks 1/3 · Next" {
		t.Errorf("todoSummary = %q", got)
	}
	steps = []t3rpc.PlanStep{{Text: "Done", Status: "completed"}}
	if got := todoSummary(steps); got != "Tasks 1/1" {
		t.Errorf("todoSummary = %q", got)
	}
}

func TestOnlyPendingApprovalsShowAsCards(t *testing.T) {
	f := newFake(
		turnItem(t, map[string]any{"id": "ap1", "type": "approval_request", "status": "waiting", "requestId": "req1", "requestKind": "command", "prompt": "rm -rf build", "reason": "Clean the build"}),
		turnItem(t, map[string]any{"id": "ap2", "type": "approval_request", "status": "waiting", "requestId": "req2", "requestKind": "file-change"}),
		turnItem(t, map[string]any{"id": "ap3", "type": "approval_request", "status": "completed", "requestId": "req3", "requestKind": "command", "prompt": "git push"}),
	)
	f.approvals = []state.PendingApproval{{RequestID: "req1"}, {RequestID: "req2"}}
	_, tt := newTester(f)
	for _, want := range []string{"rm -rf build", "Clean the build", "File change approval", "Approval requested"} {
		if !tt.HasText(want) {
			t.Errorf("missing %q; texts %q", want, tt.Texts())
		}
	}
	for _, unwanted := range []string{"git push", "Waiting"} {
		if tt.HasText(unwanted) {
			t.Errorf("shows %q; texts %q", unwanted, tt.Texts())
		}
	}
	if n := countText(tt, "Approval requested"); n != 1 {
		t.Errorf("Approval requested shown %d times, want 1 (only the ended request)", n)
	}
}

func TestWebOnlyRequestsShowPlaceholders(t *testing.T) {
	f := newFake(
		turnItem(t, map[string]any{"id": "q1", "type": "user_input_request", "status": "waiting", "requestId": "req-q"}),
		turnItem(t, map[string]any{"id": "s1", "type": "secret_request", "status": "waiting", "label": "GitHub token", "reason": "Push to the fork", "secretStatus": "pending"}),
		turnItem(t, map[string]any{"id": "l1", "type": "link_request", "status": "completed", "reason": "deploy", "url": "https://example.com/link", "linkStatus": "linked"}),
		turnItem(t, map[string]any{"id": "f1", "type": "feedback_request", "status": "waiting", "reason": "Rate this run"}),
	)
	_, tt := newTester(f)
	for _, want := range []string{"Input requested", "GitHub token", "Push to the fork", "Link", "https://example.com/link", "Feedback for the T3 team", "Rate this run"} {
		if !tt.HasText(want) {
			t.Errorf("missing %q; texts %q", want, tt.Texts())
		}
	}
	if n := countText(tt, "Respond on web"); n != 3 {
		t.Errorf("Respond on web shown %d times, want 3 (only waiting requests)", n)
	}
}

func TestQueuedMessagesShowBelowConversation(t *testing.T) {
	f := newFake(assistant(t, "a1", "Working on it", false))
	f.queued = []state.QueuedMessage{{RunID: "r2", Text: "Then run tests"}, {RunID: "r3", Text: "And lint"}}
	_, tt := newTester(f)
	for _, want := range []string{"2 queued", "Then run tests", "And lint"} {
		if !tt.HasText(want) {
			t.Errorf("missing %q; texts %q", want, tt.Texts())
		}
	}
	if tt.HasText("Show all") {
		t.Errorf("a short queue folds; texts %q", tt.Texts())
	}
}

func TestLongQueueFoldsUntilOpened(t *testing.T) {
	f := newFake(assistant(t, "a1", "Working on it", false))
	for i := range 5 {
		f.queued = append(f.queued, state.QueuedMessage{RunID: fmt.Sprint(i), Text: fmt.Sprintf("Queued %d", i)})
	}
	_, tt := newTester(f)
	if !tt.HasText("Queued 2") || tt.HasText("Queued 3") {
		t.Fatalf("queue does not fold to 3 rows; texts %q", tt.Texts())
	}
	if err := tt.Click("Show all 5 queued"); err != nil {
		t.Fatal(err)
	}
	tt.Frame()
	if !tt.HasText("Queued 4") {
		t.Errorf("queue did not open; texts %q", tt.Texts())
	}
	if err := tt.Click("Show fewer"); err != nil {
		t.Fatal(err)
	}
	tt.Frame()
	if tt.HasText("Queued 4") {
		t.Errorf("queue did not fold again; texts %q", tt.Texts())
	}
}

func TestConnectionBarShowsOnlyWhenNotConnected(t *testing.T) {
	f := newFake()
	_, tt := newTester(f)
	if tt.HasText("Reconnecting…") || tt.HasText("Retry now") {
		t.Fatalf("connection bar shows while connected; texts %q", tt.Texts())
	}

	f.status = session.StatusReconnecting
	tt.Frame()
	if !tt.HasText("Reconnecting…") {
		t.Fatalf("no Reconnecting… while reconnecting; texts %q", tt.Texts())
	}
	if err := tt.Click("Retry now"); err != nil {
		t.Fatal(err)
	}
	if f.retries != 1 {
		t.Errorf("RetryNow calls = %d, want 1", f.retries)
	}

	f.status = session.StatusAuthExpired
	tt.Frame()
	if !tt.HasText("Session expired") || tt.HasText("Retry now") {
		t.Errorf("auth expired bar wrong; texts %q", tt.Texts())
	}
}

func countText(tt *ui.Tester, s string) int {
	n := 0
	for _, text := range tt.Texts() {
		if text == s {
			n++
		}
	}
	return n
}
