package view

import (
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"testing"

	"github.com/egoist/mygo/ui"

	"obelisk/clients/mygo/internal/session"
	"obelisk/clients/mygo/internal/state"
	"obelisk/clients/mygo/internal/t3rpc"
)

// focusComposer types into the message field after clicking it.
func focusComposer(t *testing.T, tt *ui.Tester, text string) {
	t.Helper()
	if err := tt.Click("Message"); err != nil {
		t.Fatal(err)
	}
	tt.Type(text)
}

func TestEnterSendsTheDraftAndClearsIt(t *testing.T) {
	f := newFake()
	app, tt := newTester(f)
	focusComposer(t, tt, "  hello  ")
	tt.Key(0, ui.KeyEnter)
	if want := []sentMessage{{"hello", false}}; !slices.Equal(f.sends, want) {
		t.Fatalf("sends = %v, want %v", f.sends, want)
	}
	if got := *app.draft("t1"); got != "" {
		t.Errorf("draft after send = %q, want empty", got)
	}
}

func TestCmdEnterSendsWithTheQueueModifier(t *testing.T) {
	f := newFake()
	_, tt := newTester(f)
	focusComposer(t, tt, "later")
	tt.Key(ui.Cmd, ui.KeyEnter)
	if want := []sentMessage{{"later", true}}; !slices.Equal(f.sends, want) {
		t.Fatalf("sends = %v, want %v", f.sends, want)
	}
}

func TestShiftEnterBreaksTheLine(t *testing.T) {
	f := newFake()
	app, tt := newTester(f)
	focusComposer(t, tt, "one")
	tt.Key(ui.Shift, ui.KeyEnter)
	tt.Type("two")
	tt.Frame()
	if len(f.sends) != 0 {
		t.Fatalf("Shift+Enter sent %v", f.sends)
	}
	if got := *app.draft("t1"); got != "one\ntwo" {
		t.Errorf("draft = %q, want %q", got, "one\ntwo")
	}
}

func TestEnterWhileComposingDoesNotSend(t *testing.T) {
	f := newFake()
	_, tt := newTester(f)
	focusComposer(t, tt, "")
	tt.Compose("にほん", 3)
	tt.Key(0, ui.KeyEnter)
	if len(f.sends) != 0 {
		t.Fatalf("Enter during composition sent %v", f.sends)
	}
}

func TestEnterOnBlankDraftSendsNothing(t *testing.T) {
	f := newFake()
	app, tt := newTester(f)
	focusComposer(t, tt, "   ")
	tt.Key(0, ui.KeyEnter)
	tt.Frame()
	if len(f.sends) != 0 {
		t.Fatalf("blank draft sent %v", f.sends)
	}
	if got := *app.draft("t1"); got != "   " {
		t.Errorf("Enter on a blank draft changed it to %q", got)
	}
}

func composerText(t *testing.T, tt *ui.Tester) string {
	t.Helper()
	field, ok := tt.AccessByRole(ui.RoleTextField, "Message")
	if !ok {
		t.Fatalf("no message field; texts %q", tt.Texts())
	}
	return field.Value
}

func TestDraftsStayWithTheirThread(t *testing.T) {
	f := newFake()
	f.threads = map[string]state.ThreadState{
		"t1": f.thread,
		"t2": loadedThread("t2", "Thread two"),
	}
	f.sidebar = []state.SidebarProject{{ID: "p1", Title: "Obelisk", Threads: []state.SidebarThread{
		{ID: "t1", Title: "Thread one"},
		{ID: "t2", Title: "Thread two"},
	}}}
	_, tt := newTester(f)
	focusComposer(t, tt, "for one")
	if err := tt.Click("Thread two"); err != nil {
		t.Fatal(err)
	}
	if got := composerText(t, tt); got != "" {
		t.Errorf("thread two starts with draft %q", got)
	}
	focusComposer(t, tt, "for two")
	if err := tt.Click("Thread one"); err != nil {
		t.Fatal(err)
	}
	if got := composerText(t, tt); got != "for one" {
		t.Errorf("thread one shows draft %q, want %q", got, "for one")
	}
	if err := tt.Click("Thread two"); err != nil {
		t.Fatal(err)
	}
	if got := composerText(t, tt); got != "for two" {
		t.Errorf("thread two shows draft %q, want %q", got, "for two")
	}
}

