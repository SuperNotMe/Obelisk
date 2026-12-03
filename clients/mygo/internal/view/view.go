package view

import (
	"github.com/egoist/mygo/ui"

	"obelisk/clients/mygo/internal/session"
	"obelisk/clients/mygo/internal/state"
)

// Session is what the view reads and calls on *session.Session, all on the UI thread.
type Session interface {
	Status() session.Status
	ActionError() error
	PairError() error
	Sidebar() []state.SidebarProject
	SelectableProviders() []state.SelectableProvider
	SelectedThreadID() string
	SelectThread(id string)
	PairCount() uint64
	Thread() *state.ThreadState
	QueuedMessages() []state.QueuedMessage
	PendingApprovals() []state.PendingApproval
	IsApprovalResponding(requestID string) bool
	RetryNow()
	Pair(pairingURL string)
	Send(text string, cmd bool) bool
	Stop()
	RespondApproval(requestID, decision string)
	CreateThread(projectID, instanceID, model string) string
}

type App struct {
	session        Session
	sidebarWidth   float32
	sidebarFocused bool
	projectOpen    map[string]*bool

	listThreadID  string
	list          ui.ListState
	reasoningOpen map[string]*bool
	showAllQueued bool
	drafts        map[string]*string

	seenStatus session.Status
	pairing    pairingForm
	newThread  newThreadForm
}

func New(s Session) *App {
	return &App{
		session:       s,
		sidebarWidth:  260,
		projectOpen:   map[string]*bool{},
		reasoningOpen: map[string]*bool{},
		drafts:        map[string]*string{},
	}
}

func (a *App) View(c *ui.Context) {
	a.followSession()
	ui.Column(c).Fill().Children(func() {
		a.connectionBar(c)
		ui.Split(c, &a.sidebarWidth,
			func() { a.sidebar(c) },
			func() { a.conversation(c) },
		).SplitReset(260).SplitLimits(ui.SplitLimits{FirstMin: 180, FirstMax: 480}).Grow(1)
	})
	// The pairing window comes last so it shows over the new thread window.
	a.newThreadDialog(c)
	a.pairingDialog(c)
}

// followSession opens the pairing window as the session comes to need pairing, and closes it
// once a pairing succeeds: re-pairing goes back to Connected, maybe within one frame.
func (a *App) followSession() {
	if a.pairing.submitted && a.session.PairCount() != a.pairing.pairCount {
		a.pairing.open = false
		a.pairing.submitted = false
	}
	status := a.session.Status()
	if status == a.seenStatus {
		return
	}
	a.seenStatus = status
	if status == session.StatusUnpaired || status == session.StatusAuthExpired {
		a.openPairing()
	}
}

func (a *App) connectionBar(c *ui.Context) {
	status := a.session.Status()
	if status == session.StatusConnected {
		return
	}
	t := c.Theme()
	ui.Row(c).AlignItems(ui.Center).Gap(12).Padding(6, 16).Background(t.Surface).
		BorderWidth(0, 0, 1, 0).BorderColor(t.Border).Children(func() {
		ui.Text(c, statusText(status)).TextColor(t.TextMuted)
		ui.Spacer(c)
		switch status {
		case session.StatusReconnecting:
			if ui.Button(c, "Retry now").Clicked() {
				a.session.RetryNow()
			}
		case session.StatusUnpaired, session.StatusAuthExpired:
			if ui.Button(c, "Pair").Clicked() {
				a.openPairing()
			}
		}
	})
}

func statusText(s session.Status) string {
	switch s {
	case session.StatusConnecting:
		return "Connecting…"
	case session.StatusReconnecting:
		return "Reconnecting…"
	case session.StatusAuthExpired:
		return "Session expired"
	default:
		return "Not paired"
	}
}

func (a *App) sidebar(c *ui.Context) {
	ui.Column(c).Fill().Background(c.Theme().Surface).Children(func() {
		a.sidebarHeader(c)
		a.threadList(c)
	})
}

func (a *App) sidebarHeader(c *ui.Context) {
	t := c.Theme()
	ui.Row(c).Gap(4).Padding(t.Space(2.5), t.Space(2.5), 0, t.Space(2.5)).AlignItems(ui.Center).Children(func() {
		if ui.Button(c, "New thread").Grow(1).Clicked() {
			a.openNewThread()
		}
		pair := ui.Button(c, "").Label("Pair again").Tooltip("Pair again").Children(func() {
			ui.Icon(c, linkIcon)
		})
		if pair.Clicked() {
			a.openPairing()
		}
	})
}

func (a *App) threadList(c *ui.Context) {
	selected := a.session.SelectedThreadID()
	sidebar := ui.Sidebar(c, &selected, func() {
		for _, p := range a.session.Sidebar() {
			ui.SidebarSection(c, p.Title, a.sectionOpen(p.ID), func() {
				for _, th := range p.Threads {
					onAccent := a.sidebarFocused && th.ID == selected
					ui.SidebarItem(c, th.ID, nil, threadTitle(th.Title)).Children(func() {
						statusBadge(c, th, onAccent)
					})
				}
			})
		}
	}).Grow(1)
	if sidebar.Changed() {
		a.session.SelectThread(selected)
	}
	// The chosen row turns accent only while the sidebar has the focus, known once it is built.
	if focused := sidebar.Focused(); focused != a.sidebarFocused {
		a.sidebarFocused = focused
		c.Invalidate()
	}
}

// statusBadge follows the web sidebar: approval, then input, then working.
func statusBadge(c *ui.Context, th state.SidebarThread, onAccent bool) {
	t := c.Theme()
	var badge ui.Element
	var color ui.Color
	switch {
	case th.PendingApproval:
		badge, color = ui.Badge(c, "Approval"), t.Warning
	case th.PendingUserInput:
		badge, color = ui.Badge(c, "Input"), t.Accent
	case th.Running:
		ui.Badge(c, "Working")
		return
	default:
		return
	}
	if !onAccent {
		badge.TextColor(color)
	}
}

func (a *App) sectionOpen(projectID string) *bool {
	open, ok := a.projectOpen[projectID]
	if !ok {
		open = new(bool)
		*open = true
		a.projectOpen[projectID] = open
	}
	return open
}

func threadTitle(title string) string {
	if title == "" {
		return "New thread"
	}
	return title
}