func TestUnsentDraftStaysWhileDisconnected(t *testing.T) {
	for _, mods := range []ui.Modifiers{0, ui.Cmd} {
		f := newFake()
		f.status = session.StatusReconnecting
		app, tt := newTester(f)
		focusComposer(t, tt, "keep me")
		tt.Key(mods, ui.KeyEnter)
		tt.Frame()
		if len(f.sends) != 1 {
			t.Fatalf("mods %v: sends = %v, want one attempt", mods, f.sends)
		}
		if got := *app.draft("t1"); got != "keep me" {
			t.Errorf("mods %v: a message that did not go out cleared the draft to %q", mods, got)
		}
	}
}

func TestOtherModifiersWithEnterDoNotSend(t *testing.T) {
	mods := []ui.Modifiers{ui.Alt, ui.Alt | ui.Cmd}
	if ui.Cmd != ui.Ctrl {
		mods = append(mods, ui.Ctrl)
	}
	for _, m := range mods {
		f := newFake()
		_, tt := newTester(f)
		focusComposer(t, tt, "draft")
		tt.Key(m, ui.KeyEnter)
		if len(f.sends) != 0 {
			t.Errorf("mods %v sent %v", m, f.sends)
		}
	}

	f := newFake()
	_, tt := newTester(f)
	focusComposer(t, tt, "  ")
	tt.Key(ui.Cmd, ui.KeyEnter)
	if len(f.sends) != 0 {
		t.Errorf("Cmd+Enter on a blank draft sent %v", f.sends)
	}
}

func TestStopShowsOnlyWhileRunning(t *testing.T) {
	f := newFake()
	_, tt := newTester(f)
	if tt.HasText("Stop") {
		t.Fatalf("Stop shows on an idle thread; texts %q", tt.Texts())
	}
	f.thread.Runs = []t3rpc.RunSummary{{ID: "r1", Status: "running", Ordinal: 1}}
	tt.Frame()
	if err := tt.Click("Stop"); err != nil {
		t.Fatal(err)
	}
	if f.stops != 1 {
		t.Errorf("Stop calls = %d, want 1", f.stops)
	}
}

func TestActionErrorShowsAboveTheComposer(t *testing.T) {
	f := newFake()
	f.actionErr = errors.New("session: not connected")
	_, tt := newTester(f)
	if !tt.HasText("session: not connected") {
		t.Errorf("action error is not shown; texts %q", tt.Texts())
	}
}

func approvalItem(t *testing.T, requestID string) t3rpc.TurnItem {
	return turnItem(t, map[string]any{
		"id": "ap-" + requestID, "type": "approval_request", "status": "waiting",
		"requestId": requestID, "requestKind": "command", "prompt": "rm -rf build",
	})
}

func pendingApprovalFake(t *testing.T, options ...t3rpc.ProviderApprovalOption) *fakeSession {
	f := newFake(approvalItem(t, "req1"))
	f.approvals = []state.PendingApproval{{RequestID: "req1", ResponseCapability: "live", Options: options}}
	return f
}

// chooseMore opens the More menu of the approval card and chooses an answer in it.
func chooseMore(t *testing.T, tt *ui.Tester, label string) {
	t.Helper()
	if err := tt.Click("More"); err != nil {
		t.Fatal(err)
	}
	if err := tt.Click(label); err != nil {
		t.Fatalf("%v; texts %q", err, tt.Texts())
	}
}

func hasButton(tt *ui.Tester, label string) bool {
	_, ok := tt.AccessByRole(ui.RoleButton, label)
	return ok
}

func TestApprovalShowsDeclineAndApproveAndTheRestInMore(t *testing.T) {
	f := pendingApprovalFake(t)
	_, tt := newTester(f)
	for _, label := range []string{"Cancel", "Always allow this session"} {
		if hasButton(tt, label) {
			t.Errorf("%q shows as a button; want it in More", label)
		}
	}
	decline, _ := tt.Find("Decline")
	approve, _ := tt.Find("Approve")
	more, _ := tt.Find("More")
	if !(decline.X < approve.X && approve.X < more.X) {
		t.Errorf("order Decline %v, Approve %v, More %v; want Decline, Approve, More", decline.X, approve.X, more.X)
	}

	for _, label := range []string{"Approve", "Decline"} {
		if err := tt.Click(label); err != nil {
			t.Fatal(err)
		}
	}
	chooseMore(t, tt, "Always allow this session")
	chooseMore(t, tt, "Cancel")
	want := []approvalResponse{
		{"req1", "accept"}, {"req1", "decline"}, {"req1", "acceptForSession"}, {"req1", "cancel"},
	}
	if !slices.Equal(f.responses, want) {
		t.Errorf("responses = %v, want %v", f.responses, want)
	}
}

func TestApprovalOptionsFromTheProviderReplaceTheDefaults(t *testing.T) {
	f := pendingApprovalFake(t,
		t3rpc.ProviderApprovalOption{Decision: "accept", Label: "Yes"},
		t3rpc.ProviderApprovalOption{Decision: "acceptForSession", Label: "Yes, and don't ask again", Warning: "Allows every command"},
		t3rpc.ProviderApprovalOption{Decision: "decline", Label: "No"},
	)
	_, tt := newTester(f)
	for _, label := range []string{"Approve", "Decline"} {
		if hasButton(tt, label) {
			t.Errorf("default answer %q shows beside the provider's options", label)
		}
	}
	for _, label := range []string{"No", "Yes"} {
		if err := tt.Click(label); err != nil {
			t.Fatal(err)
		}
	}
	if err := tt.Click("More"); err != nil {
		t.Fatal(err)
	}
	if tt.HasText("Cancel") {
		t.Errorf("More holds a default answer; texts %q", tt.Texts())
	}
	item, ok := tt.AccessByRole(ui.RoleMenuItem, "Yes, and don't ask again")
	if !ok || item.Description != "Allows every command" {
		t.Errorf("warning is not on its menu item: %+v, found %v", item, ok)
	}
	if err := tt.Click("Yes, and don't ask again"); err != nil {
		t.Fatal(err)
	}
	want := []approvalResponse{{"req1", "decline"}, {"req1", "accept"}, {"req1", "acceptForSession"}}
	if !slices.Equal(f.responses, want) {
		t.Errorf("responses = %v, want %v", f.responses, want)
	}
}

func TestApprovalWithoutDeclineOrAcceptAnswersThroughMore(t *testing.T) {
	f := pendingApprovalFake(t,
		t3rpc.ProviderApprovalOption{Decision: "acceptForSession", Label: "Allow for this session"},
		t3rpc.ProviderApprovalOption{Decision: "cancel", Label: "Stop the turn"},
	)
	_, tt := newTester(f)
	if hasButton(tt, "Allow for this session") || hasButton(tt, "Stop the turn") {
		t.Fatalf("answers other than decline and accept show as buttons; texts %q", tt.Texts())
	}
	chooseMore(t, tt, "Stop the turn")
	if want := []approvalResponse{{"req1", "cancel"}}; !slices.Equal(f.responses, want) {
		t.Errorf("responses = %v, want %v", f.responses, want)
	}
}

func assertApprovalAnswersDisabled(t *testing.T, tt *ui.Tester, want bool) {
	t.Helper()
	for _, label := range []string{"Approve", "Decline"} {
		if button, ok := tt.AccessByRole(ui.RoleButton, label); !ok || button.Disabled != want {
			t.Errorf("%q: disabled %v, found %v; want disabled %v", label, button.Disabled, ok, want)
		}
	}
	if more, ok := tt.AccessByRole(ui.RoleMenuButton, "More"); !ok || more.Disabled != want {
		t.Errorf("More: disabled %v, found %v; want disabled %v", more.Disabled, ok, want)
	}
}

func TestAnsweredApprovalStaysDisabledUntilTheServerReplies(t *testing.T) {
	f := pendingApprovalFake(t)
	f.responding = map[string]bool{"req1": true}
	_, tt := newTester(f)
	assertApprovalAnswersDisabled(t, tt, true)
	_ = tt.Click("Approve")
	_ = tt.Click("More")
	if len(f.responses) != 0 || tt.HasText("Always allow this session") {
		t.Fatalf("an answer in flight took another: responses %v, texts %q", f.responses, tt.Texts())
	}

	f.responding = nil
	tt.Frame()
	assertApprovalAnswersDisabled(t, tt, false)
	if err := tt.Click("Approve"); err != nil {
		t.Fatal(err)
	}
	if want := []approvalResponse{{"req1", "accept"}}; !slices.Equal(f.responses, want) {
		t.Errorf("responses = %v, want %v", f.responses, want)
	}
}

func TestOpenMoreMenuTurnsInertWithItsCard(t *testing.T) {
	f := pendingApprovalFake(t)
	_, tt := newTester(f)
	if err := tt.Click("More"); err != nil {
		t.Fatal(err)
	}
	f.responding = map[string]bool{"req1": true}
	tt.Frame()
	if item, ok := tt.AccessByRole(ui.RoleMenuItem, "Cancel"); ok && !item.Disabled {
		t.Fatalf("a menu item stays enabled after its card turned inert: %+v", item)
	}
	_ = tt.Click("Cancel")
	if len(f.responses) != 0 {
		t.Errorf("an inert card answered from its open menu: %v", f.responses)
	}
}

func TestNotResumableApprovalDisablesItsAnswers(t *testing.T) {
	f := pendingApprovalFake(t)
	f.approvals[0].ResponseCapability = "not_resumable"
	_, tt := newTester(f)
	assertApprovalAnswersDisabled(t, tt, true)
	_ = tt.Click("Approve")
	if len(f.responses) != 0 {
		t.Errorf("a not resumable request was answered: %v", f.responses)
	}
}

func pairingShown(tt *ui.Tester) bool {
	_, ok := tt.AccessByRole(ui.RoleTextField, "Pairing link")
	return ok
}

func TestPairingWindowOpensWhenTheSessionNeedsPairing(t *testing.T) {
	f := newFake()
	f.status = session.StatusConnecting
	_, tt := newTester(f)
	if pairingShown(tt) {
		t.Fatal("pairing window opens while the session is still connecting")
	}

	f.status = session.StatusUnpaired
	tt.Frame()
	if !pairingShown(tt) {
		t.Fatal("pairing window does not open when unpaired")
	}

	f.status = session.StatusConnected
	tt.Frame()

	f.status = session.StatusAuthExpired
	tt.Frame()
	if !pairingShown(tt) {
		t.Fatal("pairing window does not open when the session expires")
	}
	if err := tt.Click("Cancel"); err != nil {
		t.Fatal(err)
	}
	tt.Frame()
	if pairingShown(tt) {
		t.Error("a dismissed pairing window opens again while the status is unchanged")
	}
}

const pairLink = "http://127.0.0.1:3773/pair#token=abc"

// openPairAgain opens the pairing window from the sidebar and types a link into it.
func openPairAgain(t *testing.T, tt *ui.Tester, link string) {
	t.Helper()
	if err := tt.Click("Pair again"); err != nil {
		t.Fatal(err)
	}
	tt.Type(link)
}

func pairButton(tt *ui.Tester) ui.AccessInfo {
	if button, ok := tt.AccessByRole(ui.RoleButton, "Pair"); ok {
		return button
	}
	button, _ := tt.AccessByRole(ui.RoleButton, "Pairing…")
	return button
}

func TestPairAgainOpensThePairingWindowAndPairs(t *testing.T) {
	f := newFake()
	_, tt := newTester(f)
	if pairingShown(tt) {
		t.Fatal("pairing window shows while connected")
	}
	openPairAgain(t, tt, "  "+pairLink+"  ")
	if err := tt.Click("Pair"); err != nil {
		t.Fatal(err)
	}
	if want := []string{pairLink}; !slices.Equal(f.pairs, want) {
		t.Fatalf("pairs = %q, want %q", f.pairs, want)
	}
	if button, _ := tt.AccessByRole(ui.RoleButton, "Pairing…"); !button.Disabled {
		t.Errorf("Pair stays pressable while pairing: %+v", button)
	}

	f.pairErr = errors.New("pairing link expired")
	tt.Frame()
	if !tt.HasText("pairing link expired") {
		t.Errorf("pairing error is not shown; texts %q", tt.Texts())
	}
}

func TestEnterPairsOnceWhilePairing(t *testing.T) {
	f := newFake()
	_, tt := newTester(f)
	openPairAgain(t, tt, pairLink)
	tt.Key(0, ui.KeyEnter)
	tt.Key(0, ui.KeyEnter)
	if want := []string{pairLink}; !slices.Equal(f.pairs, want) {
		t.Fatalf("pairs = %q, want one pairing %q", f.pairs, want)
	}
}

func TestFailedPairingTakesAnotherLink(t *testing.T) {
	f := newFake()
	_, tt := newTester(f)
	openPairAgain(t, tt, pairLink)
	tt.Key(0, ui.KeyEnter)
	f.pairErr = errors.New("pairing link expired")
	tt.Frame()
	if button := pairButton(tt); button.Name != "Pair" || button.Disabled {
		t.Fatalf("after a failure the button is %+v; want Pair, enabled", button)
	}

	tt.Key(ui.Cmd, ui.KeyA)
	tt.Type("http://127.0.0.1:3773/pair#token=fresh")
	tt.Key(0, ui.KeyEnter)
	if want := []string{pairLink, "http://127.0.0.1:3773/pair#token=fresh"}; !slices.Equal(f.pairs, want) {
		t.Fatalf("pairs = %q, want %q", f.pairs, want)
	}
	if tt.HasText("pairing link expired") {
		t.Errorf("the last failure shows while pairing again; texts %q", tt.Texts())
	}
}

// The composer shows action errors only: a pairing error leaves with its window.
func TestCancelledPairingLeavesNoErrorBehind(t *testing.T) {
	f := newFake()
	_, tt := newTester(f)
	openPairAgain(t, tt, pairLink)
	tt.Key(0, ui.KeyEnter)
	f.pairErr = errors.New("pairing link expired")
	tt.Frame()
	if err := tt.Click("Cancel"); err != nil {
		t.Fatal(err)
	}
	if pairingShown(tt) || tt.HasText("pairing link expired") {
		t.Errorf("pairing error stays after Cancel; texts %q", tt.Texts())
	}
}

func TestActionErrorDoesNotEndPairing(t *testing.T) {
	f := newFake()
	_, tt := newTester(f)
	openPairAgain(t, tt, pairLink)
	tt.Key(0, ui.KeyEnter)
	f.actionErr = errors.New("send failed")
	tt.Frame()
	if button := pairButton(tt); button.Name != "Pairing…" || !button.Disabled {
		t.Errorf("an action error ended the wait for pairing: button %+v", button)
	}
	if n := countText(tt, "send failed"); n != 1 {
		t.Errorf("send failed shown %d times, want once (above the composer only)", n)
	}
}

// Re-pairing goes Connected, Connecting, Connected, maybe within one frame, so only the pairing closes the window.
func TestPairingWindowClosesOncePairingSucceeds(t *testing.T) {
	f := newFake()
	f.pairCount = 3 // paired before, as when pairing again
	_, tt := newTester(f)
	openPairAgain(t, tt, pairLink)
	if err := tt.Click("Pair"); err != nil {
		t.Fatal(err)
	}
	f.pairErr = errors.New("pairing link expired")
	tt.Frame()
	if !pairingShown(tt) {
		t.Fatal("a failed pairing closed the pairing window")
	}

	f.pairErr = nil
	f.pairCount++
	tt.Frame()
	if pairingShown(tt) {
		t.Fatal("pairing window stays open after pairing succeeded")
	}
}

func TestPairingWindowHidesAnEarlierPairingError(t *testing.T) {
	f := newFake()
	f.pairErr = errors.New("pairing link expired")
	_, tt := newTester(f)
	if err := tt.Click("Pair again"); err != nil {
		t.Fatal(err)
	}
	if tt.HasText("pairing link expired") {
		t.Errorf("a new pairing window shows the last pairing's error; texts %q", tt.Texts())
	}
}

func TestExpiredSessionPairsOverTheNewThreadWindow(t *testing.T) {
	f := newThreadFake()
	_, tt := newTester(f)
	if err := tt.Click("New thread"); err != nil {
		t.Fatal(err)
	}
	f.status = session.StatusAuthExpired
	tt.Frame()
	if !pairingShown(tt) {
		t.Fatal("pairing window does not open over the new thread window")
	}
	if _, ok := tt.AccessByRole(ui.RoleButton, "Create"); ok {
		t.Error("new thread window stays open under the pairing window")
	}
	tt.Type(pairLink)
	tt.Key(0, ui.KeyEnter)
	if want := []string{pairLink}; !slices.Equal(f.pairs, want) {
		t.Errorf("pairs = %q, want %q (the pairing window has the keyboard)", f.pairs, want)
	}
}

func newThreadFake() *fakeSession {
	f := newFake()
	f.selected = "t2"
	f.sidebar = []state.SidebarProject{
		{ID: "p1", Title: "Obelisk", Threads: []state.SidebarThread{{ID: "t1", Title: "Thread one"}}},
		{ID: "p2", Title: "Scratch", Threads: []state.SidebarThread{{ID: "t2", Title: "Thread two"}}},
	}
	f.providers = []state.SelectableProvider{
		{InstanceID: "codex", DisplayName: "Codex", Models: []t3rpc.ServerProviderModel{
			{Slug: "gpt-a", Name: "GPT A"},
			{Slug: "gpt-b", Name: "GPT B", IsDefault: true},
		}},
		{InstanceID: "replay", DisplayName: "Replay", Models: []t3rpc.ServerProviderModel{{Slug: "approval", Name: "Approval"}}},
	}
	return f
}

func TestNewThreadDefaultsToTheSelectedProjectAndDefaultModel(t *testing.T) {
	f := newThreadFake()
	_, tt := newTester(f)
	if err := tt.Click("New thread"); err != nil {
		t.Fatal(err)
	}
	if err := tt.Click("Create"); err != nil {
		t.Fatal(err)
	}
	if want := []createdThread{{"p2", "codex", "gpt-b"}}; !slices.Equal(f.creates, want) {
		t.Errorf("creates = %v, want %v", f.creates, want)
	}
	if _, ok := tt.AccessByRole(ui.RoleButton, "Create"); ok {
		t.Error("new thread window stays open after Create")
	}
}

func TestNewThreadProviderChangeResetsTheModel(t *testing.T) {
	f := newThreadFake()
	app, tt := newTester(f)
	if err := tt.Click("New thread"); err != nil {
		t.Fatal(err)
	}
	if err := tt.Click("Provider"); err != nil {
		t.Fatal(err)
	}
	if err := tt.Click("Replay"); err != nil {
		t.Fatal(err)
	}
	if app.newThread.model != "Approval" {
		t.Fatalf("model after switching to Replay = %q, want Approval", app.newThread.model)
	}
	if err := tt.Click("Create"); err != nil {
		t.Fatal(err)
	}
	if want := []createdThread{{"p2", "replay", "approval"}}; !slices.Equal(f.creates, want) {
		t.Errorf("creates = %v, want %v", f.creates, want)
	}
}

func TestNewThreadWithoutProjectsUsesTheScratchProject(t *testing.T) {
	f := newThreadFake()
	f.sidebar = nil
	_, tt := newTester(f)
	if err := tt.Click("New thread"); err != nil {
		t.Fatal(err)
	}
	if _, ok := tt.AccessByRole(ui.RoleComboBox, "Project"); ok {
		t.Error("project picker shows without projects")
	}
	if err := tt.Click("Create"); err != nil {
		t.Fatal(err)
	}
	if want := []createdThread{{"", "codex", "gpt-b"}}; !slices.Equal(f.creates, want) {
		t.Errorf("creates = %v, want %v", f.creates, want)
	}
}

func TestNewThreadWaitsForProviders(t *testing.T) {
	f := newThreadFake()
	f.providers = nil
	_, tt := newTester(f)
	if err := tt.Click("New thread"); err != nil {
		t.Fatal(err)
	}
	if button, _ := tt.AccessByRole(ui.RoleButton, "Create"); !button.Disabled {
		t.Errorf("Create is enabled without a provider: %+v", button)
	}
}

func twinProjectsFake() *fakeSession {
	f := newThreadFake()
	f.selected = "t1"
	f.sidebar = []state.SidebarProject{
		{ID: "p1", Title: "app", WorkspaceRoot: "/work/one/app", Threads: []state.SidebarThread{{ID: "t1", Title: "Thread one"}}},
		{ID: "p2", Title: "app", WorkspaceRoot: "/work/two/app", Threads: []state.SidebarThread{{ID: "t2", Title: "Thread two"}}},
	}
	return f
}

func TestNewThreadTellsProjectsOfOneNameApart(t *testing.T) {
	f := twinProjectsFake()
	_, tt := newTester(f)
	if err := tt.Click("New thread"); err != nil {
		t.Fatal(err)
	}
	if project, _ := tt.AccessByRole(ui.RoleComboBox, "Project"); project.Value != "app (one/app)" {
		t.Fatalf("project picker shows %q, want the selected thread's project %q", project.Value, "app (one/app)")
	}
	if err := tt.Click("Project"); err != nil {
		t.Fatal(err)
	}
	if err := tt.Click("app (two/app)"); err != nil {
		t.Fatalf("%v; texts %q", err, tt.Texts())
	}
	if err := tt.Click("Create"); err != nil {
		t.Fatal(err)
	}
	if want := []createdThread{{"p2", "codex", "gpt-b"}}; !slices.Equal(f.creates, want) {
		t.Errorf("creates = %v, want %v", f.creates, want)
	}
}

func TestNewThreadStartsInTheSelectedThreadsProjectByID(t *testing.T) {
	f := twinProjectsFake()
	f.selected = "t2"
	_, tt := newTester(f)
	if err := tt.Click("New thread"); err != nil {
		t.Fatal(err)
	}
	if err := tt.Click("Create"); err != nil {
		t.Fatal(err)
	}
	if want := []createdThread{{"p2", "codex", "gpt-b"}}; !slices.Equal(f.creates, want) {
		t.Errorf("creates = %v, want %v", f.creates, want)
	}
}

func TestDistinctNamesOnlyMarkSharedNames(t *testing.T) {
	providers := providerNames([]state.SelectableProvider{
		{InstanceID: "codex", DisplayName: "Codex"},
		{InstanceID: "codex-work", DisplayName: "Codex"},
		{InstanceID: "claude", DisplayName: "Claude"},
	})
	if want := []string{"Codex (codex)", "Codex (codex-work)", "Claude"}; !slices.Equal(providers, want) {
		t.Errorf("provider names = %q, want %q", providers, want)
	}
	models := modelNames([]t3rpc.ServerProviderModel{{Slug: "gpt-5", Name: "GPT"}, {Slug: "gpt-5-mini", Name: "GPT"}})
	if want := []string{"GPT (gpt-5)", "GPT (gpt-5-mini)"}; !slices.Equal(models, want) {
		t.Errorf("model names = %q, want %q", models, want)
	}
	projects := projectNames([]state.SidebarProject{
		{Title: "app", WorkspaceRoot: "/a/x/app"},
		{Title: "app", WorkspaceRoot: "/b/x/app"},
		{Title: "app", WorkspaceRoot: `C:\code\app`},
		{Title: "web", WorkspaceRoot: "/a/web"},
	})
	if want := []string{"app (a/x/app)", "app (b/x/app)", "app (code/app)", "web"}; !slices.Equal(projects, want) {
		t.Errorf("project names = %q, want %q", projects, want)
	}
}

func TestNewThreadFillsDefaultsThatArriveLate(t *testing.T) {
	f := newThreadFake()
	sidebar, providers := f.sidebar, f.providers
	f.sidebar, f.providers = nil, nil
	_, tt := newTester(f)
	if err := tt.Click("New thread"); err != nil {
		t.Fatal(err)
	}
	f.sidebar, f.providers = sidebar, providers
	tt.Frame()
	if err := tt.Click("Create"); err != nil {
		t.Fatal(err)
	}
	if want := []createdThread{{"p2", "codex", "gpt-b"}}; !slices.Equal(f.creates, want) {
		t.Errorf("creates = %v, want %v", f.creates, want)
	}
}

// The project picker shows only with projects; keys keep the other pickers' state as it appears.
func TestNewThreadPickersKeepTheirStateAsProjectsArrive(t *testing.T) {
	f := newThreadFake()
	sidebar := f.sidebar
	f.sidebar = nil
	_, tt := newTester(f)
	if err := tt.Click("New thread"); err != nil {
		t.Fatal(err)
	}
	if err := tt.Click("Provider"); err != nil {
		t.Fatal(err)
	}
	f.sidebar = sidebar
	tt.Frame()
	if err := tt.Click("Replay"); err != nil {
		t.Fatalf("the provider list closed as projects arrived: %v; texts %q", err, tt.Texts())
	}
	if err := tt.Click("Create"); err != nil {
		t.Fatal(err)
	}
	if want := []createdThread{{"p2", "replay", "approval"}}; !slices.Equal(f.creates, want) {
		t.Errorf("creates = %v, want %v", f.creates, want)
	}
}

func TestNewThreadWaitsForTheConnection(t *testing.T) {
	f := newThreadFake()
	_, tt := newTester(f)
	if err := tt.Click("New thread"); err != nil {
		t.Fatal(err)
	}
	f.status = session.StatusReconnecting
	tt.Frame()
	if button, _ := tt.AccessByRole(ui.RoleButton, "Create"); !button.Disabled {
		t.Errorf("Create is enabled while reconnecting: %+v", button)
	}
}

func commandItem(t *testing.T, id, input, title string, deferred bool) t3rpc.TurnItem {
	fields := map[string]any{"id": id, "type": "command_execution", "input": input, "title": title}
	if deferred {
		fields["deferredWork"] = map[string]any{"cursor": "c1", "itemCount": 3, "lastOrdinal": 7}
	}
	return turnItem(t, fields)
}

// The web shows workspace preparation only when it carries collapsed work (session-logic.ts).
func TestWorkspacePreparationShowsOnlyWithDeferredWork(t *testing.T) {
	f := newFake(
		commandItem(t, "w1", "Preparing workspace", "Workspace ready", false),
		turnItem(t, map[string]any{
			"id": "w2", "type": "error", "status": "cancelled",
			"failure": map[string]any{"class": "provider", "message": "Workspace preparation cancelled", "code": "workspace_preparation_failed"},
		}),
		commandItem(t, "w3", "Preparing workspace", "Workspace with deferred work", true),
		commandItem(t, "c1", "go test ./...", "Ran go test", false),
		turnItem(t, map[string]any{
			"id": "e1", "type": "error", "status": "failed",
			"failure": map[string]any{"class": "provider", "message": "Workspace preparation failed", "code": "workspace_preparation_failed"},
		}),
	)
	_, tt := newTester(f)
	for _, hidden := range []string{"Workspace ready", "Workspace preparation cancelled"} {
		if tt.HasText(hidden) {
			t.Errorf("shows %q; texts %q", hidden, tt.Texts())
		}
	}
	for _, shown := range []string{"Workspace with deferred work", "Ran go test", "Workspace preparation failed"} {
		if !tt.HasText(shown) {
			t.Errorf("missing %q; texts %q", shown, tt.Texts())
		}
	}
}

func TestNewThreadWaitsWhenItsProjectGoesAway(t *testing.T) {
	f := newThreadFake()
	_, tt := newTester(f)
	if err := tt.Click("New thread"); err != nil {
		t.Fatal(err)
	}
	f.sidebar = f.sidebar[:1]
	tt.Frame()
	if button, _ := tt.AccessByRole(ui.RoleButton, "Create"); !button.Disabled {
		t.Errorf("Create is enabled for a project that is gone: %+v", button)
	}
}

func TestActionErrorShowsWithoutAThread(t *testing.T) {
	f := newFake()
	f.selected = ""
	f.thread = state.ThreadState{}
	f.actionErr = errors.New("threads without a project are off")
	_, tt := newTester(f)
	if !tt.HasText("threads without a project are off") {
		t.Errorf("an error from creating a thread is not shown; texts %q", tt.Texts())
	}
}

func TestActionErrorShowsTheServersMessage(t *testing.T) {
	f := newFake()
	f.actionErr = fmt.Errorf("create thread: %w", &t3rpc.RPCError{Method: "projects.ensureScratch", RequestID: "3", Cause: []t3rpc.CauseEntry{
		{Tag: "Fail", Error: json.RawMessage(`{"_tag":"OrchestrationDispatchCommandError","message":"Threads without a project are off"}`)},
	}})
	_, tt := newTester(f)
	if countText(tt, "Threads without a project are off") != 1 {
		t.Errorf("the server's message is not shown alone; texts %q", tt.Texts())
	}
}

func TestComposerStartsAtOneLineAndGrows(t *testing.T) {
	f := newFake()
	app, tt := newTester(f)
	empty, _ := tt.Find("Message")
	if empty.H > 48 {
		t.Fatalf("empty composer is %v high, want about one line", empty.H)
	}
	*app.draft("t1") = "1\n2\n3"
	tt.Frame()
	if grown, _ := tt.Find("Message"); grown.H <= empty.H {
		t.Errorf("composer with three lines is %v high, not taller than %v", grown.H, empty.H)
	}
}
